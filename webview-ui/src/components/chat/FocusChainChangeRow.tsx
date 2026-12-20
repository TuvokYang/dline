import { isFocusChainItem } from "@shared/focus-chain-utils"
import { VSCodeCheckbox } from "@vscode/webview-ui-toolkit/react"
import { ChevronRight, ListChecksIcon } from "lucide-react"
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react"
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
    /** Controlled expansion state for the message row. */
    isExpanded?: boolean
    /** Toggle the controlled expansion state. */
    onToggleExpand?: () => void
    onSelectionChange?: (selectedPlan: string) => void
}

/** Check if plan has prefix markers ([+] or [-]), meaning it was already approved */
export function hasPlanMarkers(plan: string): boolean {
    return /\[\+\]|\[-\]/.test(plan)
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

/**
 * Build plan text with prefix markers for message.text persistence.
 * Selected items → "[+] - [ ]", unselected → "[-] - [ ]".
 * Items with prefix="done" (already [x]) are output as "- [x]".
 */
export function buildSelectedPlan(plan: string, selected: Set<number>): string {
    const { title, items } = parsePlan(plan)
    const selectedLines: string[] = []
    let lastHeading: string | null = null
    for (let i = 0; i < items.length; i++) {
        const item = items[i]
        if (item.heading && item.heading !== lastHeading) {
            selectedLines.push(`## ${item.heading}`)
            lastHeading = item.heading
        }
        if (item.prefix === "done") {
            selectedLines.push(`- [x] ${item.text}`)
        } else if (selected.has(i)) {
            selectedLines.push(`[+] - [ ] ${item.text}`)
        } else {
            selectedLines.push(`[-] - [ ] ${item.text}`)
        }
    }
    return title ? `# ${title}\n${selectedLines.join("\n")}` : selectedLines.join("\n")
}

// useRef storage for synchronous reads — avoids useEffect async race
const selectedRef: { current: Set<number> | null } = { current: null }
const planRef: { current: string } = { current: "" }

/** Get the currently selected plan with [+]/[-] prefix markers for message.text */
export function getFocusChainSelectedPlan(): string {
    if (!selectedRef.current || !planRef.current) return planRef.current
    return buildSelectedPlan(planRef.current, selectedRef.current)
}

export const FocusChainChangeRow: React.FC<FocusChainChangeRowProps> = ({
    plan,
    reason,
    autoApproved,
    isExpanded = true,
    onToggleExpand,
    onSelectionChange,
}) => {
    const { t } = useUiTranslation()
    const { title, items } = useMemo(() => parsePlan(plan), [plan])

    // Auto-approved plans are not interactive — all items pre-selected, checkboxes disabled
    const isActive = useMemo(() => !autoApproved && !hasPlanMarkers(plan), [autoApproved, plan])

    const [selected, setSelected] = useState<Set<number>>(() => {
        if (hasPlanMarkers(plan)) {
            const init = new Set<number>()
            items.forEach((item, i) => {
                if (item.prefix === "[+]") init.add(i)
            })
            return init
        }
        if (selectedRef.current && planRef.current === plan) {
            return selectedRef.current
        }
        // All pending items selected by default (skip done items)
        const all = new Set<number>()
        items.forEach((_, i) => {
            if (items[i].prefix !== "done") all.add(i)
        })
        return all
    })

    const onSelectionChangeRef = useRef(onSelectionChange)
    onSelectionChangeRef.current = onSelectionChange

    useEffect(() => {
        selectedRef.current = selected
        planRef.current = plan
    }, [selected, plan])

    useEffect(() => {
        onSelectionChangeRef.current?.(getFocusChainSelectedPlan())
    }, [])

    const toggleItem = useCallback((index: number) => {
        setSelected((prev) => {
            const next = new Set(prev)
            next.has(index) ? next.delete(index) : next.add(index)
            selectedRef.current = next
            return next
        })
    }, [])

    const hasMarkers = hasPlanMarkers(plan)
    const hasApproved = hasMarkers && items.some((item) => item.prefix === "[+]")
    const isRejected = hasMarkers && !hasApproved

    const toggleLabel = isExpanded ? t("chatRows.focusChain.collapse") : t("chatRows.focusChain.expand")

    return (
        <div className="min-w-0 overflow-hidden rounded-sm">
            {(reason || autoApproved) && (
                <button
                    aria-expanded={isExpanded}
                    aria-label={toggleLabel}
                    className={cn(
                        "flex min-h-7 w-full cursor-pointer items-center gap-1.5 border-0 px-1.5 py-0.5 text-left text-sm text-foreground focus-visible:-outline-offset-2",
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
                    <span className={cn("min-w-0 flex-1 font-medium", isExpanded ? "wrap-anywhere" : "truncate")}>{reason}</span>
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
                    className="card-scroll-inset max-h-[80vh] overflow-y-auto bg-foreground/5 px-2 py-0.5 wrap-anywhere"
                    data-testid="focus-chain-change-details">
                    {title && <div className="text-base font-bold">{title}</div>}

                    {items.length > 0 ? (
                        items.map((item, idx) => {
                            const prevHeading = idx > 0 ? items[idx - 1].heading : null
                            const showHeading = item.heading && item.heading !== prevHeading
                            return (
                                <React.Fragment key={idx}>
                                    {showHeading && (
                                        <div className="text-sm font-medium text-muted-foreground mt-1">{item.heading}</div>
                                    )}
                                    <div className="flex items-center gap-1.5">
                                        {item.prefix === "done" ? (
                                            <span className="text-sm text-green-500">✓</span>
                                        ) : (
                                            <VSCodeCheckbox
                                                checked={selected.has(idx)}
                                                disabled={!isActive}
                                                onChange={() => toggleItem(idx)}
                                            />
                                        )}
                                        <span className="text-base">{item.text}</span>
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
