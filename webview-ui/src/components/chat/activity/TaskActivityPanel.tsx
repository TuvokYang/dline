import type { UiMessage } from "@shared/ExtensionMessage"
import type { TaskActivity } from "@shared/proto/dline/task"
import { AlarmClockIcon, BotIcon, ChevronRightIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { type UiMessageKey } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { CommandOutputContent } from "../CommandOutputRow"
import { CommandToggle } from "../CommandToggle"
import type { ChatState } from "../chat-view/types/chatTypes"
import { getCommandEnvironmentLabel, getCommandOutputSummary } from "../command-output"
import {
    ExecutionMode,
    StatusLabel,
    StatusRail,
    statusTone,
    ToolCopy,
    ToolStatusIcon,
    toolDetail,
    toolHeader,
    toolRow,
    toolToggle,
} from "../ToolPresentation"
import { ActivityActions } from "./ActivityActions"
import { ConversationTools, conversationTools } from "./ConversationTools"
import { SubagentMetrics } from "./SubagentMetrics"
import { SubagentRetryTimeline } from "./SubagentRetryTimeline"
import { SubagentRuntimeConfig } from "./SubagentRuntimeConfig"
import { SubagentToolTimeline } from "./SubagentToolTimeline"
import { buildSubagentActivityPresentation, parseSubagentActivityDetail } from "./subagent-activity-model"
import { useTaskActivities } from "./useTaskActivities"

export type StatusFilter = "active" | "all"
export type KindFilter = "all" | "subagent" | "command"

export interface TaskActivityFilters {
    status: StatusFilter
    kind: KindFilter
}

export const DEFAULT_TASK_ACTIVITY_FILTERS: TaskActivityFilters = {
    status: "active",
    kind: "all",
}

const ACTIVE_STATUSES = new Set(["awaiting_approval", "running", "cancelling"])

/**
 * Product-owned statuses; anything else stays as the protocol named it.
 *
 * `as const` keeps each value a literal, so resolving one keeps the no-argument
 * message type and `t` stays fully checked.
 */
const STATUS_LABEL_KEYS = {
    awaiting_approval: "chatRows.common.status.awaiting_approval",
    running: "chatRows.common.status.running",
    cancelling: "chatRows.common.status.cancelling",
    completed: "chatRows.common.status.completed",
    failed: "chatRows.common.status.failed",
    cancelled: "chatRows.common.status.cancelled",
    interrupted: "chatRows.common.status.interrupted",
    skipped: "chatRows.common.status.skipped",
    timeout: "chatRows.common.status.timeout",
} as const satisfies Record<string, UiMessageKey>

type ActivityStatusKey = (typeof STATUS_LABEL_KEYS)[keyof typeof STATUS_LABEL_KEYS]

function statusLabelKey(status: string): ActivityStatusKey | undefined {
    return status in STATUS_LABEL_KEYS ? STATUS_LABEL_KEYS[status as keyof typeof STATUS_LABEL_KEYS] : undefined
}

export function formatCommandTimeout(timeoutSeconds: number): string {
    return timeoutSeconds >= 3600 ? `${(timeoutSeconds / 3600).toFixed(1)} h` : `${timeoutSeconds} s`
}

function formatDuration(activity: TaskActivity): string {
    const end = activity.finishedAt ?? Date.now()
    const seconds = Math.max(0, Math.floor((end - activity.createdAt) / 1000))
    const minutes = Math.floor(seconds / 60)
    return minutes > 0 ? `${minutes}:${String(seconds % 60).padStart(2, "0")}` : `${seconds}s`
}

/** Resolve a status label without treating the English spelling as identity. */
function useActivityStatusLabel(): (status: string) => string {
    const { t } = useUiTranslation()
    return (status: string) => {
        const key = statusLabelKey(status)
        return key ? t(key) : status.replaceAll("_", " ")
    }
}

function CommandTiming({ activity }: { activity: TaskActivity }) {
    const { t } = useUiTranslation()
    const timeout = activity.timeoutSeconds
    return (
        <div
            className="flex h-6 shrink-0 items-center gap-1 text-left text-[11px] text-description tabular-nums"
            data-testid="command-timing">
            <span className="min-w-[5ch]">{formatDuration(activity)}</span>
            {timeout !== undefined && timeout > 0 && (
                <span
                    aria-label={t("chatRows.activity.commandTimeoutAria", { timeout: formatCommandTimeout(timeout) })}
                    className="inline-flex shrink-0 items-center gap-0.5 leading-none"
                    role="img"
                    title={t("chatRows.activity.commandTimeoutTitle")}>
                    <AlarmClockIcon aria-hidden="true" className="size-[11px] shrink-0" />
                    <span className="leading-none">{formatCommandTimeout(timeout)}</span>
                </span>
            )}
        </div>
    )
}

function ActivityToggle({ activity, expanded, onToggle }: { activity: TaskActivity; expanded: boolean; onToggle: () => void }) {
    const statusLabel = useActivityStatusLabel()
    const label = statusLabel(activity.status)
    const labels = Object.keys(STATUS_LABEL_KEYS).map(statusLabel)
    const background = activity.executionMode === "background"
    if (activity.kind === "command") {
        return (
            <CommandToggle
                activity
                background={background}
                command={activity.detail || activity.title}
                environment={getCommandEnvironmentLabel(activity.output)}
                expanded={expanded}
                label={label}
                labels={labels}
                onToggle={onToggle}
                status={activity.status}
                summary={getCommandOutputSummary(activity.output) ?? getCommandOutputSummary(activity.latestEvent)}
            />
        )
    }
    return (
        <button
            aria-expanded={expanded}
            className={cn(toolToggle, "flex-wrap gap-y-0 leading-5")}
            data-testid="activity-toggle"
            onClick={onToggle}
            type="button">
            <span className="flex min-h-6 flex-wrap items-center gap-x-1" data-testid="activity-metadata">
                <BotIcon className={cn("size-4 shrink-0", statusTone(activity.status))} data-testid="activity-kind-icon" />
                <span className="inline-flex items-center gap-1" data-testid="activity-status-chip">
                    <ToolStatusIcon status={activity.status} />
                    <StatusLabel label={label} labels={labels} status={activity.status} />
                </span>
                <ExecutionMode background={background} compact={!expanded} source="activity" />
                <ChevronRightIcon aria-hidden="true" className={cn("size-3.5 text-description", expanded && "rotate-90")} />
            </span>
            <span className="min-w-0 truncate" title={activity.title}>
                {activity.title}
            </span>
        </button>
    )
}

function CommandActivityOutput({ activity }: { activity: TaskActivity }) {
    const [isOutputFullyExpanded, setIsOutputFullyExpanded] = useState(false)
    if (!activity.output && !activity.logPath) return null
    return (
        <CommandOutputContent
            isCommandActive={ACTIVE_STATUSES.has(activity.status)}
            isContainerExpanded={true}
            isOutputFullyExpanded={isOutputFullyExpanded}
            logPath={activity.logPath}
            onToggle={() => setIsOutputFullyExpanded((value) => !value)}
            output={activity.output ?? ""}
            presentation="activity"
        />
    )
}

export function TaskActivityPanel({
    taskId,
    taskInstanceId,
    focusActivityId,
    messages,
    chatState,
    filters,
    onFiltersChange,
}: {
    taskId: string
    taskInstanceId?: string
    focusActivityId?: string
    messages: readonly UiMessage[]
    chatState: Pick<ChatState, "expandedRows" | "setExpandedRows">
    filters?: TaskActivityFilters
    onFiltersChange?: (filters: TaskActivityFilters) => void
}) {
    const { t } = useUiTranslation()
    const { activities } = useTaskActivities(taskId, taskInstanceId)
    const [internalFilters, setInternalFilters] = useState<TaskActivityFilters>(DEFAULT_TASK_ACTIVITY_FILTERS)
    const selectedFilters = filters ?? internalFilters
    const tools = useMemo(
        () =>
            !focusActivityId && selectedFilters.kind === "all" && selectedFilters.status === "all"
                ? conversationTools(messages)
                : [],
        [focusActivityId, messages, selectedFilters],
    )
    const [expanded, setExpanded] = useState<Record<string, boolean>>({})
    const itemRefs = useRef(new Map<string, HTMLDivElement>())
    const handledFocusId = useRef<string>()
    const updateFilters = (nextFilters: TaskActivityFilters) => {
        if (!filters) setInternalFilters(nextFilters)
        onFiltersChange?.(nextFilters)
    }
    useEffect(() => {
        if (!focusActivityId) return
        setExpanded((value) => ({ ...value, [focusActivityId]: true }))
        handledFocusId.current = undefined
    }, [focusActivityId])
    const filtered = useMemo(
        () =>
            focusActivityId
                ? activities.filter((activity) => activity.activityId === focusActivityId)
                : activities.filter(
                      (activity) =>
                          (selectedFilters.status === "all" || ACTIVE_STATUSES.has(activity.status)) &&
                          (selectedFilters.kind === "all" || activity.kind === selectedFilters.kind),
                  ),
        [selectedFilters, activities, focusActivityId],
    )
    useEffect(() => {
        if (!focusActivityId || handledFocusId.current === focusActivityId) return
        if (!filtered.some((activity) => activity.activityId === focusActivityId)) return
        const frame = requestAnimationFrame(() => {
            itemRefs.current.get(focusActivityId)?.scrollIntoView({ block: "center" })
            handledFocusId.current = focusActivityId
        })
        return () => cancelAnimationFrame(frame)
    }, [filtered, focusActivityId])

    return (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
            <div className="mx-3.5 space-y-2 border-b border-editor-group-border px-0.5 py-2">
                <div className="flex flex-wrap gap-1" data-testid="activity-status-filters">
                    {(["active", "all"] as const).map((filter) => (
                        <button
                            className={cn("rounded-xs border px-2 py-1 text-xs cursor-pointer", {
                                "border-link bg-link/10 text-foreground": selectedFilters.status === filter,
                                "border-editor-group-border bg-transparent text-description": selectedFilters.status !== filter,
                            })}
                            data-testid={`activity-status-filter-${filter}`}
                            key={filter}
                            onClick={() => updateFilters({ ...selectedFilters, status: filter })}
                            type="button">
                            {filter === "active" ? t("chatRows.activity.filters.active") : t("chatRows.activity.filters.all")}
                        </button>
                    ))}
                </div>
                <div className="flex flex-wrap gap-1" data-testid="activity-kind-filters">
                    {(["all", "subagent", "command"] as const).map((filter) => (
                        <button
                            className={cn("rounded-xs border px-2 py-1 text-[11px] cursor-pointer", {
                                "border-link bg-link/10 text-foreground": selectedFilters.kind === filter,
                                "border-editor-group-border bg-transparent text-description": selectedFilters.kind !== filter,
                            })}
                            data-testid={`activity-kind-filter-${filter}`}
                            key={filter}
                            onClick={() => updateFilters({ ...selectedFilters, kind: filter })}
                            type="button">
                            {filter === "all"
                                ? t("chatRows.activity.filters.all")
                                : filter === "subagent"
                                  ? t("chatRows.activity.filters.subagents")
                                  : t("chatRows.activity.filters.commands")}
                        </button>
                    ))}
                </div>
            </div>

            <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3" data-testid="activity-list">
                {filtered.length === 0 && tools.length === 0 && (
                    <div className="py-8 text-center text-xs text-description">{t("chatRows.activity.empty")}</div>
                )}
                {filtered.map((activity) => {
                    const isExpanded = expanded[activity.activityId] === true
                    const isActive = ACTIVE_STATUSES.has(activity.status)
                    const isSubagent = activity.kind === "subagent"
                    const subagentPresentation = isSubagent
                        ? buildSubagentActivityPresentation(activity.events, activity.currentAttempt)
                        : undefined
                    const subagentDetail = isSubagent ? parseSubagentActivityDetail(activity.detail) : undefined
                    return (
                        <div
                            className={cn(toolRow, "@container")}
                            data-activity-id={activity.activityId}
                            data-activity-status={activity.status}
                            data-testid="activity-item"
                            key={activity.activityId}
                            ref={(element) => {
                                if (element) itemRefs.current.set(activity.activityId, element)
                                else itemRefs.current.delete(activity.activityId)
                            }}>
                            <StatusRail status={activity.status} testId="activity-status-accent" />
                            <div
                                className={cn(
                                    toolHeader,
                                    "items-start",
                                    !isSubagent &&
                                        "grid grid-cols-[minmax(0,1fr)_7rem_7.5rem] @max-[32rem]:grid-cols-[1fr_auto] @max-[32rem]:gap-y-0 @max-[32rem]:[&>button]:col-span-2",
                                    isExpanded && "bg-foreground/5",
                                )}
                                data-testid="activity-header">
                                <ActivityToggle
                                    activity={activity}
                                    expanded={isExpanded}
                                    onToggle={() => setExpanded((value) => ({ ...value, [activity.activityId]: !isExpanded }))}
                                />
                                {!isSubagent && <CommandTiming activity={activity} />}
                                <div className="ml-auto flex h-6 shrink-0 items-center gap-1">
                                    <ActivityActions
                                        activityId={activity.activityId}
                                        cancel={activity.cancellable && isActive && activity.status !== "awaiting_approval"}
                                        cancelling={activity.status === "cancelling"}
                                        compact={!isExpanded}
                                        finish={isSubagent && activity.finishable && activity.status === "running"}
                                        retry={
                                            isSubagent && activity.retryable && ["failed", "cancelled"].includes(activity.status)
                                        }
                                        taskId={taskId}
                                        taskInstanceId={taskInstanceId ?? ""}
                                    />
                                    <ToolCopy
                                        ariaLabel={t(isSubagent ? "chatRows.subagent.copy" : "chatRows.common.copyCommand")}
                                        textToCopy={
                                            isSubagent
                                                ? [
                                                      subagentDetail?.task || activity.title,
                                                      subagentDetail?.context,
                                                      activity.result,
                                                      activity.error,
                                                  ]
                                                      .filter(Boolean)
                                                      .join("\n\n")
                                                : (activity.detail ?? activity.title)
                                        }
                                    />
                                </div>
                            </div>
                            {isSubagent && (
                                <div className="px-2 text-xs text-description">
                                    <SubagentMetrics
                                        cacheHitRate={activity.metrics?.cacheHitRate}
                                        cacheReadTokens={activity.metrics?.cacheReadTokens}
                                        cacheWriteTokens={activity.metrics?.cacheWriteTokens}
                                        contextTokens={activity.metrics?.contextTokens}
                                        contextWindow={activity.metrics?.contextWindow}
                                        currency={activity.metrics?.currency}
                                        finishedAt={activity.finishedAt}
                                        inputTokens={activity.metrics?.inputTokens}
                                        outputTokens={activity.metrics?.outputTokens}
                                        startedAt={activity.createdAt}
                                        toolCalls={subagentPresentation?.toolCount ?? 0}
                                        totalCost={activity.metrics?.totalCost}
                                    />
                                    <SubagentRuntimeConfig runtime={activity.runtime} timeoutSeconds={activity.timeoutSeconds} />
                                </div>
                            )}
                            {isExpanded && (
                                <div className={toolDetail} data-testid="activity-body">
                                    {activity.kind === "command" ? (
                                        <>
                                            {(activity.detail || activity.title) && (
                                                <div
                                                    className="max-h-[72px] overflow-y-auto bg-foreground/10 px-2 py-1"
                                                    data-testid="activity-command-line">
                                                    <code className="whitespace-pre-wrap break-words font-mono text-sm text-code-foreground">
                                                        {activity.detail || activity.title}
                                                    </code>
                                                </div>
                                            )}
                                            <CommandActivityOutput activity={activity} />
                                            {activity.result && (
                                                <div className="max-h-[120px] overflow-y-auto border-t border-editor-widget-border/25 px-3 py-2.5 whitespace-pre-wrap break-words">
                                                    {activity.result}
                                                </div>
                                            )}
                                            {activity.error && (
                                                <div className="max-h-[120px] overflow-y-auto border-t border-editor-widget-border/25 px-3 py-2.5 whitespace-pre-wrap break-words text-error">
                                                    {activity.error}
                                                </div>
                                            )}
                                        </>
                                    ) : (
                                        <div className="space-y-2 px-3 py-2" data-testid="subagent-activity-body">
                                            {(subagentDetail?.task || subagentDetail?.context) && (
                                                <div className="space-y-2" data-testid="subagent-activity-detail">
                                                    {subagentDetail.task && (
                                                        <div data-testid="subagent-activity-task">
                                                            <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-description">
                                                                {t("chatRows.common.task")}
                                                            </div>
                                                            <div className="whitespace-pre-wrap break-words text-foreground">
                                                                {subagentDetail.task}
                                                            </div>
                                                        </div>
                                                    )}
                                                    {subagentDetail.context && (
                                                        <div data-testid="subagent-activity-context">
                                                            <div className="mb-0.5 text-[10px] font-semibold uppercase tracking-wide text-description">
                                                                {t("chatRows.common.context")}
                                                            </div>
                                                            <div className="whitespace-pre-wrap break-words text-foreground/80">
                                                                {subagentDetail.context}
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            )}
                                            {activity.retryUnavailableReason && (
                                                <div
                                                    className="whitespace-pre-wrap break-words text-warning"
                                                    data-testid="subagent-retry-unavailable-reason">
                                                    {activity.retryUnavailableReason}
                                                </div>
                                            )}
                                            <SubagentRetryTimeline attempts={subagentPresentation?.retryAttempts} />
                                            <SubagentToolTimeline steps={subagentPresentation?.toolSteps} />
                                            {activity.result && (
                                                <div className="max-h-[240px] overflow-y-auto whitespace-pre-wrap break-words border-t border-editor-widget-border/25 pt-2">
                                                    {activity.result}
                                                </div>
                                            )}
                                            {activity.error && (
                                                <div className="max-h-[120px] overflow-y-auto whitespace-pre-wrap break-words border-t border-editor-widget-border/25 pt-2 text-error">
                                                    {activity.error}
                                                </div>
                                            )}
                                        </div>
                                    )}
                                </div>
                            )}
                        </div>
                    )
                })}
                {tools.length > 0 && (
                    <ConversationTools chatState={chatState} key={taskInstanceId} messages={messages} tools={tools} />
                )}
            </div>
        </div>
    )
}
