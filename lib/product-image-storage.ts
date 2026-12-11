import crypto from "crypto"
import sharp from "sharp"
import { createClient, type SupabaseClient } from "@supabase/supabase-js"
import { validateExternalHttpsUrl } from "@/lib/security/url-guard"

export const PRODUCT_IMAGES_BUCKET = "product-images"
const MAX_IMAGE_BYTES = 15 * 1024 * 1024 // 15 MB
const FETCH_TIMEOUT_MS = 15000
const MAX_DIMENSION_PX = 1200
const WEBP_QUALITY = 82

const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

let bucketReadyPromise: Promise<void> | null = null
const sessionImageCache = new Map<string, string>()

function getSupabaseStorageClient(): SupabaseClient {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ""
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ""
  return createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

/**
 * Returns true if the URL already points to our Supabase Storage product-images bucket.
 */
export function isSupabaseProductImageUrl(url?: string | null): boolean {
  if (!url || typeof url !== "string") return false
  const trimmed = url.trim().toLowerCase()
  const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").trim().toLowerCase()
  if (baseUrl && trimmed.startsWith(`${baseUrl}/storage/v1/object/public/${PRODUCT_IMAGES_BUCKET}/`)) {
    return true
  }
  return trimmed.includes(`.supabase.co/storage/v1/object/public/${PRODUCT_IMAGES_BUCKET}/`)
}

/**
 * Returns true for empty, placeholder, or favicon URLs that should not be ingested.
 */
export function isBadProductImageUrl(url?: string | null): boolean {
  if (!url || typeof url !== "string") return true
  const u = url.trim().toLowerCase()
  return (
    !u ||
    u === "/placeholder.svg" ||
    u.includes("cropped-epic-favi-icon") ||
    u.includes("epic-favi") ||
    u.includes("favicon") ||
    u.includes("woocommerce-placeholder") ||
    u.endsWith("/storage") ||
    u === "https://maishacomputers.com/storage"
  )
}

/**
 * Ensures the public `product-images` bucket exists in Supabase Storage.
 */
export async function ensureProductImagesBucket(supabase?: SupabaseClient): Promise<void> {
  if (bucketReadyPromise) return bucketReadyPromise

  bucketReadyPromise = (async () => {
    const client = supabase || getSupabaseStorageClient()
    const { data: buckets, error } = await client.storage.listBuckets()
    if (error) {
      bucketReadyPromise = null
      throw new Error(`Failed to list Supabase buckets: ${error.message}`)
    }

    const exists = (buckets || []).some((b) => b.name === PRODUCT_IMAGES_BUCKET)
    if (!exists) {
      const { error: createErr } = await client.storage.createBucket(PRODUCT_IMAGES_BUCKET, {
        public: true,
        fileSizeLimit: MAX_IMAGE_BYTES,
        allowedMimeTypes: ["image/webp", "image/jpeg", "image/png", "image/avif"],
      })
      if (createErr && !createErr.message?.toLowerCase().includes("already exists")) {
        bucketReadyPromise = null
        throw new Error(`Failed to create bucket ${PRODUCT_IMAGES_BUCKET}: ${createErr.message}`)
      }
    }
  })()

  return bucketReadyPromise
}

function normalizeImageUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (trimmed.startsWith("//")) return `https:${trimmed}`
  return trimmed
}

function validateDownloadUrl(rawUrl: string): { valid: boolean; normalizedUrl?: string } {
  const normalized = normalizeImageUrl(rawUrl)
  if (!/^https?:\/\//i.test(normalized)) {
    return { valid: false }
  }
  // Reuse the SSRF host guard (upgrade scheme only for host validation)
  const checkTarget = normalized.replace(/^http:\/\//i, "https://")
  const check = validateExternalHttpsUrl(checkTarget)
  if (!check.valid) {
    return { valid: false }
  }
  return { valid: true, normalizedUrl: normalized }
}

function getStoragePathForUrl(normalizedUrl: string): string {
  const hash = crypto.createHash("sha256").update(normalizedUrl).digest("hex").slice(0, 24)
  return `products/${hash}.webp`
}

async function fetchImageBytes(imageUrl: string, refererUrl?: string): Promise<Buffer> {
  const parsed = new URL(imageUrl)
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

  try {
    const res = await fetch(imageUrl, {
      headers: {
        "User-Agent": USER_AGENT,
        Accept: "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
        Referer: refererUrl || `${parsed.origin}/`,
      },
      signal: controller.signal,
      redirect: "follow",
    })

    if (!res.ok) {
      throw new Error(`HTTP ${res.status}`)
    }

    const contentType = (res.headers.get("content-type") || "").toLowerCase()
    if (contentType && (contentType.includes("text/html") || contentType.includes("application/json"))) {
      throw new Error(`Unexpected content-type: ${contentType}`)
    }

    const contentLength = Number(res.headers.get("content-length") || 0)
    if (contentLength > MAX_IMAGE_BYTES) {
      throw new Error(`Image exceeds max size (${contentLength} bytes)`)
    }

    const arrayBuffer = await res.arrayBuffer()
    if (arrayBuffer.byteLength === 0 || arrayBuffer.byteLength > MAX_IMAGE_BYTES) {
      throw new Error(`Invalid image payload size (${arrayBuffer.byteLength} bytes)`)
    }

    return Buffer.from(arrayBuffer)
  } finally {
    clearTimeout(timeoutId)
  }
}

async function optimizeToWebp(inputBuffer: Buffer): Promise<Buffer> {
  return sharp(inputBuffer, { failOn: "truncated" })
    .rotate()
    .resize({
      width: MAX_DIMENSION_PX,
      height: MAX_DIMENSION_PX,
      fit: "inside",
      withoutEnlargement: true,
    })
    .webp({
      quality: WEBP_QUALITY,
      effort: 4,
    })
    .toBuffer()
}

async function checkPublicObjectExists(publicUrl: string): Promise<boolean> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 5000)
  try {
    const res = await fetch(publicUrl, { method: "HEAD", signal: controller.signal })
    return res.ok
  } catch {
    return false
  } finally {
    clearTimeout(timeoutId)
  }
}

/**
 * Downloads an external product image, optimizes it as WebP with sharp,
 * and stores it in Supabase Storage (`product-images` bucket).
 * Returns the public Supabase Storage URL, or null if download/optimization fails.
 */
export async function downloadOptimizeAndStoreImage(
  imageUrl: string,
  options: { refererUrl?: string; supabase?: SupabaseClient; skipExistenceCheck?: boolean } = {}
): Promise<string | null> {
  if (!imageUrl || isBadProductImageUrl(imageUrl)) {
    return null
  }

  if (isSupabaseProductImageUrl(imageUrl)) {
    return imageUrl.trim()
  }

  const validation = validateDownloadUrl(imageUrl)
  if (!validation.valid || !validation.normalizedUrl) {
    return null
  }

  const normalizedUrl = validation.normalizedUrl
  const cached = sessionImageCache.get(normalizedUrl)
  if (cached) {
    return cached
  }

  try {
    const client = options.supabase || getSupabaseStorageClient()
    await ensureProductImagesBucket(client)

    const storagePath = getStoragePathForUrl(normalizedUrl)
    const { data: pubData } = client.storage.from(PRODUCT_IMAGES_BUCKET).getPublicUrl(storagePath)
    const publicUrl = pubData.publicUrl

    if (!options.skipExistenceCheck && (await checkPublicObjectExists(publicUrl))) {
      sessionImageCache.set(normalizedUrl, publicUrl)
      return publicUrl
    }

    const rawBytes = await fetchImageBytes(normalizedUrl, options.refererUrl)
    const optimizedBytes = await optimizeToWebp(rawBytes)

    const { error: uploadError } = await client.storage
      .from(PRODUCT_IMAGES_BUCKET)
      .upload(storagePath, optimizedBytes, {
        contentType: "image/webp",
        cacheControl: "31536000",
        upsert: true,
      })

    if (uploadError) {
      throw new Error(uploadError.message)
    }

    if (sessionImageCache.size > 5000) {
      sessionImageCache.clear()
    }
    sessionImageCache.set(normalizedUrl, publicUrl)
    return publicUrl
  } catch (err: any) {
    console.warn(`[ProductImageStorage] Failed to ingest ${normalizedUrl}: ${err?.message || err}`)
    return null
  }
}

/**
 * Downloads, optimizes, and stores a product's main image and gallery/swatch images
 * in Supabase Storage. Falls back to original URLs only if download/storage fails.
 */
export async function ingestProductImages(params: {
  mainImage?: string | null
  swatchImages?: string[] | null
  refererUrl?: string
  supabase?: SupabaseClient
  maxSwatches?: number
}): Promise<{
  mainImage: string
  swatchImages: string[]
  storedCount: number
  failedCount: number
}> {
  const maxSwatches = params.maxSwatches ?? 6
  const rawMain = (params.mainImage || "").trim()
  const rawSwatches = Array.isArray(params.swatchImages)
    ? Array.from(new Set(params.swatchImages.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean))).slice(0, maxSwatches)
    : []

  let storedCount = 0
  let failedCount = 0

  const resolveOne = async (url: string): Promise<string> => {
    if (!url || isBadProductImageUrl(url)) return ""
    if (isSupabaseProductImageUrl(url)) return url
    const stored = await downloadOptimizeAndStoreImage(url, {
      refererUrl: params.refererUrl,
      supabase: params.supabase,
    })
    if (stored) {
      storedCount++
      return stored
    }
    failedCount++
    return url
  }

  const [resolvedMain, resolvedSwatches] = await Promise.all([
    rawMain ? resolveOne(rawMain) : Promise.resolve(""),
    Promise.all(rawSwatches.map(resolveOne)),
  ])

  const dedupedSwatches = Array.from(new Set(resolvedSwatches.filter(Boolean)))
  const finalMain = resolvedMain || dedupedSwatches[0] || ""

  return {
    mainImage: finalMain,
    swatchImages: dedupedSwatches,
    storedCount,
    failedCount,
  }
}
