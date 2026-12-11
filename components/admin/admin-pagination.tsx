"use client"

import React from "react"
import { ChevronsLeft, ChevronLeft, ChevronRight, ChevronsRight } from "lucide-react"
import { cn } from "@/lib/utils"
import { useAdminTheme } from "@/contexts/admin-theme-context"

interface AdminPaginationProps {
  currentPage: number
  totalPages: number
  totalItems?: number
  onPageChange: (page: number) => void
  pageSize?: number
  className?: string
}

export function AdminPagination({
  currentPage,
  totalPages,
  onPageChange,
  className,
}: AdminPaginationProps) {
  const { isDark } = useAdminTheme()

  if (totalPages <= 1) return null

  const goToPage = (page: number) => {
    onPageChange(Math.max(1, Math.min(totalPages, page)))
  }

  const pageNumbers: (number | string)[] = []
  if (totalPages <= 7) {
    for (let i = 1; i <= totalPages; i++) pageNumbers.push(i)
  } else {
    pageNumbers.push(1)
    if (currentPage > 3) pageNumbers.push("...")
    const start = Math.max(2, currentPage - 1)
    const end = Math.min(totalPages - 1, currentPage + 1)
    for (let i = start; i <= end; i++) pageNumbers.push(i)
    if (currentPage < totalPages - 2) pageNumbers.push("...")
    pageNumbers.push(totalPages)
  }

  const circleButton = cn(
    "w-9 h-9 sm:w-10 sm:h-10 rounded-full border border-navy/20 bg-white text-navy hover:bg-navy/10 disabled:opacity-30 disabled:pointer-events-none transition-colors flex items-center justify-center p-0 flex-shrink-0 cursor-pointer"
  )

  return (
    <div className={cn("mt-8 flex justify-center", className)}>
      <div className={cn(
        "inline-flex items-center gap-1 sm:gap-2 flex-wrap justify-center p-2 sm:p-2.5 rounded-full shadow-sm max-w-full border-2",
        isDark ? "bg-[#0a1033] border-teal/30" : "bg-white border-navy/20"
      )}>
        <button
          type="button"
          onClick={() => goToPage(1)}
          disabled={currentPage === 1}
          className={circleButton}
          title="First page"
          aria-label="First page"
        >
          <ChevronsLeft className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => goToPage(currentPage - 1)}
          disabled={currentPage === 1}
          className={circleButton}
          title="Previous page"
          aria-label="Previous page"
        >
          <ChevronLeft className="h-4 w-4" />
        </button>

        {pageNumbers.map((page, index) => {
          if (page === "...") {
            return (
              <span key={`dots-${index}`} className="w-6 sm:w-8 flex items-center justify-center text-xs font-bold text-navy/40 select-none">
                ...
              </span>
            )
          }
          const isActive = page === currentPage
          return (
            <button
              key={page}
              type="button"
              onClick={() => goToPage(page as number)}
              className={cn(
                "w-9 h-9 sm:w-10 sm:h-10 rounded-full flex items-center justify-center text-xs sm:text-sm font-bold p-0 transition-all flex-shrink-0 cursor-pointer",
                isActive
                  ? cn("bg-navy text-white shadow-md scale-105", isDark && "ring-2 ring-teal/60")
                  : isDark
                    ? "border border-teal/30 text-white hover:bg-teal/20"
                    : "border border-navy/20 text-navy hover:bg-teal/20"
              )}
            >
              {page}
            </button>
          )
        })}

        <button
          type="button"
          onClick={() => goToPage(currentPage + 1)}
          disabled={currentPage === totalPages}
          className={circleButton}
          title="Next page"
          aria-label="Next page"
        >
          <ChevronRight className="h-4 w-4" />
        </button>
        <button
          type="button"
          onClick={() => goToPage(totalPages)}
          disabled={currentPage === totalPages}
          className={circleButton}
          title="Last page"
          aria-label="Last page"
        >
          <ChevronsRight className="h-4 w-4" />
        </button>
      </div>
    </div>
  )
}

export default AdminPagination
