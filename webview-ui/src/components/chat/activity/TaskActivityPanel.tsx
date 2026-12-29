import { readCommandRow } from "@shared/commandRow"
import type { UiMessage } from "@shared/ExtensionMessage"
import type { TaskActivity } from "@shared/proto/dline/task"
import { BotIcon, ChevronRightIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { viewScroll } from "@/components/common/viewScroll"
import { type UiMessageKey } from "@/i18n/messages"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { CommandExecutionFeedback } from "../CommandExecutionFeedback"
import { CommandDirectory, CommandOutputContent } from "../CommandOutputRow"
import { CommandTerminalButton, CommandTerminalUnavailable, useCommandTerminal } from "../CommandTerminalAction"
import { CommandToggle } from "../CommandToggle"
import type { ChatState } from "../chat-view/types/chatTypes"
import { getCommandEnvironmentLabel } from "../command-output"
import { commandOutcome } from "../command-status"
import { ToolBody } from "../ToolBody"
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
import { useOutputPages } from "../useOutputPages"
import { ActivityActions } from "./ActivityActions"
import { ConversationTools, conversationTools } from "./ConversationTools"
import { CommandTiming, foldedCommandHeader, RunTiming, timedHeader } from "./RunTiming"
import { SubagentMetrics } from "./SubagentMetrics"
import { SubagentRetryTimeline } from "./SubagentRetryTimeline"
import { SubagentRuntimeConfig } from "./SubagentRuntimeConfig"
import { SubagentTask } from "./SubagentTask"
import { SubagentToolTimeline } from "./SubagentToolTimeline"
import { buildSubagentActivityPresentation, parseSubagentActivityDetail } from "./subagent-activity-model"
import { useTaskActivities } from "./useTaskActivities"

const statusFilters = ["active", "completed", "all"] as const
export type StatusFilter = (typeof statusFilters)[number]
const kindFilters = ["all", "subagent", "command", "mcp", "skill", "workflow"] as const
export type KindFilter = (typeof kindFilters)[number]

const kindLabels = {
    all: "chatRows.activity.filters.all",
    subagent: "chatRows.activity.filters.subagents",
    command: "chatRows.activity.filters.commands",
    mcp: "chatRows.activity.filters.mcp",
    skill: "chatRows.activity.filters.skills",
    workflow: "chatRows.activity.filters.workflows",
} as const satisfies Record<KindFilter, UiMessageKey>

export interface TaskActivityFilters {
    status: StatusFilter
    kind: KindFilter
}

export const DEFAULT_TASK_ACTIVITY_FILTERS: TaskActivityFilters = {
    status: "active",
    kind: "all",
}

const ACTIVE_STATUSES = new Set(["awaiting_approval", "running", "cancelling"])

function matchesActivity(activity: TaskActivity, { kind, status }: TaskActivityFilters) {
    if (kind !== "all" && activity.kind !== kind) return false
    if (status === "active") return ACTIVE_STATUSES.has(activity.status)
    return status === "all" || ["completed", "failed", "timeout"].includes(activity.status)
}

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
    success: "chatRows.common.status.success",
    not_started: "chatRows.common.status.not_started",
    unverified: "chatRows.common.status.unverified",
} as const satisfies Record<string, UiMessageKey>

type ActivityStatusKey = (typeof STATUS_LABEL_KEYS)[keyof typeof STATUS_LABEL_KEYS]

function statusLabelKey(status: string): ActivityStatusKey | undefined {
    return status in STATUS_LABEL_KEYS ? STATUS_LABEL_KEYS[status as keyof typeof STATUS_LABEL_KEYS] : undefined
}

/** Resolve a status label without treating the English spelling as identity. */
function useActivityStatusLabel(): (status: string) => string {
    const { t } = useUiTranslation()
    return (status: string) => {
        const key = statusLabelKey(status)
        return key ? t(key) : status.replaceAll("_", " ")
    }
}

interface ActivityToggleProps {
    activity: TaskActivity
    expanded: boolean
    environment?: string
    onToggle: () => void
}

function ActivityToggle({ activity, expanded, environment, onToggle }: ActivityToggleProps) {
    const statusLabel = useActivityStatusLabel()
    const status = activity.kind === "command" ? commandOutcome(activity.status, activity.exitCode) : activity.status
    const label = statusLabel(status)
    const labels = Object.keys(STATUS_LABEL_KEYS).map(statusLabel)
    const background = activity.executionMode === "background"
    if (activity.kind === "command") {
        return (
            <CommandToggle
                activity
                background={background}
                command={activity.detail || activity.title}
                environment={environment}
                exitCode={activity.exitCode}
                expanded={expanded}
                label={label}
                labels={labels}
                onToggle={onToggle}
                outputIncomplete={activity.outputIncomplete}
                status={status}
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

/** Keep terminal reveal state beside the header so folding details never loses its feedback. */
function ActivityHeader({
    activity,
    expanded,
    environment,
    onToggle,
    compact,
    taskId,
    taskInstanceId,
    copyText,
}: ActivityToggleProps & { compact: boolean; taskId: string; taskInstanceId?: string; copyText: string }) {
    const { t } = useUiTranslation()
    const terminal = useCommandTerminal(activity)
    const isSubagent = activity.kind === "subagent"
    const isActive = ACTIVE_STATUSES.has(activity.status)
    return (
        <>
            <div
                className={cn(
                    toolHeader,
                    "shrink-0 items-start",
                    compact ? foldedCommandHeader : timedHeader,
                    expanded && "bg-foreground/5",
                )}
                data-testid="activity-header">
                <ActivityToggle activity={activity} environment={environment} expanded={expanded} onToggle={onToggle} />
                {isSubagent ? (
                    <RunTiming
                        active={isActive}
                        finishedAt={activity.finishedAt}
                        kind="subagent"
                        startedAt={activity.createdAt}
                        timeoutSeconds={activity.timeoutSeconds}
                    />
                ) : (
                    <CommandTiming activity={activity} />
                )}
                <div className="ml-auto flex h-6 shrink-0 items-center gap-1">
                    <ActivityActions
                        activityId={activity.activityId}
                        cancel={activity.cancellable && isActive && activity.status !== "awaiting_approval"}
                        cancelling={activity.status === "cancelling"}
                        compact={!expanded}
                        finish={isSubagent && activity.finishable && activity.status === "running"}
                        retry={isSubagent && activity.retryable && ["failed", "cancelled"].includes(activity.status)}
                        taskId={taskId}
                        taskInstanceId={taskInstanceId ?? ""}
                    />
                    <CommandTerminalButton compact={!expanded} control={terminal} />
                    <ToolCopy
                        ariaLabel={t(isSubagent ? "chatRows.subagent.copy" : "chatRows.common.copyCommand")}
                        textToCopy={copyText}
                    />
                </div>
            </div>
            <CommandTerminalUnavailable visible={terminal.unavailable} />
            {activity.kind === "command" && <CommandExecutionFeedback status={activity.status} />}
        </>
    )
}

function CommandActivityOutput({ activity, message }: { activity: TaskActivity; message?: UiMessage }) {
    const [isOutputFullyExpanded, setIsOutputFullyExpanded] = useState(false)
    const row = message && readCommandRow(message)
    const command = activity.detail || activity.title
    const pages = useOutputPages(command, { anchor: "start" })
    return (
        <>
            {command && (
                <div
                    className="tool-request terminal-lines card-scroll-inset bg-foreground/10 px-2 [--request-preview:72px]"
                    data-testid="activity-command-line"
                    ref={pages.ref}
                    tabIndex={pages.overflow ? 0 : undefined}>
                    <code className="block whitespace-pre-wrap break-words font-mono text-sm text-code-foreground">
                        {command}
                    </code>
                </div>
            )}
            <CommandOutputContent
                isCommandActive={ACTIVE_STATUSES.has(activity.status)}
                isContainerExpanded
                isOutputFullyExpanded={isOutputFullyExpanded}
                logPath={activity.logPath ?? message?.logPath}
                onToggle={() => setIsOutputFullyExpanded((value) => !value)}
                output={activity.output ?? row?.output ?? ""}
                presentation="activity"
            />
            {activity.result && (
                <div className="border-t border-editor-widget-border/25 px-3 py-2.5">
                    <div className="command-note max-h-[120px] overflow-y-auto whitespace-pre-wrap break-words">
                        {activity.result}
                    </div>
                </div>
            )}
            {activity.error && (
                <div
                    className={cn(
                        "border-t border-editor-widget-border/25 px-3 py-2.5",
                        ["failed", "timeout"].includes(activity.status) ? "text-error" : "text-description",
                    )}>
                    <div className="command-note max-h-[120px] overflow-y-auto whitespace-pre-wrap break-words">
                        {activity.error}
                    </div>
                </div>
            )}
            <CommandDirectory directory={activity.workingDirectory ?? row?.workingDirectory} />
        </>
    )
}

function ActivityTask({ task, context }: { task?: string; context?: string }) {
    const [expanded, setExpanded] = useState(true)
    return (
        <div data-testid="subagent-activity-detail">
            <SubagentTask context={context} expanded={expanded} onToggle={() => setExpanded(!expanded)} task={task} />
        </div>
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
    const commands = useMemo(() => {
        const rows = new Map<string, UiMessage>()
        for (const message of messages) {
            if (message.activityId && (message.say === "command" || message.ask === "command")) {
                rows.set(message.activityId, message)
            }
        }
        return rows
    }, [messages])
    const tools = useMemo(() => {
        const { kind, status } = selectedFilters
        if (focusActivityId || kind === "subagent" || kind === "command") return []
        return conversationTools(messages, status).filter((tool) => kind === "all" || kind === tool.kind)
    }, [focusActivityId, messages, selectedFilters])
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
                : activities.filter((activity) => matchesActivity(activity, selectedFilters)),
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
            <div className="mx-4 max-h-[45%] shrink-0 space-y-2 overflow-y-auto border-b border-editor-group-border py-2">
                <div className="flex flex-wrap gap-1" data-testid="activity-status-filters">
                    {statusFilters.map((filter) => (
                        <button
                            aria-pressed={selectedFilters.status === filter}
                            className={cn("rounded-xs border px-2 py-1 text-xs cursor-pointer", {
                                "border-link bg-link/10 text-foreground": selectedFilters.status === filter,
                                "border-editor-group-border bg-transparent text-description": selectedFilters.status !== filter,
                            })}
                            data-testid={`activity-status-filter-${filter}`}
                            key={filter}
                            onClick={() => updateFilters({ ...selectedFilters, status: filter })}
                            type="button">
                            {t(`chatRows.activity.filters.${filter}`)}
                        </button>
                    ))}
                </div>
                <div className="flex flex-wrap gap-1" data-testid="activity-kind-filters">
                    {kindFilters.map((filter) => (
                        <button
                            aria-pressed={selectedFilters.kind === filter}
                            className={cn("rounded-xs border px-2 py-1 text-xs cursor-pointer", {
                                "border-link bg-link/10 text-foreground": selectedFilters.kind === filter,
                                "border-editor-group-border bg-transparent text-description": selectedFilters.kind !== filter,
                            })}
                            data-testid={`activity-kind-filter-${filter}`}
                            key={filter}
                            onClick={() => updateFilters({ ...selectedFilters, kind: filter })}
                            type="button">
                            {t(kindLabels[filter])}
                        </button>
                    ))}
                </div>
            </div>

            <div
                {...viewScroll}
                className="min-h-0 flex-1 space-y-2 overflow-y-auto px-4 py-3 [container-type:size]"
                data-testid="activity-list">
                {filtered.length === 0 && tools.length === 0 && (
                    <div className="py-8 text-center text-xs text-description">{t("chatRows.activity.empty")}</div>
                )}
                {filtered.map((entry) => {
                    const commandMessage = commands.get(entry.activityId)
                    const activity =
                        entry.kind === "command"
                            ? {
                                  ...entry,
                                  exitCode: entry.exitCode ?? commandMessage?.exitCode,
                                  outputIncomplete: entry.outputIncomplete ?? commandMessage?.commandOutputIncomplete,
                              }
                            : entry
                    const isExpanded = expanded[activity.activityId] === true
                    const isSubagent = activity.kind === "subagent"
                    const environment = activity.kind === "command" ? getCommandEnvironmentLabel(activity.output) : undefined
                    const compact = activity.kind === "command" && !isExpanded && !environment
                    const subagentPresentation = isSubagent
                        ? buildSubagentActivityPresentation(activity.events, activity.currentAttempt)
                        : undefined
                    const subagentDetail = isSubagent ? parseSubagentActivityDetail(activity.detail) : undefined
                    return (
                        <div
                            className={cn(toolRow, "@container chat-output-stack")}
                            data-activity-id={activity.activityId}
                            data-activity-status={activity.status}
                            data-testid="activity-item"
                            key={activity.activityId}
                            ref={(element) => {
                                if (element) itemRefs.current.set(activity.activityId, element)
                                else itemRefs.current.delete(activity.activityId)
                            }}>
                            <StatusRail
                                status={
                                    activity.kind === "command"
                                        ? commandOutcome(activity.status, activity.exitCode)
                                        : activity.status
                                }
                                testId="activity-status-accent"
                            />
                            <ActivityHeader
                                activity={activity}
                                compact={compact}
                                copyText={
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
                                environment={environment}
                                expanded={isExpanded}
                                onToggle={() => setExpanded((value) => ({ ...value, [activity.activityId]: !isExpanded }))}
                                taskId={taskId}
                                taskInstanceId={taskInstanceId}
                            />
                            {isSubagent && (
                                <div className="flex min-w-0 flex-col px-2 text-xs text-description">
                                    <SubagentMetrics
                                        cacheHitRate={activity.metrics?.cacheHitRate}
                                        cacheReadTokens={activity.metrics?.cacheReadTokens}
                                        cacheWriteTokens={activity.metrics?.cacheWriteTokens}
                                        contextTokens={activity.metrics?.contextTokens}
                                        contextWindow={activity.metrics?.contextWindow}
                                        currency={activity.metrics?.currency}
                                        inputTokens={activity.metrics?.inputTokens}
                                        outputTokens={activity.metrics?.outputTokens}
                                        profileName={activity.runtime?.profileName}
                                        toolCalls={subagentPresentation?.toolCount || activity.metrics?.toolCalls}
                                        totalCost={activity.metrics?.totalCost}
                                    />
                                    {isExpanded && <SubagentRuntimeConfig runtime={activity.runtime} />}
                                </div>
                            )}
                            {isExpanded && (
                                <div
                                    className={cn(
                                        toolDetail,
                                        isSubagent
                                            ? "flex min-h-0 flex-col overflow-y-auto overscroll-x-contain"
                                            : "flex min-h-0 flex-col",
                                    )}
                                    data-testid="activity-body">
                                    {activity.kind === "command" ? (
                                        <ToolBody command>
                                            <CommandActivityOutput activity={activity} message={commandMessage} />
                                        </ToolBody>
                                    ) : (
                                        <div className="space-y-2 px-3 py-2" data-testid="subagent-activity-body">
                                            {(subagentDetail?.task || subagentDetail?.context) && (
                                                <ActivityTask context={subagentDetail.context} task={subagentDetail.task} />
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
                                                <div className="whitespace-pre-wrap wrap-anywhere border-t border-editor-widget-border/25 pt-2">
                                                    {activity.result}
                                                </div>
                                            )}
                                            {activity.error && (
                                                <div className="whitespace-pre-wrap wrap-anywhere border-t border-editor-widget-border/25 pt-2 text-error">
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
