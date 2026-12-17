import {
    SubagentExecutionStatus,
    SubagentStatusItem,
    UiAskUseSubagents,
    UiMessage,
    UiSaySubagentStatus,
} from "@shared/ExtensionMessage"
import type { TaskActivityEvent, TaskActivityRuntimeConfig } from "@shared/proto/dline/task"
import { BotIcon, ChevronRightIcon, NetworkIcon } from "lucide-react"
import { useEffect, useMemo, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import MarkdownBlock from "../common/MarkdownBlock"
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover"
import { ActivityActions } from "./activity/ActivityActions"
import { SubagentMetrics } from "./activity/SubagentMetrics"
import { SubagentRetryTimeline } from "./activity/SubagentRetryTimeline"
import { SubagentRuntimeConfig } from "./activity/SubagentRuntimeConfig"
import { SubagentToolTimeline } from "./activity/SubagentToolTimeline"
import { SubagentWorkSection } from "./activity/SubagentWorkSection"
import { buildSubagentActivityPresentation, normalizeSubagentDisplayText } from "./activity/subagent-activity-model"
import { useActivityControlGuard } from "./activity/useActivityControlGuard"
import { cancelTaskActivities, useTaskActivities } from "./activity/useTaskActivities"
import { TOOL_RESPONSE_SCROLL_CLASS } from "./constants"
import {
    ExecutionMode,
    StatusRail,
    statusTone,
    ToolAction,
    ToolCopy,
    ToolStatusIcon,
    toolHeader,
    toolRow,
    toolToggle,
} from "./ToolPresentation"

interface SubagentStatusRowProps {
    message: UiMessage
    isLast: boolean
    lastModifiedMessage?: UiMessage
}

type DisplayStatus = SubagentExecutionStatus
type SubagentRowStatus = SubagentExecutionStatus
type SubagentWorkSectionKey = "task" | "tools" | "output"

/**
 * Each Work card opens folded to its header, so a batch reads one line per subagent;
 * the reader opens the card whose Task, Tools, and Output they want.
 */
const WORK_CARD_COLLAPSED_BY_DEFAULT = true

interface SubagentRowData {
    status: SubagentRowStatus
    items: SubagentDisplayItem[]
}

interface SubagentPromptTextProps {
    prompt: string
    isExpanded: boolean
    onShowMore: () => void
}

interface SubagentDisplayItem extends SubagentStatusItem {
    activityEvents?: TaskActivityEvent[]
    currentAttempt?: number
    runtime?: TaskActivityRuntimeConfig
    finishable?: boolean
    retryable?: boolean
    retryUnavailableReason?: string
}

const groupStatuses = ["completed", "failed", "running", "pending", "timeout", "cancelled", "interrupted"] as const

function BatchCounts({ items }: { items: SubagentDisplayItem[] }) {
    const { t } = useUiTranslation()
    const counts = new Map<string, number>()
    for (const item of items) counts.set(item.status, (counts.get(item.status) ?? 0) + 1)
    return (
        <span className="flex flex-wrap gap-x-2 text-[0.9rem] font-medium tabular-nums" data-testid="subagent-counts">
            {groupStatuses.map((status) => {
                const count = counts.get(status)
                return count ? (
                    <span className={cn("whitespace-nowrap", statusTone(status))} key={status}>
                        {t("chatRows.subagent.count", { count, status })}
                    </span>
                ) : null
            })}
        </span>
    )
}

function SubagentContext({ context }: { context: string }) {
    const { t } = useUiTranslation()
    const displayContext = normalizeSubagentDisplayText(context)
    return (
        <Popover>
            <PopoverTrigger asChild>
                <button
                    aria-label={t("chatRows.subagent.showFullContext")}
                    className="flex w-full min-w-0 max-w-full cursor-pointer items-center gap-1 overflow-hidden rounded-sm border-0 bg-foreground/5 px-2 py-1 text-left text-xs text-foreground hover:bg-toolbar-hover"
                    data-testid="subagent-context"
                    type="button">
                    <span className="shrink-0 font-semibold">{t("chatRows.common.context")}</span>
                    <span className="min-w-0 flex-1 truncate whitespace-nowrap" data-testid="subagent-context-content">
                        {displayContext}
                    </span>
                </button>
            </PopoverTrigger>
            <PopoverContent
                align="start"
                className="max-h-[60vh] w-(--radix-popover-trigger-width) overflow-y-auto p-3"
                data-testid="subagent-context-popover"
                sideOffset={6}>
                <div
                    className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-left text-xs text-foreground"
                    data-testid="subagent-context-popover-content">
                    {displayContext}
                </div>
            </PopoverContent>
        </Popover>
    )
}

function parseSubagentRowData(message: UiMessage): SubagentRowData | null {
    if (!message.text) {
        return null
    }

    try {
        if (message.ask === "use_subagents" || message.say === "use_subagents") {
            const parsed = JSON.parse(message.text) as UiAskUseSubagents
            if (!Array.isArray(parsed.prompts)) {
                return null
            }
            const prompts = parsed.prompts.map((prompt) => prompt?.trim()).filter((prompt): prompt is string => !!prompt)
            const structuredItems = parsed.items?.filter((item) => item.task.trim() && item.context.trim())
            // Error payload with message: show failed row with error text
            if (parsed.error && parsed.message) {
                return {
                    status: "failed",
                    items: [
                        {
                            index: 1,
                            prompt: parsed.message,
                            status: "failed",
                            error: parsed.message,
                            toolCalls: 0,
                            inputTokens: 0,
                            outputTokens: 0,
                            totalCost: 0,
                            currency: "",
                            contextTokens: 0,
                            contextWindow: 0,
                            contextUsagePercentage: 0,
                        },
                    ],
                }
            }
            if (prompts.length === 0) {
                return null
            }

            // When the final payload carries an error, mark all items as failed
            // so the frontend does not show a stale pending state.
            const rowStatus = parsed.error ? "failed" : "pending"
            const errorText = parsed.message || parsed.error
            // Items the backend refused during planning are shown alongside the
            // runnable ones. Dropping them would present a batch that is
            // quietly narrower than the one being approved.
            const rejectedRows: SubagentDisplayItem[] = (parsed.rejected ?? []).map((rejected) => ({
                index: rejected.index,
                prompt: rejected.error,
                status: "failed",
                error: rejected.error,
                toolCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalCost: 0,
                currency: "",
                contextTokens: 0,
                contextWindow: 0,
                contextUsagePercentage: 0,
            }))
            const runnableRows: SubagentDisplayItem[] = prompts.map((prompt, index) => ({
                // Planning compacts the runnable array, so the array offset is not
                // the requested position. The backend supplies the original index;
                // the offset is only the fallback for a payload written before that
                // field existed.
                index: structuredItems?.[index]?.index ?? index + 1,
                prompt,
                subagentName: parsed.subagentName ?? structuredItems?.[index]?.subagentName,
                task: parsed.task ?? structuredItems?.[index]?.task,
                context: parsed.context ?? parsed.content ?? structuredItems?.[index]?.context,
                // The planner has already applied batch inheritance, so the item
                // value is the deadline this run gets. The batch value is only
                // the fallback for a payload written before items carried one.
                timeoutSeconds: structuredItems?.[index]?.timeoutSeconds ?? parsed.timeoutSeconds,
                status: rowStatus,
                error: errorText,
                // Carry the run identity when the payload has one so the activity
                // merge below can supply live figures. These zeros are only the
                // pre-start placeholder for a row whose run has not been created
                // yet; once an activity exists it owns every value here.
                jobId: parsed.jobId ?? structuredItems?.[index]?.jobId,
                toolCalls: 0,
                inputTokens: 0,
                outputTokens: 0,
                totalCost: 0,
                currency: "",
                contextTokens: 0,
                contextWindow: 0,
                contextUsagePercentage: 0,
            }))
            return {
                status: rowStatus,
                items: [...runnableRows, ...rejectedRows].sort((left, right) => left.index - right.index),
            }
        }

        const parsed = JSON.parse(message.text) as UiSaySubagentStatus
        if (!Array.isArray(parsed.items)) {
            return null
        }

        return {
            status: parsed.status,
            // A status payload from before items carried their own deadline
            // still has the batch value; applying it here keeps the older row
            // readable without re-deriving one from the current settings.
            items: parsed.items.map((item) => ({
                ...item,
                timeoutSeconds: item.timeoutSeconds ?? parsed.timeoutSeconds,
            })),
        }
    } catch {
        return null
    }
}

/**
 * One line naming what a folded card is doing. Cards of one batch often share a
 * subagent name, and a refused item's prompt is its refusal, so the header alone
 * cannot tell the cards apart.
 */
function workCardSummary(entry: SubagentDisplayItem): string {
    return normalizeSubagentDisplayText(entry.task || entry.prompt)
}

function SubagentPromptText({ prompt, isExpanded, onShowMore }: SubagentPromptTextProps) {
    const { t } = useUiTranslation()
    const promptRef = useRef<HTMLDivElement | null>(null)
    const [showMoreVisible, setShowMoreVisible] = useState(false)

    useEffect(() => {
        if (isExpanded) {
            setShowMoreVisible(false)
            return
        }

        const element = promptRef.current
        if (!element) {
            setShowMoreVisible(false)
            return
        }

        const checkOverflow = () => {
            setShowMoreVisible(element.scrollHeight - element.clientHeight > 1)
        }

        checkOverflow()

        if (typeof ResizeObserver === "undefined") {
            return
        }

        const observer = new ResizeObserver(() => checkOverflow())
        observer.observe(element)

        return () => observer.disconnect()
    }, [isExpanded])

    const displayPrompt = normalizeSubagentDisplayText(prompt)
    return (
        <div className="relative">
            <div
                className={`text-xs font-medium text-foreground whitespace-pre-wrap break-words ${!isExpanded ? "overflow-hidden [display:-webkit-box] [-webkit-box-orient:vertical] [-webkit-line-clamp:2]" : ""}`}
                ref={promptRef}
                title={displayPrompt}>
                "{displayPrompt}"
            </div>
            {!isExpanded && showMoreVisible && (
                <button
                    aria-label={t("chatRows.subagent.showFullPrompt")}
                    className="absolute right-0 bottom-0 z-10 text-[11px] text-link border-0 px-1 py-[1px] cursor-pointer leading-none rounded-[2px]"
                    onClick={onShowMore}
                    style={{ backgroundColor: "var(--vscode-editor-background)" }}
                    type="button">
                    <span
                        aria-hidden="true"
                        className="pointer-events-none absolute inset-y-0 -left-[6px] w-[6px]"
                        style={{ background: "linear-gradient(to left, var(--vscode-editor-background), transparent)" }}
                    />
                    {t("chatRows.subagent.showMore")}
                </button>
            )}
        </div>
    )
}

export default function SubagentStatusRow({ message }: SubagentStatusRowProps) {
    const { t } = useUiTranslation()
    const [expandedPrompts, setExpandedPrompts] = useState<Record<number, boolean>>({})
    // Holds only the reader's own choices; an absent key means the default fold.
    const [collapsedItems, setCollapsedItems] = useState<Record<string, boolean>>({})
    const [expandedSections, setExpandedSections] = useState<Record<string, Partial<Record<SubagentWorkSectionKey, boolean>>>>({})
    const [collapsed, setCollapsed] = useState(false)
    const { isPending, runControl } = useActivityControlGuard()
    const { taskViewState } = useExtensionState()
    const taskId = taskViewState?.taskId
    const taskInstanceId = taskViewState?.taskInstanceId ?? ""
    const { activities, getById } = useTaskActivities(taskId, taskInstanceId)
    const parsedData = useMemo(() => parseSubagentRowData(message), [message])
    const data = useMemo(() => {
        if (!parsedData) return null
        const items = parsedData.items.map((entry) => {
            const activity = entry.jobId ? getById(entry.jobId) : undefined
            if (!activity) return entry
            return {
                ...entry,
                status: activity.status === "cancelling" ? "running" : (activity.status as SubagentExecutionStatus),
                latestToolCall: activity.latestEvent || entry.latestToolCall,
                result: activity.result || entry.result,
                error: activity.error || entry.error,
                startedAt: activity.createdAt,
                finishedAt: activity.finishedAt,
                // The activity records what the run was actually given; the
                // payload copy is the pre-start placeholder of the same value.
                timeoutSeconds: activity.timeoutSeconds ?? entry.timeoutSeconds,
                background: activity.executionMode === "background",
                backgroundHandoffAvailable: entry.backgroundHandoffAvailable === true && activity.executionMode === "foreground",
                toolCalls: activity.metrics?.toolCalls ?? entry.toolCalls,
                inputTokens: activity.metrics?.inputTokens ?? entry.inputTokens,
                outputTokens: activity.metrics?.outputTokens ?? entry.outputTokens,
                cacheWriteTokens: activity.metrics?.cacheWriteTokens ?? entry.cacheWriteTokens,
                cacheReadTokens: activity.metrics?.cacheReadTokens ?? entry.cacheReadTokens,
                totalCost: activity.metrics?.totalCost ?? entry.totalCost,
                currency: activity.metrics?.currency ?? entry.currency,
                cacheHitRate: activity.metrics?.cacheHitRate ?? entry.cacheHitRate,
                contextTokens: activity.metrics?.contextTokens ?? entry.contextTokens,
                contextWindow: activity.metrics?.contextWindow ?? entry.contextWindow,
                activityEvents: activity.events,
                currentAttempt: activity.currentAttempt,
                runtime: activity.runtime,
                finishable: activity.finishable,
                retryable: activity.retryable,
                retryUnavailableReason: activity.retryUnavailableReason,
            }
        })
        const statuses = items.map((entry) => entry.status)
        const status = statuses.some((status) => status === "running")
            ? "running"
            : statuses.some((status) => status === "failed")
              ? "failed"
              : statuses.some((status) => status === "timeout")
                ? "timeout"
                : statuses.some((status) => status === "cancelled")
                  ? "cancelled"
                  : statuses.every((status) => status === "completed")
                    ? "completed"
                    : parsedData.status
        return { ...parsedData, status, items }
    }, [getById, parsedData])

    if (!data) {
        return <div className="text-foreground opacity-80">{t("chatRows.subagent.unavailable")}</div>
    }

    const liveCancellableIds = new Set(
        activities
            .filter((activity) => activity.kind === "subagent" && activity.status === "running" && activity.cancellable)
            .map((activity) => activity.activityId),
    )
    const cancellableIds = data.items
        .filter((entry) => entry.jobId && liveCancellableIds.has(entry.jobId))
        .map((entry) => entry.jobId as string)
    const showCancelButton = Boolean(taskId && cancellableIds.length > 1)

    const interaction = taskViewState?.activeInteraction
    const awaitingManualApproval =
        message.type === "ask" &&
        message.ask === "use_subagents" &&
        data.status !== "running" &&
        data.items.some((entry) => entry.status === "pending") &&
        interaction?.kind === "tool_approval" &&
        interaction.status !== "resolving" &&
        interaction.taskId === taskId &&
        interaction.taskAsk === "use_subagents" &&
        interaction.askMessageTs === message.ts &&
        (!message.interactionId || message.interactionId === interaction.interactionId)
    const defaultName = t("chatRows.subagent.defaultName")
    const finishedBatch =
        data.items.length > 1 &&
        data.items.some((item) => item.status === "completed") &&
        data.items.every((item) => item.status !== "running" && item.status !== "pending")
    const title = t("chatRows.subagent.title", {
        phase: awaitingManualApproval ? "approval" : finishedBatch ? "finished" : data.status,
        count: data.items.length,
        name: data.items.length === 1 ? data.items[0].subagentName?.trim() || defaultName : undefined,
    })
    const isPromptConstructionRow = message.ask === "use_subagents" || message.say === "use_subagents"
    const statusSummary =
        data.status === "timeout"
            ? t("chatRows.subagent.status.timedOut")
            : data.status === "cancelled"
              ? t("chatRows.subagent.status.cancelled")
              : data.status === "running" && data.items.some((entry) => entry.background && entry.status === "running")
                ? t("chatRows.subagent.status.runningBackground")
                : undefined
    const toggleSection = (itemKey: string, section: SubagentWorkSectionKey) => {
        setExpandedSections((previous) => {
            const defaultExpanded = section !== "output"
            const currentExpanded = previous[itemKey]?.[section] ?? defaultExpanded
            return {
                ...previous,
                [itemKey]: {
                    ...previous[itemKey],
                    [section]: !currentExpanded,
                },
            }
        })
    }
    const expandPrompt = (index: number) => {
        setExpandedPrompts((prev) => ({
            ...prev,
            [index]: true,
        }))
    }
    const toggleCollapsedItem = (itemKey: string) => {
        setCollapsedItems((prev) => ({
            ...prev,
            [itemKey]: !(prev[itemKey] ?? WORK_CARD_COLLAPSED_BY_DEFAULT),
        }))
    }
    return (
        <div className="min-w-0">
            <div className={toolHeader}>
                <button
                    aria-expanded={!collapsed}
                    aria-label={collapsed ? t("chatRows.subagent.expandStatus") : t("chatRows.subagent.collapseStatus")}
                    className={cn(toolToggle, "flex-wrap gap-y-0 wrap-anywhere")}
                    onClick={() => setCollapsed((value) => !value)}
                    type="button">
                    <NetworkIcon className={cn("size-4 shrink-0", statusTone(data.status))} />
                    <span className="font-medium leading-6" data-testid="subagent-heading">
                        {title}
                    </span>
                    {data.items.length > 1 && <BatchCounts items={data.items} />}
                    {statusSummary && (
                        <span className={cn("text-[0.825rem] font-normal", statusTone(data.status))}>{statusSummary}</span>
                    )}
                    <ChevronRightIcon className={cn("size-3.5 shrink-0", !collapsed && "rotate-90")} />
                </button>
                {showCancelButton && taskId && (
                    <ToolAction
                        action="cancel"
                        compact={collapsed}
                        disabled={isPending("batch")}
                        onClick={() =>
                            void runControl("batch", () => cancelTaskActivities(taskId, cancellableIds, taskInstanceId))
                        }>
                        {t("chatRows.subagent.cancelAll")}
                    </ToolAction>
                )}
            </div>
            {!collapsed && (
                <div className={`space-y-2 pr-0.5 ${TOOL_RESPONSE_SCROLL_CLASS}`} data-testid="subagent-list-scroll">
                    {data.items.map((entry, index) => {
                        const displayStatus: DisplayStatus = entry.status
                        const itemKey = entry.jobId ?? String(entry.index)
                        const isItemCollapsed = collapsedItems[itemKey] ?? WORK_CARD_COLLAPSED_BY_DEFAULT
                        const summary = isItemCollapsed ? workCardSummary(entry) : ""
                        const activityPresentation = buildSubagentActivityPresentation(entry.activityEvents, entry.currentAttempt)
                        const { retryAttempts, toolSteps, toolCount } = activityPresentation
                        const hasOutput = Boolean(
                            retryAttempts.length > 0 ||
                                (entry.result && entry.status === "completed") ||
                                (entry.error &&
                                    (entry.status === "failed" || entry.status === "timeout" || entry.status === "cancelled")),
                        )
                        const taskExpanded = expandedSections[itemKey]?.task ?? true
                        const toolsExpanded = expandedSections[itemKey]?.tools ?? true
                        const outputExpanded = expandedSections[itemKey]?.output ?? false
                        const hasStructuredPrompt = Boolean(entry.task || entry.context)
                        const displaySubagentName = entry.subagentName?.trim() || defaultName
                        const isStreamingPromptUnderConstruction =
                            isPromptConstructionRow && message.partial === true && index === data.items.length - 1
                        const showToolsSection = !isStreamingPromptUnderConstruction && toolSteps.length > 0
                        const showOutputSection = !isStreamingPromptUnderConstruction && hasOutput
                        return (
                            <div
                                className={cn(
                                    toolRow,
                                    "flex max-h-[max(30vh,240px)] flex-col",
                                    !isItemCollapsed && "bg-foreground/5",
                                )}
                                data-testid="subagent-item"
                                key={itemKey}>
                                {!isItemCollapsed && <StatusRail status={displayStatus} testId="subagent-accent" />}
                                <div
                                    className={cn(toolHeader, "shrink-0 flex-wrap items-start gap-y-0")}
                                    data-testid="subagent-item-header">
                                    <button
                                        aria-expanded={!isItemCollapsed}
                                        aria-label={
                                            isItemCollapsed
                                                ? t("chatRows.subagent.expandItem", { name: displaySubagentName })
                                                : t("chatRows.subagent.collapseItem", { name: displaySubagentName })
                                        }
                                        className={cn(toolToggle, "flex-wrap gap-y-0 leading-5 wrap-anywhere")}
                                        onClick={() => toggleCollapsedItem(itemKey)}
                                        type="button">
                                        <BotIcon className={cn("size-4 shrink-0", statusTone(displayStatus))} />
                                        <span className={cn("inline-flex items-center gap-1", statusTone(displayStatus))}>
                                            <ToolStatusIcon status={displayStatus} />
                                            {t(`chatRows.common.status.${displayStatus}`)}
                                        </span>
                                        <ExecutionMode
                                            background={entry.background === true}
                                            compact={isItemCollapsed}
                                            source="subagent"
                                        />
                                        <span
                                            className="min-w-0 truncate font-medium"
                                            data-testid="subagent-name"
                                            title={displaySubagentName}>
                                            {displaySubagentName}
                                        </span>
                                        <ChevronRightIcon className={cn("size-3.5", !isItemCollapsed && "rotate-90")} />
                                        {summary && (
                                            <span
                                                className="min-w-0 flex-[1_1_8rem] truncate text-sm text-description"
                                                data-testid="subagent-item-summary"
                                                title={summary}>
                                                {summary}
                                            </span>
                                        )}
                                    </button>
                                    <div className="ml-auto flex h-6 shrink-0 items-center gap-1">
                                        {taskId && entry.jobId && (
                                            <ActivityActions
                                                activityId={entry.jobId}
                                                cancel={liveCancellableIds.has(entry.jobId)}
                                                compact={isItemCollapsed}
                                                finish={entry.finishable}
                                                retry={entry.retryable}
                                                taskId={taskId}
                                                taskInstanceId={taskInstanceId}
                                            />
                                        )}
                                        <ToolCopy
                                            ariaLabel={t("chatRows.subagent.copy")}
                                            textToCopy={[entry.task || entry.prompt, entry.context, entry.result, entry.error]
                                                .filter(Boolean)
                                                .join("\n\n")}
                                        />
                                    </div>
                                    <SubagentMetrics
                                        cacheHitRate={entry.cacheHitRate}
                                        cacheReadTokens={entry.cacheReadTokens}
                                        cacheWriteTokens={entry.cacheWriteTokens}
                                        className="basis-full pl-8"
                                        contextTokens={entry.contextTokens}
                                        contextWindow={entry.contextWindow}
                                        currency={entry.currency}
                                        finishedAt={entry.finishedAt}
                                        inputTokens={entry.inputTokens}
                                        outputTokens={entry.outputTokens}
                                        startedAt={entry.startedAt}
                                        toolCalls={toolCount}
                                        totalCost={entry.totalCost}
                                    />
                                    <SubagentRuntimeConfig
                                        className="basis-full pl-8"
                                        runtime={entry.runtime}
                                        timeoutSeconds={entry.timeoutSeconds}
                                    />
                                    {entry.retryUnavailableReason && (
                                        <div
                                            className="basis-full pl-8 text-[11px] text-warning whitespace-pre-wrap break-words"
                                            data-testid="subagent-retry-unavailable-reason">
                                            {entry.retryUnavailableReason}
                                        </div>
                                    )}
                                </div>
                                {!isItemCollapsed && (
                                    <div
                                        className="flex min-h-0 flex-[0_1_auto] flex-col overflow-y-auto px-2 pb-1.5"
                                        data-testid="subagent-item-body">
                                        <SubagentWorkSection
                                            ariaLabel={
                                                taskExpanded
                                                    ? t("chatRows.subagent.collapseTask")
                                                    : t("chatRows.subagent.expandTask")
                                            }
                                            expanded={taskExpanded}
                                            onToggle={() => toggleSection(itemKey, "task")}
                                            scrollTestId="subagent-task-scroll"
                                            title={t("chatRows.subagent.section.task")}>
                                            <div className="min-w-0 max-w-full space-y-1.5">
                                                {hasStructuredPrompt ? (
                                                    <>
                                                        {entry.task && (
                                                            <h4 className="m-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs font-semibold text-foreground">
                                                                {normalizeSubagentDisplayText(entry.task)}
                                                            </h4>
                                                        )}
                                                    </>
                                                ) : (
                                                    <SubagentPromptText
                                                        isExpanded={expandedPrompts[entry.index] === true}
                                                        onShowMore={() => expandPrompt(entry.index)}
                                                        prompt={entry.prompt}
                                                    />
                                                )}
                                            </div>
                                        </SubagentWorkSection>
                                        {entry.context && (
                                            <div className="shrink-0 py-1">
                                                <SubagentContext context={entry.context} />
                                            </div>
                                        )}
                                        {showToolsSection && (
                                            <SubagentWorkSection
                                                ariaLabel={
                                                    toolsExpanded
                                                        ? t("chatRows.subagent.collapseTools")
                                                        : t("chatRows.subagent.expandTools")
                                                }
                                                expanded={toolsExpanded}
                                                onToggle={() => toggleSection(itemKey, "tools")}
                                                scrollTestId="subagent-tools-scroll"
                                                title={t("chatRows.subagent.section.tools", { count: toolSteps.length })}>
                                                <SubagentToolTimeline
                                                    compact
                                                    detailsMode="none"
                                                    showHeader={false}
                                                    steps={toolSteps}
                                                />
                                            </SubagentWorkSection>
                                        )}
                                        {showOutputSection && (
                                            <SubagentWorkSection
                                                ariaLabel={
                                                    outputExpanded
                                                        ? t("chatRows.subagent.hideOutput")
                                                        : t("chatRows.subagent.showOutput")
                                                }
                                                contentClassName="space-y-2 text-xs"
                                                expanded={outputExpanded}
                                                onToggle={() => toggleSection(itemKey, "output")}
                                                scrollTestId="subagent-output-scroll"
                                                title={t("chatRows.subagent.section.output")}>
                                                <SubagentRetryTimeline attempts={retryAttempts} />
                                                {entry.result && entry.status === "completed" && (
                                                    <div className="opacity-80 wrap-anywhere" data-testid="subagent-output">
                                                        <MarkdownBlock markdown={entry.result} />
                                                    </div>
                                                )}
                                                {entry.error &&
                                                    (entry.status === "failed" ||
                                                        entry.status === "timeout" ||
                                                        entry.status === "cancelled") && (
                                                        <div className="whitespace-pre-wrap break-words text-error">
                                                            {entry.error}
                                                        </div>
                                                    )}
                                            </SubagentWorkSection>
                                        )}
                                    </div>
                                )}
                            </div>
                        )
                    })}
                </div>
            )}
        </div>
    )
}
