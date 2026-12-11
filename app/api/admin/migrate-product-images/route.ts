import { NextRequest, NextResponse } from "next/server"
import { verifyAdminSession } from "@/lib/admin-auth"
import { getSupabaseServiceClient, extractProductOriginInfo } from "@/lib/origin-scraper"
import {
  ingestProductImages,
  isSupabaseProductImageUrl,
  isBadProductImageUrl,
} from "@/lib/product-image-storage"

export const dynamic = "force-dynamic"
export const maxDuration = 180

export async function POST(request: NextRequest) {
  try {
    const { isAdmin } = await verifyAdminSession()
    if (!isAdmin) {
      return NextResponse.json({ success: false, error: "Unauthorized" }, { status: 401 })
    }

    const body = await request.json().catch(() => ({}))
    const batchLimit = Math.min(Math.max(1, Number(body.batchLimit || 25)), 50)
    const offset = Math.max(0, Number(body.offset || 0))

    const supabase = getSupabaseServiceClient()
    const { data: rows, error } = await supabase
      .from("products")
      .select("id, name, image, swatch_images, features")
      .order("id", { ascending: true })
      .range(offset, offset + batchLimit - 1)

    if (error) {
      return NextResponse.json({ success: false, error: error.message }, { status: 500 })
    }

    const products = rows || []
    let migrated = 0
    let skipped = 0
    let failed = 0

    for (const prod of products) {
      const currentMain = (prod.image || "").trim()
      const currentSwatches: string[] = Array.isArray(prod.swatch_images) ? prod.swatch_images : []
      const needsMain = !isBadProductImageUrl(currentMain) && !isSupabaseProductImageUrl(currentMain)
      const needsSwatches = currentSwatches.some((s) => !isBadProductImageUrl(s) && !isSupabaseProductImageUrl(s))

      if (!needsMain && !needsSwatches) {
        skipped++
        continue
      }

      const { sourceUrl, sourceDomain } = extractProductOriginInfo(prod)
      const ingested = await ingestProductImages({
        mainImage: currentMain,
        swatchImages: currentSwatches,
        refererUrl: sourceUrl || currentMain,
        supabase,
      })

      const mainChanged = ingested.mainImage && ingested.mainImage !== currentMain
      const swatchesChanged =
        ingested.swatchImages.length > 0 &&
        JSON.stringify(ingested.swatchImages) !== JSON.stringify(currentSwatches)

      if (!mainChanged && !swatchesChanged) {
        failed++
        continue
      }

      const curFeatures: string[] = Array.isArray(prod.features) ? prod.features : []
      const hasSourceTag = curFeatures.some(
        (f) => typeof f === "string" && (f.startsWith("__source_") || f.startsWith("__epic_url:"))
      )

      const { error: updateErr } = await supabase
        .from("products")
        .update({
          ...(mainChanged ? { image: ingested.mainImage } : {}),
          ...(swatchesChanged ? { swatch_images: ingested.swatchImages } : {}),
          ...(!hasSourceTag && sourceDomain && sourceDomain !== "other"
            ? { features: [...curFeatures, `__source_domain:${sourceDomain}__`] }
            : {}),
          updated_at: new Date().toISOString(),
        })
        .eq("id", prod.id)

      if (updateErr) failed++
      else migrated++
    }

    return NextResponse.json({
      success: true,
      processed: products.length,
      migrated,
      skipped,
      failed,
      nextOffset: offset + products.length,
      hasMore: products.length === batchLimit,
    })
  } catch (error: any) {
    return NextResponse.json(
      { success: false, error: error?.message || "Failed to migrate product images" },
      { status: 500 }
    )
  }
}
