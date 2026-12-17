import type { TaskActivityEvent } from "@shared/proto/dline/task"
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"
import { useMemo, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { statusTone, ToolStatusIcon } from "../ToolPresentation"
import { SubagentWorkSection } from "./SubagentWorkSection"
import { buildSubagentToolSteps, type SubagentToolStep } from "./subagent-activity-model"

type SubagentToolDetailsMode = "none" | "inline"

function ToolStep({
    step,
    index,
    compact,
    detailsMode,
}: {
    step: SubagentToolStep
    index: number
    compact: boolean
    detailsMode: SubagentToolDetailsMode
}) {
    const { t } = useUiTranslation()
    const [expanded, setExpanded] = useState(false)
    const status = step.status === "started" ? "running" : step.status
    const statusLabel =
        step.status === "started"
            ? t("chatRows.common.status.running")
            : step.status === "failed"
              ? t("chatRows.common.status.failed")
              : t("chatRows.common.status.done")
    const canExpandDetails = detailsMode === "inline" && Boolean(step.resultText || step.error)
    const summary = step.summary || ""

    return (
        <li className="min-w-0" data-testid="subagent-tool-step">
            <button
                aria-expanded={canExpandDetails ? expanded : undefined}
                className={cn(
                    "flex w-full min-w-0 items-center gap-1.5 border-0 bg-transparent text-left text-foreground",
                    compact ? "py-0.5 text-[10px]" : "rounded-xs px-1.5 py-1 text-[11px] hover:bg-toolbar-hover/40",
                    !canExpandDetails && "cursor-default",
                )}
                disabled={!canExpandDetails}
                onClick={() => canExpandDetails && setExpanded((value) => !value)}
                type="button">
                <span className="w-4 shrink-0 text-right font-mono text-[10px] text-description tabular-nums">{index + 1}</span>
                <ToolStatusIcon status={status} />
                <span
                    className="min-w-0 truncate font-mono font-medium"
                    data-testid="subagent-tool-step-name"
                    title={step.toolName}>
                    {step.toolName}
                </span>
                {summary && (
                    <span
                        className="min-w-0 flex-1 truncate font-mono text-description"
                        data-testid="subagent-tool-step-summary"
                        title={summary}>
                        {summary}
                    </span>
                )}
                <span
                    className="ml-auto flex shrink-0 items-center gap-1 text-[10px] text-description"
                    data-testid="subagent-tool-step-status">
                    {step.durationMs !== undefined && <span>{step.durationMs}ms</span>}
                    <span className={statusTone(status)}>{statusLabel}</span>
                    {canExpandDetails &&
                        (expanded ? <ChevronDownIcon className="size-3" /> : <ChevronRightIcon className="size-3" />)}
                </span>
            </button>
            {expanded && canExpandDetails && (
                <div
                    className="ml-7 min-w-0 border-l border-editor-group-border pl-2 pb-1 text-[11px]"
                    data-testid="subagent-tool-step-details">
                    {step.resultText && (
                        <pre className="m-0 max-h-[160px] overflow-auto whitespace-pre-wrap break-words font-mono text-foreground/80">
                            {step.resultText}
                        </pre>
                    )}
                    {step.error && <div className="whitespace-pre-wrap break-words text-error">{step.error}</div>}
                </div>
            )}
        </li>
    )
}

export function SubagentToolTimeline({
    events,
    steps,
    currentAttempt,
    compact = false,
    className,
    detailsMode = "inline",
    expanded,
    onToggle,
}: {
    events?: TaskActivityEvent[]
    steps?: readonly SubagentToolStep[]
    currentAttempt?: number
    compact?: boolean
    className?: string
    detailsMode?: SubagentToolDetailsMode
    expanded?: boolean
    onToggle?: () => void
}) {
    const { t } = useUiTranslation()
    const [localExpanded, setLocalExpanded] = useState(true)
    const open = expanded ?? localExpanded
    const projectedSteps = useMemo(() => steps ?? buildSubagentToolSteps(events, currentAttempt), [steps, events, currentAttempt])
    if (projectedSteps.length === 0) return null

    return (
        <SubagentWorkSection
            ariaLabel={t(open ? "chatRows.subagent.collapseTools" : "chatRows.subagent.expandTools")}
            contentClassName={className}
            expanded={open}
            onToggle={onToggle ?? (() => setLocalExpanded((value) => !value))}
            scrollTestId="subagent-tools-scroll"
            title={t("chatRows.subagent.section.tools", { count: projectedSteps.length })}>
            <ol className={cn("m-0 min-w-0 list-none p-0", !compact && "space-y-0.5")} data-testid="subagent-tool-timeline">
                {projectedSteps.map((step, index) => (
                    <ToolStep compact={compact} detailsMode={detailsMode} index={index} key={step.toolCallId} step={step} />
                ))}
            </ol>
        </SubagentWorkSection>
    )
}
