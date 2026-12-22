import { ChevronRightIcon, FoldVerticalIcon, TriangleAlertIcon } from "lucide-react"
import { useId, useLayoutEffect, useRef, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { parseApiErrorDetails } from "./ApiErrorBox"
import { ApiFailureContent } from "./ApiFailureContent"
import { statusTone, toolIcon } from "./ToolPresentation"

interface FailureProps {
    reason?: string
    error?: string
    expanded: boolean
    onToggle: () => void
}

export function CompactionFailureRow({ reason, error, expanded, onToggle }: FailureProps) {
    const { t } = useUiTranslation()
    const id = useId()
    const summary = useRef<HTMLSpanElement>(null)
    const [clipped, setClipped] = useState(false)
    const title = t("chatRows.errors.compactionFailedTitle")
    const diagnostic = error?.trim()
    const parsed = diagnostic ? parseApiErrorDetails(diagnostic, t) : undefined
    const message = parsed?.message.trim()
    const first = reason || message?.split(/\r?\n/, 1)[0] || t("chatRows.errors.compactionFailedFallback")
    const structured =
        parsed &&
        (parsed.status !== undefined ||
            parsed.code ||
            parsed.modelId ||
            parsed.providerId ||
            parsed.requestId ||
            parsed.additionalDetails.length > 0)
    const more = Boolean(structured || (message && message !== first))

    // Keep the measurement independent of the disclosure arrow and the expanded body.
    useLayoutEffect(() => {
        const node = summary.current
        if (!node) return
        const measure = () => setClipped(node.scrollWidth > node.clientWidth)
        measure()
        const observer = new ResizeObserver(measure)
        observer.observe(node)
        return () => observer.disconnect()
    }, [first])

    const expandable = more || clipped
    const open = expandable && expanded
    const showFull = open && clipped
    const remainder = message && message !== first ? (reason ? message : message.slice(first.length).trimStart()) : undefined
    return (
        <div className="flex max-h-[60vh] min-h-0 min-w-0 flex-col overflow-hidden rounded-sm" data-testid="compaction-error-box">
            <div className={cn("relative flex min-h-7 shrink-0 items-center gap-1.5 px-1.5", open && "bg-foreground/15")}>
                <FoldVerticalIcon aria-hidden="true" className={cn(toolIcon, "text-description")} />
                <span
                    className={cn(
                        "inline-flex shrink-0 items-center gap-1 text-base font-medium leading-5",
                        statusTone("failed"),
                    )}>
                    <TriangleAlertIcon aria-hidden="true" className="size-[1em]" />
                    {title}
                </span>
                <span
                    className={cn("ph-no-capture min-w-0 flex-1 truncate text-sm", showFull && "invisible")}
                    data-testid="compaction-error-box-message"
                    ref={summary}>
                    {first}
                </span>
                <span className="size-3.5 shrink-0">
                    {expandable && (
                        <button
                            aria-controls={id}
                            aria-expanded={open}
                            aria-label={`${title}: ${first}`}
                            className="absolute inset-0 flex cursor-pointer items-center justify-end border-0 bg-transparent pr-1.5 text-description hover:bg-foreground/5 focus-visible:-outline-offset-2"
                            onClick={onToggle}
                            type="button">
                            <ChevronRightIcon aria-hidden="true" className={cn("size-3.5", open && "rotate-90")} />
                        </button>
                    )}
                </span>
            </div>
            {expandable && (
                <div
                    className="card-scroll-inset ph-no-capture min-h-0 overflow-y-auto overscroll-x-contain bg-foreground/5 px-2 text-sm whitespace-pre-wrap wrap-anywhere select-text"
                    hidden={!open}
                    id={id}>
                    {structured ? (
                        <>
                            {showFull && reason}
                            <ApiFailureContent error={diagnostic} framed={false} title={t("chatRows.common.details")} />
                        </>
                    ) : (
                        [showFull && first, remainder].filter(Boolean).join("\n")
                    )}
                </div>
            )}
        </div>
    )
}
