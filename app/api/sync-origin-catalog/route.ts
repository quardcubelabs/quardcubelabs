import { NextRequest, NextResponse } from "next/server"
import { synchronizeOriginCatalog, type OriginSyncResult } from "@/lib/origin-scraper"
import { verifyAdminSession } from "@/lib/admin-auth"

export const dynamic = "force-dynamic"
export const maxDuration = 180 // allow up to 3 minutes

function formatOriginSyncResponse(result: OriginSyncResult) {
  return {
    ...result,
    summary: {
      ...result.summary,
      scrapedFromEpic: result.summary.scanned,
      matched: result.summary.matchedWithOrigin,
      updated: result.summary.pricesUpdated,
      added: result.summary.markedInStock,
      unlisted: result.summary.markedOutOfStock + result.summary.removedFromOrigin,
    },
    updatedProducts: result.priceUpdates.map((p) => ({
      id: p.id,
      name: p.name,
      oldPrice: p.oldPrice,
      newPrice: p.newPrice,
      rawEpicPrice: p.rawOriginPrice || 0,
      difference: p.priceDifference,
      sourceDomain: p.sourceDomain,
    })),
    unlistedProducts: result.outOfStockProducts.concat(result.removedProducts).map((p) => ({
      id: p.id,
      name: p.name,
      price: p.newPrice,
      category: p.sourceDomain,
      stock: p.newStock,
      reason: p.isRemovedFromOrigin
        ? "Removed from origin site"
        : "Marked Out of Stock on origin site",
    })),
    addedProducts: result.stockUpdates
      .filter((s) => s.inStock)
      .map((p) => ({
        id: p.id,
        name: p.name,
        category: p.sourceDomain,
        price: p.newPrice,
        rawEpicPrice: p.rawOriginPrice || 0,
        stock: p.newStock,
        epicUrl: p.sourceUrl,
      })),
  }
}

export async function POST(request: NextRequest) {
  try {
    const { isAdmin, user } = await verifyAdminSession()
    if (!isAdmin) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Admin privileges required" },
        { status: 401 }
      )
    }

    const body = await request.json().catch(() => ({}))
    const dryRun = Boolean(body.dryRun)
    const originDomain = typeof body.originDomain === "string" ? body.originDomain : "all"
    const offset = typeof body.offset === "number" && body.offset >= 0 ? body.offset : 0
    const batchLimit =
      typeof body.batchLimit === "number" && body.batchLimit > 0 ? body.batchLimit : 25

    const result = await synchronizeOriginCatalog({
      dryRun,
      originDomain,
      offset,
      batchLimit,
      userEmail: user?.email,
      userName: user?.staffMember?.full_name || user?.name || user?.email,
      branchId: user?.staffMember?.branch_id,
      branchName: user?.staffMember?.branch_name,
    })

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.error || "Failed to synchronize catalog with origin websites" },
        { status: 500 }
      )
    }

    return NextResponse.json(formatOriginSyncResponse(result))
  } catch (error: any) {
    console.error("Error in sync-origin-catalog POST:", error)
    return NextResponse.json(
      { success: false, error: error?.message || "Internal server error" },
      { status: 500 }
    )
  }
}

export async function GET(request: NextRequest) {
  try {
    const { isAdmin, user } = await verifyAdminSession()
    if (!isAdmin) {
      return NextResponse.json(
        { success: false, error: "Unauthorized: Admin privileges required" },
        { status: 401 }
      )
    }

    const { searchParams } = new URL(request.url)
    const dryRun = searchParams.get("apply") !== "true"
    const originDomain = searchParams.get("origin") || "all"
    const offset = Math.max(0, parseInt(searchParams.get("offset") || "0", 10) || 0)
    const batchLimit = Math.max(1, parseInt(searchParams.get("batchLimit") || "25", 10) || 25)

    const result = await synchronizeOriginCatalog({
      dryRun,
      originDomain,
      offset,
      batchLimit,
      userEmail: user?.email,
      userName: user?.staffMember?.full_name || user?.name || user?.email,
    })

    if (!result.success) {
      return NextResponse.json(
        { success: false, error: result.error || "Failed to synchronize catalog with origin websites" },
        { status: 500 }
      )
    }

    return NextResponse.json(formatOriginSyncResponse(result))
  } catch (error: any) {
    console.error("Error in sync-origin-catalog GET:", error)
    return NextResponse.json(
      { success: false, error: error?.message || "Internal server error" },
      { status: 500 }
    )
  }
}
