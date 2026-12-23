import { isFocusChainItem } from "@shared/focus-chain-utils"
import { ChevronRight, ListChecksIcon } from "lucide-react"
import React, { useMemo } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { toolIcon } from "./ToolPresentation"

interface ParsedItem {
    text: string
    heading: string | null
    /** Prefix marker: "[+]" = selected this round, "[-]" = rejected this round, "done" = already [x] */
    prefix: "[+]" | "[-]" | "done" | null
}

interface FocusChainChangeRowProps {
    plan: string
    reason: string
    /** Whether this focus chain change was auto-approved (no user interaction needed) */
    autoApproved?: boolean
    applied?: boolean
    /** Controlled expansion state for the message row. */
    isExpanded?: boolean
    /** Toggle the controlled expansion state. */
    onToggleExpand?: () => void
    selection?: string[]
    onSelectionChange?: (selection: string[]) => void
}

/** Check if plan has prefix markers ([+] or [-]), meaning it was already approved */
export function hasPlanMarkers(plan: string): boolean {
    return /^\s*\[[+-]\] - \[/m.test(plan)
}

/**
 * Parse plan text into structured items.
 * - "- [x] item" → prefix="done" (already completed, no checkbox)
 * - "[+] - [ ] item" → prefix="[+]" (selected this approval round)
 * - "[-] - [ ] item" → prefix="[-]" (rejected this approval round)
 * - "- [ ] item" → prefix=null (pending, needs checkbox)
 */
function parsePlan(plan: string): { title: string | null; items: ParsedItem[] } {
    const lines = plan.split("\n")
    let title: string | null = null
    const items: ParsedItem[] = []
    let currentHeading: string | null = null

    for (const line of lines) {
        const trimmed = line.trim()
        if (!trimmed) continue
        if (trimmed.startsWith("# ") && !trimmed.startsWith("## ")) {
            title = trimmed.replace(/^#\s+/, "")
        } else if (trimmed.startsWith("## ")) {
            currentHeading = trimmed.replace(/^##\s+/, "")
        } else if (isFocusChainItem(trimmed)) {
            let prefix: ParsedItem["prefix"] = null
            let text = trimmed

            if (/^- \[x\]/i.test(trimmed)) {
                prefix = "done"
                text = trimmed.replace(/^-\s*\[[xX]\]\s*/, "").trim()
            } else if (/^\[\+\]/.test(trimmed)) {
                prefix = "[+]"
                text = trimmed.replace(/^\[\+\]\s*-\s*\[\s*\]\s*/, "").trim()
            } else if (/^\[-\]/.test(trimmed)) {
                prefix = "[-]"
                text = trimmed.replace(/^\[-\]\s*-\s*\[\s*\]\s*/, "").trim()
            } else {
                text = trimmed.replace(/^-\s*\[\s*\]\s*/, "").trim()
            }
            items.push({ text, heading: currentHeading, prefix })
        }
    }
    return { title, items }
}

export const FocusChainChangeRow: React.FC<FocusChainChangeRowProps> = ({
    selection,
    plan,
    reason,
    autoApproved,
    applied,
    isExpanded = true,
    onToggleExpand,
    onSelectionChange,
}) => {
    const { t } = useUiTranslation()
    const { title, items } = useMemo(() => parsePlan(plan), [plan])

    const hasMarkers = hasPlanMarkers(plan)
    const selected = new Set(selection)
    const isActive = !!onSelectionChange && !hasMarkers && !autoApproved
    const toggleItem = (value: string) => {
        if (selected.has(value)) selected.delete(value)
        else selected.add(value)
        onSelectionChange?.([...selected])
    }
    let pending = 0
    const hasApproved = (applied && !autoApproved) || (hasMarkers && items.some((item) => item.prefix === "[+]"))
    const isRejected = hasMarkers && !hasApproved

    const toggleLabel = isExpanded ? t("chatRows.focusChain.collapse") : t("chatRows.focusChain.expand")

    return (
        <div className="flex max-h-[60vh] min-h-0 min-w-0 flex-col overflow-hidden rounded-sm">
            {(reason || applied || autoApproved) && (
                <button
                    aria-expanded={isExpanded}
                    aria-label={toggleLabel}
                    className={cn(
                        "flex min-h-7 w-full shrink-0 cursor-pointer items-center gap-1.5 border-0 px-1.5 py-0.5 text-left text-sm text-foreground focus-visible:-outline-offset-2",
                        isExpanded ? "bg-foreground/15" : "bg-transparent hover:bg-toolbar-hover",
                    )}
                    disabled={!onToggleExpand}
                    onClick={onToggleExpand}
                    title={reason}
                    type="button">
                    <ChevronRight
                        aria-hidden="true"
                        className={cn(
                            "size-3.5 shrink-0 text-description motion-safe:transition-transform",
                            isExpanded && "rotate-90",
                        )}
                    />
                    <ListChecksIcon aria-hidden="true" className={cn(toolIcon, "text-description")} />
                    <span className={cn("min-w-0 flex-1 font-medium", isExpanded ? "wrap-anywhere" : "truncate")}>
                        {reason || title}
                    </span>
                    <span className="flex shrink-0 items-center gap-1 whitespace-nowrap">
                        {autoApproved && (
                            <span className="text-xs font-semibold text-green-600 bg-green-100 rounded px-2 py-0.5">
                                {t("chatRows.focusChain.autoApproved")}
                            </span>
                        )}
                        {isRejected && (
                            <span className="text-xs font-semibold text-red-600 bg-red-100 rounded px-2 py-0.5">
                                {t("chatRows.focusChain.rejected")}
                            </span>
                        )}
                        {hasApproved && (
                            <span className="text-xs font-semibold text-green-600 bg-green-100 rounded px-2 py-0.5">
                                {t("chatRows.focusChain.approved")}
                            </span>
                        )}
                    </span>
                </button>
            )}

            {isExpanded && (
                <div
                    className="card-scroll-inset min-h-0 overflow-y-auto overscroll-x-contain bg-foreground/5 px-2 py-0.5 wrap-anywhere"
                    data-testid="focus-chain-change-details">
                    {title && <div className="text-base font-bold">{title}</div>}

                    {items.length > 0 ? (
                        items.map((item, idx) => {
                            const value = item.prefix === "done" ? undefined : String(pending++)
                            const prevHeading = idx > 0 ? items[idx - 1].heading : null
                            const showHeading = item.heading && item.heading !== prevHeading
                            return (
                                <React.Fragment key={idx}>
                                    {showHeading && (
                                        <div className="text-sm font-medium text-muted-foreground mt-1">{item.heading}</div>
                                    )}
                                    <div className="flex items-center gap-1.5">
                                        {value === undefined ? (
                                            <>
                                                <span className="text-sm text-success">✓</span>
                                                <span>{item.text}</span>
                                            </>
                                        ) : (
                                            <label className="flex min-w-0 items-center gap-1.5 py-0.5">
                                                <input
                                                    checked={isActive ? selected.has(value) : item.prefix !== "[-]"}
                                                    className="m-0 shrink-0 accent-[var(--vscode-button-background)]"
                                                    disabled={!isActive}
                                                    onChange={() => toggleItem(value)}
                                                    type="checkbox"
                                                />
                                                <span className="min-w-0 wrap-anywhere">{item.text}</span>
                                            </label>
                                        )}
                                    </div>
                                </React.Fragment>
                            )
                        })
                    ) : (
                        <div className="text-base text-muted-foreground italic">{plan}</div>
                    )}
                </div>
            )}
        </div>
    )
}
