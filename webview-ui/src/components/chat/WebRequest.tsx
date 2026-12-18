import { ChevronRightIcon } from "lucide-react"
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

interface WebRequestProps {
    kind: "web-search" | "web-fetch"
    source?: string
    pendingApproval: boolean
    children: ReactNode
}

const previewLines = 2

/** Measure the unbounded request, not the viewport that shrinks when results open. */
export default function WebRequest({ kind, source, pendingApproval, children }: WebRequestProps) {
    const { t } = useUiTranslation()
    const id = useId()
    const content = useRef<HTMLDivElement>(null)
    const [overflow, setOverflow] = useState(false)
    const [expanded, setExpanded] = useState(pendingApproval)
    const open = overflow && expanded

    useLayoutEffect(() => {
        const node = content.current
        if (!node) return
        const measure = () => {
            if (!node.clientWidth) return
            // Only text counts towards the preview. Expanded rows also have gaps between entries.
            const lineHeight = Number.parseFloat(getComputedStyle(node).lineHeight)
            const height = Array.from(node.children).reduce((sum, entry) => sum + entry.clientHeight, 0)
            setOverflow(height > previewLines * lineHeight + 1)
        }
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        return () => observer.disconnect()
    }, [])

    const label =
        kind === "web-search"
            ? t(open ? "chatRows.webSearch.collapseQuery" : "chatRows.webSearch.expandQuery")
            : t(open ? "chatRows.webFetch.collapseRequest" : "chatRows.webFetch.expandRequest")
    return (
        <>
            {(source || overflow) && (
                <div className="flex shrink-0 items-center justify-between gap-2 text-xs text-description">
                    {source && <span className="min-w-0 font-semibold">{source}</span>}
                    {overflow && (
                        <button
                            aria-controls={id}
                            aria-expanded={open}
                            className="flex min-h-6 shrink-0 cursor-pointer items-center gap-1 rounded-sm border-0 bg-transparent px-1 hover:bg-toolbar-hover focus-visible:-outline-offset-1"
                            data-testid={`${kind}-request-toggle`}
                            onClick={() => setExpanded((value) => !value)}
                            type="button">
                            <ChevronRightIcon aria-hidden="true" className={cn("size-3", open && "rotate-90")} />
                            {label}
                        </button>
                    )}
                </div>
            )}
            <div
                className={cn(
                    "min-w-0 shrink-0 leading-5",
                    open ? "max-h-[clamp(3lh,min(16vh,25cqh),8lh)] overflow-y-auto overscroll-contain" : "overflow-clip",
                )}
                data-testid={`${kind}-request`}
                id={id}
                style={open ? undefined : { maxHeight: `${previewLines}lh` }}>
                <div className={cn("ph-no-capture leading-5 wrap-anywhere *:leading-5", open && "space-y-2")} ref={content}>
                    {children}
                </div>
            </div>
        </>
    )
}
