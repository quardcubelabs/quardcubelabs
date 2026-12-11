import * as cheerio from "cheerio"
import { createClient } from "@supabase/supabase-js"
import { logAuditEvent } from "./audit-actions"
import { revalidatePath } from "next/cache"
import {
  ingestProductImages,
  isBadProductImageUrl,
  isSupabaseProductImageUrl,
} from "./product-image-storage"

export const ORIGIN_PRICE_CUT_TZS = 20000

export const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"

export function getSupabaseServiceClient() {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL || ""
  const supabaseKey =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    ""
  return createClient(supabaseUrl, supabaseKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  })
}

export interface OriginSyncProductItem {
  id: number
  name: string
  sourceDomain: string
  sourceUrl: string
  oldPrice: number
  newPrice: number
  rawOriginPrice?: number
  priceDifference: number
  oldStock: number
  newStock: number
  inStock: boolean
  stockStatusChanged: boolean
  isRemovedFromOrigin: boolean
  reason?: string
}

export interface OriginSyncSummary {
  totalInDatabase: number
  totalEligible: number
  scanned: number
  matchedWithOrigin: number
  pricesUpdated: number
  stockUpdated: number
  markedInStock: number
  markedOutOfStock: number
  removedFromOrigin: number
  imagesMigrated: number
  unchanged: number
}

export interface OriginSyncPagination {
  offset: number
  batchLimit: number
  totalEligible: number
  nextOffset: number
  hasMore: boolean
}

export interface OriginSyncResult {
  success: boolean
  dryRun: boolean
  originFilter?: string
  summary: OriginSyncSummary
  pagination?: OriginSyncPagination
  priceUpdates: OriginSyncProductItem[]
  stockUpdates: OriginSyncProductItem[]
  outOfStockProducts: OriginSyncProductItem[]
  removedProducts: OriginSyncProductItem[]
  unchangedProducts: Array<{ id: number; name: string; price: number; stock: number; sourceDomain: string }>
  error?: string
}

/**
 * Extract source URL and source domain from product features or images
 */
export function extractProductOriginInfo(product: {
  features?: string[] | null
  image?: string | null
}): { sourceUrl: string; sourceDomain: string } {
  let sourceUrl = ""
  let sourceDomain = "other"

  const features = Array.isArray(product.features) ? product.features : []

  for (const f of features) {
    if (typeof f !== "string") continue
    if (f.startsWith("__source_url:")) {
      sourceUrl = f.replace(/^__source_url:/, "").replace(/__$/, "").trim()
      try {
        sourceDomain = new URL(sourceUrl).hostname.replace(/^www\./, "").toLowerCase()
      } catch {
        // fallback
      }
      break
    } else if (f.startsWith("__epic_url:")) {
      sourceUrl = f.replace(/^__epic_url:/, "").replace(/__$/, "").trim()
      sourceDomain = "epiccomputers.co.tz"
      break
    } else if (f.startsWith("__source_domain:")) {
      sourceDomain = f.replace(/^__source_domain:/, "").replace(/__$/, "").trim().toLowerCase()
    }
  }

  if (!sourceUrl && sourceDomain === "other") {
    const img = (product.image || "").toLowerCase()
    if (img.includes("epiccomputers")) {
      sourceDomain = "epiccomputers.co.tz"
    } else if (img.includes("maishacomputers")) {
      sourceDomain = "maishacomputers.com"
    } else if (img.includes("laptopcitystore")) {
      sourceDomain = "laptopcitystore.co.tz"
    }
  }

  return { sourceUrl, sourceDomain }
}

/**
 * Inspect live webpage at origin URL to extract current price, stock status, and availability
 */
export async function checkOriginProductLiveStatus(sourceUrl: string): Promise<{
  exists: boolean
  rawPrice: number
  inStock: boolean
  title?: string
  image?: string
  swatchImages?: string[]
  error?: string
}> {
  if (!sourceUrl || !sourceUrl.startsWith("http")) {
    return { exists: false, rawPrice: 0, inStock: false, error: "Invalid URL" }
  }

  try {
    // 1. Shopify storefronts: query .js endpoint for instant accurate availability
    const cleanUrl = sourceUrl.split("?")[0].replace(/\/$/, "")
    if (cleanUrl.includes("/products/")) {
      const jsController = new AbortController()
      const jsTimeout = setTimeout(() => jsController.abort(), 10000)
      try {
        const jsUrl = `${cleanUrl}.js`
        const jsRes = await fetch(jsUrl, {
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json",
          },
          signal: jsController.signal,
          next: { revalidate: 0 },
        })

        if (jsRes.ok) {
          const contentType = (jsRes.headers.get("content-type") || "").toLowerCase()
          if (contentType.includes("json") || contentType.includes("javascript")) {
            const jsData = await jsRes.json()
            if (jsData && jsData.title) {
              let rawPrice = 0
              if (jsData.price) {
                const rawP = Number(jsData.price)
                rawPrice = rawP > 1000000 ? rawP / 100 : rawP
              }

              const cleanImgs = Array.isArray(jsData.images)
                ? jsData.images
                    .map((img: string) => (img.startsWith("//") ? `https:${img}` : img))
                    .filter((img: string) => !isBadProductImageUrl(img))
                : []

              return {
                exists: true,
                rawPrice,
                inStock: Boolean(jsData.available),
                title: jsData.title,
                image: cleanImgs[0] || undefined,
                swatchImages: cleanImgs.slice(0, 6),
              }
            }
          }
        }
      } catch {
        // Fallback to HTML
      } finally {
        clearTimeout(jsTimeout)
      }
    }

    // 2. Fetch live HTML with bounded timeout
    const controller = new AbortController()
    const timeoutId = setTimeout(() => controller.abort(), 12000)
    let res: Response
    try {
      res = await fetch(sourceUrl, {
        headers: {
          "User-Agent": USER_AGENT,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Cache-Control": "no-cache",
        },
        signal: controller.signal,
        next: { revalidate: 0 },
      })
    } finally {
      clearTimeout(timeoutId)
    }

    if (res.status === 404 || res.status === 410) {
      return { exists: false, rawPrice: 0, inStock: false, error: "Product removed from origin" }
    }

    if (!res.ok) {
      return { exists: false, rawPrice: 0, inStock: false, error: `HTTP ${res.status}` }
    }

    const html = await res.text()
    const $ = cheerio.load(html)

    let rawPrice = 0
    let inStock: boolean | null = null
    let liveImage = ""
    const liveSwatches: string[] = []
    const title = $("h1.product_title, h1.entry-title, h1").first().text().trim() || $("title").text().trim()

    // 3. Inspect Schema.org JSON-LD
    $('script[type="application/ld+json"]').each((_, el) => {
      try {
        const parsed = JSON.parse($(el).html() || "{}")
        const items = Array.isArray(parsed) ? parsed : [parsed]
        for (const item of items) {
          if (item["@type"] === "Product" || item.type === "Product") {
            if (!liveImage && item.image) {
              const imgCandidate = Array.isArray(item.image)
                ? item.image[0]
                : typeof item.image === "string"
                  ? item.image
                  : item.image.url || ""
              if (imgCandidate && !isBadProductImageUrl(imgCandidate)) {
                liveImage = imgCandidate
              }
            }

            const offer = Array.isArray(item.offers) ? item.offers[0] : item.offers
            if (offer) {
              if (offer.price) {
                const p = parseFloat(String(offer.price).replace(/[^0-9.]/g, ""))
                if (!isNaN(p) && p > 0) rawPrice = p
              }

              if (offer.availability) {
                const availStr = String(offer.availability).toLowerCase()
                if (availStr.includes("outofstock") || availStr.includes("soldout") || availStr.includes("discontinued")) {
                  inStock = false
                } else if (availStr.includes("instock") || availStr.includes("preorder") || availStr.includes("limitedavailability")) {
                  inStock = true
                }
              }
            }
          }
        }
      } catch {
        // ignore JSON-LD parse errors
      }
    })

    if (!liveImage) {
      const ogImg =
        $('meta[property="og:image"]').attr("content") ||
        $(".woocommerce-product-gallery__image img").first().attr("data-large_image") ||
        $(".woocommerce-product-gallery__image img").first().attr("src") ||
        ""
      if (ogImg && !isBadProductImageUrl(ogImg)) {
        try {
          liveImage = new URL(ogImg, sourceUrl).href
        } catch {
          liveImage = ogImg
        }
      }
    }

    $(".woocommerce-product-gallery__image img").each((_, el) => {
      const s = $(el).attr("data-large_image") || $(el).attr("data-src") || $(el).attr("src") || ""
      if (s && !isBadProductImageUrl(s)) {
        try {
          const resolved = new URL(s, sourceUrl).href
          if (!liveSwatches.includes(resolved)) liveSwatches.push(resolved)
        } catch {}
      }
    })

    // 4. HTML Indicators for Out of Stock (WooCommerce, standard HTML)
    const lowerHtml = html.toLowerCase()

    if (inStock === null) {
      const hasOutOfStockClass =
        $(".out-of-stock").length > 0 ||
        $(".stock.out-of-stock").length > 0 ||
        $('p[class*="out-of-stock"]').length > 0 ||
        $('span[class*="out-of-stock"]').length > 0 ||
        $(".badge--soldout, .sold-out, .sold_out, .badge-out-of-stock").length > 0 ||
        $('link[itemprop="availability"][href*="OutOfStock"]').length > 0

      const hasOutOfStockText =
        /\bout of stock\b/i.test(lowerHtml) ||
        /\bsold out\b/i.test(lowerHtml) ||
        /\bhakuna mzigo\b/i.test(lowerHtml) ||
        /\bunavailable\b/i.test(lowerHtml)

      const hasInStockClass =
        $(".in-stock").length > 0 ||
        $(".stock.in-stock").length > 0 ||
        $('link[itemprop="availability"][href*="InStock"]').length > 0

      if (hasOutOfStockClass || (hasOutOfStockText && !hasInStockClass)) {
        inStock = false
      } else {
        inStock = true
      }
    }

    // 5. Fallback DOM price extraction if JSON-LD price was missing
    if (rawPrice <= 0) {
      const priceText = $(
        '.price ins .amount, .price .amount, .price, [class*="product-price"], [class*="current-price"]'
      )
        .first()
        .text()
      const matches = priceText.replace(/,/g, "").match(/\d+(\.\d+)?/)
      if (matches) {
        rawPrice = parseFloat(matches[0])
      }
    }

    return {
      exists: true,
      rawPrice,
      inStock: inStock !== null ? inStock : true,
      title,
      image: liveImage || liveSwatches[0] || undefined,
      swatchImages: liveSwatches.slice(0, 6),
    }
  } catch (error: any) {
    return {
      exists: false,
      rawPrice: 0,
      inStock: false,
      error: error?.message || "Failed to reach origin site",
    }
  }
}

async function fetchAllProductsForSync(supabase: ReturnType<typeof getSupabaseServiceClient>) {
  const allRows: any[] = []
  const pageSize = 1000
  let page = 0

  while (true) {
    const from = page * pageSize
    const to = from + pageSize - 1
    const { data, error } = await supabase
      .from("products")
      .select("id, name, price, stock, category, image, swatch_images, features")
      .order("id", { ascending: true })
      .range(from, to)

    if (error) {
      throw new Error(error.message)
    }
    if (!data || data.length === 0) break
    allRows.push(...data)
    if (data.length < pageSize) break
    page++
  }

  return allRows
}

/**
 * Master Origin Synchronizer:
 * Scans products in the database in safe paginated batches, maps them to their origin website,
 * updates live prices (+20k TZS margin), updates stock status (In Stock vs Out of Stock),
 * ensures external product images are downloaded/optimized/stored in Supabase Storage,
 * and handles removed products.
 */
export async function synchronizeOriginCatalog(options: {
  dryRun?: boolean
  originDomain?: string
  userEmail?: string
  userName?: string
  branchId?: string
  branchName?: string
  offset?: number
  batchLimit?: number
}): Promise<OriginSyncResult> {
  const dryRun = Boolean(options.dryRun)
  const supabase = getSupabaseServiceClient()
  const originFilter = (options.originDomain || "all").toLowerCase().replace(/^www\./, "")
  const offset = Math.max(0, Number(options.offset || 0))
  const batchLimit = Math.min(Math.max(1, Number(options.batchLimit || 25)), 60)

  try {
    // 1. Fetch all products from database with pagination
    const dbProducts = await fetchAllProductsForSync(supabase)

    // 2. Filter products that have origin source URLs
    const allEligible = dbProducts
      .map((p) => {
        const { sourceUrl, sourceDomain } = extractProductOriginInfo(p)
        return {
          ...p,
          sourceUrl,
          sourceDomain,
        }
      })
      .filter((p) => {
        if (!p.sourceUrl) return false
        if (originFilter !== "all" && p.sourceDomain !== originFilter) return false
        return true
      })

    const totalEligible = allEligible.length
    const eligibleProducts = allEligible.slice(offset, offset + batchLimit)
    const nextOffset = offset + eligibleProducts.length
    const hasMore = nextOffset < totalEligible

    const priceUpdates: OriginSyncProductItem[] = []
    const stockUpdates: OriginSyncProductItem[] = []
    const outOfStockProducts: OriginSyncProductItem[] = []
    const removedProducts: OriginSyncProductItem[] = []
    const unchangedProducts: Array<{ id: number; name: string; price: number; stock: number; sourceDomain: string }> = []
    const imagePatches = new Map<number, { image?: string; swatch_images?: string[]; features?: string[] }>()

    let markedInStock = 0
    let markedOutOfStock = 0
    let imagesMigrated = 0

    // 3. Inspect each product in parallel batches of 5
    const batchSize = 5
    for (let i = 0; i < eligibleProducts.length; i += batchSize) {
      const batch = eligibleProducts.slice(i, i + batchSize)

      await Promise.all(
        batch.map(async (prod) => {
          const live = await checkOriginProductLiveStatus(prod.sourceUrl)

          if (!live.exists) {
            const item: OriginSyncProductItem = {
              id: prod.id,
              name: prod.name,
              sourceDomain: prod.sourceDomain,
              sourceUrl: prod.sourceUrl,
              oldPrice: Number(prod.price),
              newPrice: Number(prod.price),
              priceDifference: 0,
              oldStock: prod.stock,
              newStock: 0,
              inStock: false,
              stockStatusChanged: prod.stock > 0,
              isRemovedFromOrigin: true,
              reason: live.error || "Product page not found on origin",
            }
            removedProducts.push(item)
            if (prod.stock > 0) {
              stockUpdates.push(item)
              outOfStockProducts.push(item)
              markedOutOfStock++
            }
            return
          }

          // Live price with constant +20,000 TZS profit margin
          let newPrice = Number(prod.price)
          let priceDifference = 0
          if (live.rawPrice > 0) {
            newPrice = Math.round(live.rawPrice + ORIGIN_PRICE_CUT_TZS)
            priceDifference = newPrice - Number(prod.price)
          }

          // Live stock determination
          const inStock = live.inStock
          const newStock = inStock ? (prod.stock > 0 ? prod.stock : 15) : 0
          const stockStatusChanged = (prod.stock > 0) !== inStock
          const isPriceChanged = Math.abs(priceDifference) >= 100

          // Check whether images still need to be ingested into Supabase Storage
          if (!dryRun) {
            const currentMain = (prod.image || "").trim()
            const currentSwatches: string[] = Array.isArray(prod.swatch_images) ? prod.swatch_images : []
            const needsMainIngest = !isSupabaseProductImageUrl(currentMain)
            const needsSwatchIngest = currentSwatches.some((s) => s && !isSupabaseProductImageUrl(s))

            if (needsMainIngest || needsSwatchIngest) {
              const candidateMain =
                !isBadProductImageUrl(currentMain) ? currentMain : (live.image || "")
              const candidateSwatches =
                currentSwatches.length > 0 ? currentSwatches : (live.swatchImages || [])

              if (candidateMain || candidateSwatches.length > 0) {
                const ingested = await ingestProductImages({
                  mainImage: candidateMain,
                  swatchImages: candidateSwatches,
                  refererUrl: prod.sourceUrl,
                  supabase,
                })

                const mainChanged = ingested.mainImage && ingested.mainImage !== currentMain
                const swatchesChanged =
                  ingested.swatchImages.length > 0 &&
                  JSON.stringify(ingested.swatchImages) !== JSON.stringify(currentSwatches)

                if (mainChanged || swatchesChanged) {
                  imagePatches.set(prod.id, {
                    ...(mainChanged ? { image: ingested.mainImage } : {}),
                    ...(swatchesChanged ? { swatch_images: ingested.swatchImages } : {}),
                  })
                  if (ingested.storedCount > 0) {
                    imagesMigrated++
                  }
                }
              }
            }
          }

          const item: OriginSyncProductItem = {
            id: prod.id,
            name: prod.name,
            sourceDomain: prod.sourceDomain,
            sourceUrl: prod.sourceUrl,
            oldPrice: Number(prod.price),
            newPrice,
            rawOriginPrice: live.rawPrice,
            priceDifference,
            oldStock: prod.stock,
            newStock,
            inStock,
            stockStatusChanged,
            isRemovedFromOrigin: false,
          }

          if (isPriceChanged) {
            priceUpdates.push(item)
          }

          if (stockStatusChanged) {
            stockUpdates.push(item)
            if (!inStock) {
              outOfStockProducts.push(item)
              markedOutOfStock++
            } else {
              markedInStock++
            }
          }

          if (!isPriceChanged && !stockStatusChanged) {
            unchangedProducts.push({
              id: prod.id,
              name: prod.name,
              price: Number(prod.price),
              stock: prod.stock,
              sourceDomain: prod.sourceDomain,
            })
          }
        })
      )

      if (i + batchSize < eligibleProducts.length) {
        await new Promise((r) => setTimeout(r, 150))
      }
    }

    // 4. If live mode (not dryRun), apply updates to Supabase
    if (!dryRun) {
      const itemsToUpdate = new Map<
        number,
        { price?: number; stock?: number; features?: string[]; image?: string; swatch_images?: string[] }
      >()

      for (const p of priceUpdates) {
        const cur = itemsToUpdate.get(p.id) || {}
        cur.price = p.newPrice
        itemsToUpdate.set(p.id, cur)
      }

      for (const s of stockUpdates) {
        const cur = itemsToUpdate.get(s.id) || {}
        cur.stock = s.newStock
        itemsToUpdate.set(s.id, cur)
      }

      for (const [id, imgPatch] of Array.from(imagePatches.entries())) {
        const cur = itemsToUpdate.get(id) || {}
        if (imgPatch.image) cur.image = imgPatch.image
        if (imgPatch.swatch_images) cur.swatch_images = imgPatch.swatch_images
        itemsToUpdate.set(id, cur)
      }

      for (const r of removedProducts) {
        const orig = dbProducts.find((p) => p.id === r.id)
        const rawFeats: string[] = Array.isArray(orig?.features) ? orig.features : []
        const updatedFeats = [
          ...rawFeats.filter((f) => !f.startsWith("__epic_status:") && f !== "not_on_epic"),
          "__epic_status:not_on_epic__",
        ]
        const cur = itemsToUpdate.get(r.id) || {}
        cur.stock = 0
        cur.features = updatedFeats
        itemsToUpdate.set(r.id, cur)
      }

      const entries = Array.from(itemsToUpdate.entries())
      const updateBatchSize = 20
      for (let i = 0; i < entries.length; i += updateBatchSize) {
        const chunk = entries.slice(i, i + updateBatchSize)
        await Promise.all(
          chunk.map(([id, patch]) =>
            supabase
              .from("products")
              .update({
                ...(patch.price !== undefined ? { price: patch.price } : {}),
                ...(patch.stock !== undefined ? { stock: patch.stock } : {}),
                ...(patch.features ? { features: patch.features } : {}),
                ...(patch.image ? { image: patch.image } : {}),
                ...(patch.swatch_images ? { swatch_images: patch.swatch_images } : {}),
                updated_at: new Date().toISOString(),
              })
              .eq("id", id)
          )
        )
      }

      // Log audit trail & revalidate on final batch
      if (!hasMore) {
        try {
          await logAuditEvent({
            module: "inventory",
            action: "stock_adjusted",
            record_id: "origin-sync",
            record_number: originFilter,
            description: `Origin Sync (${originFilter}): scanned ${totalEligible} origin products (batch ${offset + 1}-${nextOffset}: ${priceUpdates.length} price updates, ${markedInStock} in-stock, ${markedOutOfStock} out-of-stock, ${imagesMigrated} images stored).`,
            user_email: options.userEmail,
            user_name: options.userName,
            branch_id: options.branchId,
            branch_name: options.branchName,
          })
        } catch (auditErr) {
          console.warn("Could not write audit log for origin sync:", auditErr)
        }

        try {
          revalidatePath("/admin/products")
          revalidatePath("/admin/inventory")
          revalidatePath("/shop")
          revalidatePath("/")
        } catch {}
      }
    }

    return {
      success: true,
      dryRun,
      originFilter,
      summary: {
        totalInDatabase: dbProducts.length,
        totalEligible,
        scanned: eligibleProducts.length,
        matchedWithOrigin: eligibleProducts.length,
        pricesUpdated: priceUpdates.length,
        stockUpdated: stockUpdates.length,
        markedInStock,
        markedOutOfStock,
        removedFromOrigin: removedProducts.length,
        imagesMigrated,
        unchanged: unchangedProducts.length,
      },
      pagination: {
        offset,
        batchLimit,
        totalEligible,
        nextOffset,
        hasMore,
      },
      priceUpdates,
      stockUpdates,
      outOfStockProducts,
      removedProducts,
      unchangedProducts,
    }
  } catch (error: any) {
    console.error("Error in synchronizeOriginCatalog:", error)
    return {
      success: false,
      dryRun,
      originFilter,
      summary: {
        totalInDatabase: 0,
        totalEligible: 0,
        scanned: 0,
        matchedWithOrigin: 0,
        pricesUpdated: 0,
        stockUpdated: 0,
        markedInStock: 0,
        markedOutOfStock: 0,
        removedFromOrigin: 0,
        imagesMigrated: 0,
        unchanged: 0,
      },
      priceUpdates: [],
      stockUpdates: [],
      outOfStockProducts: [],
      removedProducts: [],
      unchangedProducts: [],
      error: error?.message || "Unexpected synchronization failure",
    }
  }
}
