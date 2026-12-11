import crypto from "crypto"
import dotenv from "dotenv"
import sharp from "sharp"
import * as cheerio from "cheerio"
import { createClient } from "@supabase/supabase-js"

dotenv.config({ path: ".env.local" })

const BUCKET = "product-images"
const MAX_IMAGE_BYTES = 15 * 1024 * 1024
const FETCH_TIMEOUT_MS = 15000
const CONCURRENCY = 8
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !supabaseKey) {
  console.error("Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in .env.local")
  process.exit(1)
}

const supabase = createClient(supabaseUrl, supabaseKey, {
  auth: { persistSession: false, autoRefreshToken: false },
})

const urlCache = new Map()

function isSupabaseImage(url) {
  if (!url || typeof url !== "string") return false
  return url.toLowerCase().includes(`/storage/v1/object/public/${BUCKET}/`)
}

function isBadImage(url) {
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

function getSourceInfo(product) {
  const features = Array.isArray(product.features) ? product.features : []
  let sourceUrl = ""
  let hasSourceTag = false

  for (const f of features) {
    if (typeof f !== "string") continue
    if (f.startsWith("__source_url:")) {
      sourceUrl = f.replace(/^__source_url:/, "").replace(/__$/, "").trim()
      hasSourceTag = true
      break
    }
    if (f.startsWith("__epic_url:")) {
      sourceUrl = f.replace(/^__epic_url:/, "").replace(/__$/, "").trim()
      hasSourceTag = true
      break
    }
    if (f.startsWith("__source_domain:")) {
      hasSourceTag = true
    }
  }

  let inferredDomain = ""
  if (!hasSourceTag) {
    const img = (product.image || "").toLowerCase()
    if (img.includes("epiccomputers")) inferredDomain = "epiccomputers.co.tz"
    else if (img.includes("maishacomputers")) inferredDomain = "maishacomputers.com"
    else if (img.includes("laptopcitystore")) inferredDomain = "laptopcitystore.co.tz"
  }

  return { sourceUrl, hasSourceTag, inferredDomain }
}

async function ensureBucket() {
  const { data: buckets, error } = await supabase.storage.listBuckets()
  if (error) throw error
  if (!(buckets || []).some((b) => b.name === BUCKET)) {
    const { error: createErr } = await supabase.storage.createBucket(BUCKET, {
      public: true,
      fileSizeLimit: MAX_IMAGE_BYTES,
      allowedMimeTypes: ["image/webp", "image/jpeg", "image/png", "image/avif"],
    })
    if (createErr) throw createErr
  }
}

async function fetchImageBuffer(imageUrl, refererUrl) {
  const parsed = new URL(imageUrl)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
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
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const ct = (res.headers.get("content-type") || "").toLowerCase()
    if (ct && (ct.includes("text/html") || ct.includes("application/json"))) {
      throw new Error(`Invalid content-type ${ct}`)
    }
    const buf = Buffer.from(await res.arrayBuffer())
    if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
      throw new Error(`Invalid size ${buf.length}`)
    }
    return buf
  } finally {
    clearTimeout(timer)
  }
}

async function storeImageUrl(rawUrl, refererUrl) {
  if (!rawUrl || isBadImage(rawUrl)) return null
  let normalized = rawUrl.trim()
  if (normalized.startsWith("//")) normalized = `https:${normalized}`
  if (!/^https?:\/\//i.test(normalized)) return null
  if (isSupabaseImage(normalized)) return normalized

  if (urlCache.has(normalized)) {
    return urlCache.get(normalized)
  }

  const hash = crypto.createHash("sha256").update(normalized).digest("hex").slice(0, 24)
  const storagePath = `products/${hash}.webp`
  const { data: pub } = supabase.storage.from(BUCKET).getPublicUrl(storagePath)
  const publicUrl = pub.publicUrl

  // Check if already uploaded in bucket
  try {
    const headCtrl = new AbortController()
    const headTimer = setTimeout(() => headCtrl.abort(), 5000)
    const headRes = await fetch(publicUrl, { method: "HEAD", signal: headCtrl.signal })
    clearTimeout(headTimer)
    if (headRes.ok) {
      urlCache.set(normalized, publicUrl)
      return publicUrl
    }
  } catch {}

  try {
    const rawBuf = await fetchImageBuffer(normalized, refererUrl)
    const webpBuf = await sharp(rawBuf, { failOn: "truncated" })
      .rotate()
      .resize({ width: 1200, height: 1200, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82, effort: 4 })
      .toBuffer()

    const { error } = await supabase.storage.from(BUCKET).upload(storagePath, webpBuf, {
      contentType: "image/webp",
      cacheControl: "31536000",
      upsert: true,
    })
    if (error) throw error

    urlCache.set(normalized, publicUrl)
    return publicUrl
  } catch (err) {
    return null
  }
}

async function fetchFallbackImageFromSourcePage(sourceUrl) {
  if (!sourceUrl || !sourceUrl.startsWith("http")) return null
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), 12000)
  try {
    const cleanUrl = sourceUrl.split("?")[0].replace(/\/$/, "")
    if (cleanUrl.includes("/products/")) {
      try {
        const jsRes = await fetch(`${cleanUrl}.js`, {
          headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
          signal: ctrl.signal,
        })
        if (jsRes.ok) {
          const jsData = await jsRes.json()
          const imgs = Array.isArray(jsData?.images)
            ? jsData.images.map((u) => (u.startsWith("//") ? `https:${u}` : u)).filter((u) => !isBadImage(u))
            : []
          if (imgs.length > 0) return { main: imgs[0], swatches: imgs.slice(0, 6) }
        }
      } catch {}
    }

    const res = await fetch(sourceUrl, {
      headers: { "User-Agent": USER_AGENT, Accept: "text/html" },
      signal: ctrl.signal,
    })
    if (!res.ok) return null
    const html = await res.text()
    const $ = cheerio.load(html)
    const og = $('meta[property="og:image"]').attr("content") || ""
    const gallery = []
    $(".woocommerce-product-gallery__image img").each((_, el) => {
      const s = $(el).attr("data-large_image") || $(el).attr("data-src") || $(el).attr("src") || ""
      if (s && !isBadImage(s)) {
        try {
          gallery.push(new URL(s, sourceUrl).href)
        } catch {}
      }
    })
    const main = og && !isBadImage(og) ? new URL(og, sourceUrl).href : gallery[0] || ""
    if (!main && gallery.length === 0) return null
    return { main: main || gallery[0], swatches: gallery.slice(0, 6) }
  } catch {
    return null
  } finally {
    clearTimeout(timer)
  }
}

async function loadAllProducts() {
  const rows = []
  let page = 0
  const pageSize = 1000
  while (true) {
    const from = page * pageSize
    const to = from + pageSize - 1
    const { data, error } = await supabase
      .from("products")
      .select("id, name, image, swatch_images, features")
      .order("id", { ascending: true })
      .range(from, to)
    if (error) throw error
    if (!data || !data.length) break
    rows.push(...data)
    if (data.length < pageSize) break
    page++
  }
  return rows
}

async function migrate() {
  await ensureBucket()
  const products = await loadAllProducts()
  console.log(`Loaded ${products.length} products from Supabase.`)

  let alreadyMigrated = 0
  let updatedProducts = 0
  let imagesStored = 0
  let failedImages = 0
  const failedProductIds = []

  for (let i = 0; i < products.length; i += CONCURRENCY) {
    const batch = products.slice(i, i + CONCURRENCY)
    await Promise.all(
      batch.map(async (prod) => {
        const currentMain = (prod.image || "").trim()
        const currentSwatches = Array.isArray(prod.swatch_images)
          ? prod.swatch_images.map((s) => (typeof s === "string" ? s.trim() : "")).filter(Boolean)
          : []

        const mainNeeds = currentMain && !isSupabaseImage(currentMain) && !isBadImage(currentMain)
        const swatchesNeed = currentSwatches.some((s) => !isSupabaseImage(s) && !isBadImage(s))

        if (!mainNeeds && !swatchesNeed) {
          alreadyMigrated++
          return
        }

        const { sourceUrl, hasSourceTag, inferredDomain } = getSourceInfo(prod)

        let resolvedMain = currentMain
        if (mainNeeds) {
          const stored = await storeImageUrl(currentMain, sourceUrl || currentMain)
          if (stored) {
            resolvedMain = stored
            imagesStored++
          } else {
            failedImages++
          }
        }

        const resolvedSwatches = []
        for (const sw of currentSwatches.slice(0, 6)) {
          if (isSupabaseImage(sw)) {
            resolvedSwatches.push(sw)
          } else if (!isBadImage(sw)) {
            const stored = await storeImageUrl(sw, sourceUrl || sw)
            if (stored) {
              resolvedSwatches.push(stored)
              imagesStored++
            } else {
              resolvedSwatches.push(sw)
              failedImages++
            }
          }
        }

        // Fallback to live origin page if main image failed to download and sourceUrl exists
        if (!isSupabaseImage(resolvedMain) && sourceUrl) {
          const liveFallback = await fetchFallbackImageFromSourcePage(sourceUrl)
          if (liveFallback?.main) {
            const stored = await storeImageUrl(liveFallback.main, sourceUrl)
            if (stored) {
              resolvedMain = stored
              imagesStored++
            }
          }
          if (liveFallback?.swatches?.length && !resolvedSwatches.some(isSupabaseImage)) {
            for (const sw of liveFallback.swatches.slice(0, 6)) {
              const stored = await storeImageUrl(sw, sourceUrl)
              if (stored && !resolvedSwatches.includes(stored)) {
                resolvedSwatches.push(stored)
                imagesStored++
              }
            }
          }
        }

        const dedupedSwatches = Array.from(new Set(resolvedSwatches))
        if (!isSupabaseImage(resolvedMain)) {
          const firstSupabaseSwatch = dedupedSwatches.find(isSupabaseImage)
          if (firstSupabaseSwatch) resolvedMain = firstSupabaseSwatch
        }

        const mainChanged = resolvedMain && resolvedMain !== currentMain
        const swatchesChanged = JSON.stringify(dedupedSwatches) !== JSON.stringify(currentSwatches)

        if (!mainChanged && !swatchesChanged) {
          failedProductIds.push({ id: prod.id, name: prod.name, image: currentMain })
          return
        }

        const patch = {
          ...(mainChanged ? { image: resolvedMain } : {}),
          ...(swatchesChanged ? { swatch_images: dedupedSwatches } : {}),
          updated_at: new Date().toISOString(),
        }

        if (!hasSourceTag && inferredDomain) {
          const curFeatures = Array.isArray(prod.features) ? prod.features : []
          patch.features = [...curFeatures, `__source_domain:${inferredDomain}__`]
        }

        const { error } = await supabase.from("products").update(patch).eq("id", prod.id)
        if (error) {
          console.error(`DB update error for product #${prod.id}:`, error.message)
          failedProductIds.push({ id: prod.id, name: prod.name, image: currentMain })
        } else {
          updatedProducts++
          if (!isSupabaseImage(resolvedMain)) {
            failedProductIds.push({ id: prod.id, name: prod.name, image: currentMain })
          }
        }
      })
    )

    const processed = Math.min(i + batch.length, products.length)
    if (processed % 80 === 0 || processed === products.length) {
      console.log(
        `Progress: ${processed}/${products.length} | updated=${updatedProducts} | skipped=${alreadyMigrated} | storedImgs=${imagesStored} | failedImgs=${failedImages}`
      )
    }
  }

  console.log("\n=== MIGRATION COMPLETE ===")
  console.log(
    JSON.stringify(
      {
        totalProducts: products.length,
        alreadyMigrated,
        updatedProducts,
        imagesStored,
        failedImages,
        productsWithRemainingExternalMainImage: failedProductIds.length,
        sampleFailed: failedProductIds.slice(0, 10),
      },
      null,
      2
    )
  )
}

migrate().catch((err) => {
  console.error("Migration crashed:", err)
  process.exit(1)
})
