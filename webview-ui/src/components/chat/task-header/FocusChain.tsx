import { cn } from "@heroui/react"
import {
    type ChecklistRun,
    type FocusChainTiming,
    isCompletedFocusChainItem,
    isFocusChainItem,
    readChecklistRun,
    readChecklistTiming,
    recordedItemMs,
} from "@shared/focus-chain-utils"
import { StringRequest } from "@shared/proto/dline/common"
import type { TodoPageItem } from "@shared/proto/dline/task"
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, ListTodoIcon, XIcon } from "lucide-react"
import React, { memo, useCallback, useMemo, useState } from "react"
import { useFooterInset } from "@/components/chat/chat-view/components/layout/ChatLayout"
import { formatElapsedDuration } from "@/components/chat/chat-view/utils/attemptElapsed"
import ChecklistRenderer from "@/components/common/ChecklistRenderer"
import LightMarkdown from "@/components/common/LightMarkdown"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { FileServiceClient } from "@/services/grpc-client"
import { localDateTime } from "@/utils/format"
import { useTodoPage } from "./useTodoPage"

const checklistGroup =
    "group/checklist -mx-2 rounded-lg px-2 py-1 hover:bg-foreground/10 hover:text-foreground [&_svg]:opacity-80 hover:[&_svg]:opacity-100"

// Optimized interface with readonly properties to prevent accidental mutations
interface TodoInfo {
    readonly currentTodo: { text: string; completed: boolean; index: number } | null
    readonly currentIndex: number
    readonly completedCount: number
    readonly totalCount: number
    readonly progressPercentage: number
}

interface FocusChainProps {
    readonly lastProgressMessageText?: string
    readonly currentTaskItemId?: string
    readonly showPlaceholderWhenEmpty?: boolean
}

// Extract # Title from focus chain text (skip "Focus Chain List for Task" file header)
const extractMainTitle = (text: string): string | null => {
    const lines = text.split("\n")
    for (const line of lines) {
        const trimmed = line.trim()
        // Skip ## headings and the file header line
        if (trimmed.startsWith("## ") || !trimmed.startsWith("# ")) continue
        // Skip the auto-generated file header "Focus Chain List for Task"
        if (trimmed.includes("Focus Chain List for Task")) continue
        const title = trimmed.replace(/^#\s+/, "").trim()
        if (title) return title
    }
    return null
}

const COUNT_CLASS = "shrink-0 rounded-full bg-foreground/10 px-2 text-sm text-foreground tabular-nums"

/** Only the running duration ticks. The transcript and checklist are not redrawn every second. */
function TodoElapsed({ run, item, known }: { run: ChecklistRun; item?: number; known?: boolean }) {
    const { t } = useUiTranslation()
    const since = item === undefined || item === run.current ? run.activeSince : undefined
    const [now, setNow] = useState(Date.now)
    React.useEffect(() => {
        if (since === undefined) return
        setNow(Date.now())
        const timer = window.setInterval(() => setNow(Date.now()), 1000)
        return () => window.clearInterval(timer)
    }, [since])
    const base = item === undefined ? run.elapsedMs : run.itemMs[item]
    if (base === undefined || (!known && item !== undefined && since === undefined && base === 0)) return null
    const ms = base + (since === undefined ? 0 : Math.max(0, now - since))
    const duration = formatElapsedDuration(ms)
    const label = t(item === undefined ? "chatInput.focus.runtime" : "chatInput.focus.itemTime", { duration })
    return (
        <time aria-label={label} className="shrink-0 text-[11px] tabular-nums" dateTime={`PT${Math.floor(ms / 1000)}S`}>
            {item === undefined ? label : duration}
        </time>
    )
}

function ItemTime({ item, run, index }: { item: TodoPageItem; run?: ChecklistRun; index: number }) {
    const { t } = useUiTranslation()
    const [open, setOpen] = useState(false)
    const unknown = t("chatInput.focus.unknown")
    const date = (value?: number) => (value === undefined ? unknown : localDateTime(new Date(value)))
    const label = t("chatInput.focus.details", { item: item.text })
    const elapsedMs = recordedItemMs(item)
    // Clock samples can advance without fetching a new page for this revision.
    const live =
        run?.itemIds?.[index] === item.id &&
        (run.itemMs[index] > 0 || elapsedMs === 0 || (run.current === index && run.activeSince !== undefined))
    return (
        <Popover onOpenChange={setOpen} open={open}>
            <PopoverTrigger asChild>
                <button
                    aria-label={label}
                    className="shrink-0 rounded px-1 text-[11px] text-description tabular-nums hover:bg-toolbar-hover hover:text-foreground focus-visible:outline-1"
                    onClick={(event) => event.stopPropagation()}
                    type="button">
                    {live && run ? (
                        <TodoElapsed item={index} known run={run} />
                    ) : elapsedMs === undefined ? (
                        "—"
                    ) : (
                        formatElapsedDuration(elapsedMs)
                    )}
                </button>
            </PopoverTrigger>
            <PopoverContent
                aria-label={label}
                className="flex w-fit max-w-[min(18rem,90vw)] flex-col gap-1 p-2 text-xs tabular-nums wrap-anywhere"
                onClick={(event) => event.stopPropagation()}
                onKeyDownCapture={(event) => {
                    if (event.key !== "Escape") return
                    event.stopPropagation()
                    setOpen(false)
                }}
                side="top">
                <div className="flex items-start justify-between gap-2">
                    <strong className="min-w-0">{item.text}</strong>
                    <button
                        aria-label={t("chatInput.focus.closeDetails")}
                        className="shrink-0 rounded p-0.5 hover:bg-toolbar-hover"
                        onClick={() => setOpen(false)}
                        type="button">
                        <XIcon size={14} />
                    </button>
                </div>
                <span>{t("chatInput.focus.created", { date: date(item.createdAt) })}</span>
                <span>{t("chatInput.focus.started", { date: date(item.startedAt) })}</span>
                <span>{t("chatInput.focus.ended", { date: date(item.endedAt) })}</span>
                <span>{t("chatInput.focus.finished", { date: date(item.completedAt) })}</span>
                <span>{t("chatInput.focus.read", { date: date(item.lastReadAt) })}</span>
            </PopoverContent>
        </Popover>
    )
}

// Optimized header component with minimal re-renders
const ToDoListHeader = memo<{
    todoInfo: TodoInfo
    isExpanded: boolean
    displayText: string
    run?: ChecklistRun
}>(({ todoInfo, isExpanded, displayText, run }) => {
    const { totalCount, completedCount, progressPercentage } = todoInfo
    const isCompleted = completedCount === totalCount

    return (
        <div className={cn("relative flex min-h-7 items-center gap-2 text-sm", isCompleted && "text-success")}>
            <ListTodoIcon className="size-4 shrink-0" />
            <span className={cn(COUNT_CLASS, isCompleted && "bg-success/20 text-success")}>
                {completedCount}/{totalCount}
            </span>
            <div className="header-text min-w-0 flex-1 truncate text-sm">
                <LightMarkdown compact text={displayText} />
            </div>
            {run && <TodoElapsed item={run.current ?? undefined} run={run} />}
            {isExpanded ? (
                <ChevronDownIcon className="shrink-0" size={14} />
            ) : (
                <ChevronRightIcon className="shrink-0" size={14} />
            )}
            {progressPercentage > 0 && !isCompleted && (
                <div aria-hidden="true" className="absolute -bottom-1 inset-x-0 h-0.5 rounded-full bg-foreground/10">
                    <div
                        className="h-full rounded-full bg-success transition-[width] duration-300 motion-reduce:transition-none"
                        style={{ width: `${progressPercentage}%` }}
                    />
                </div>
            )}
        </div>
    )
})

ToDoListHeader.displayName = "ToDoListHeader"

// Cache for parsed todo info to avoid re-parsing identical text
const todoInfoCache = new Map<string, TodoInfo | null>()
const MAX_CACHE_SIZE = 100

// Highly optimized parsing with minimal allocations
const parseCurrentTodoInfo = (text: string): TodoInfo | null => {
    if (!text) {
        return null
    }

    // Check cache first
    const cached = todoInfoCache.get(text)
    if (cached !== undefined) {
        return cached
    }

    let completedCount = 0
    let totalCount = 0
    let firstIncompleteIndex = -1
    let firstIncompleteText: string | null = null

    // Process text line by line without creating intermediate arrays
    let lineStart = 0
    let lineEnd = text.indexOf("\n")

    while (lineStart < text.length) {
        const line = lineEnd === -1 ? text.substring(lineStart).trim() : text.substring(lineStart, lineEnd).trim()

        if (isFocusChainItem(line)) {
            const isCompleted = isCompletedFocusChainItem(line)

            if (isCompleted) {
                completedCount++
            } else if (firstIncompleteIndex === -1) {
                firstIncompleteIndex = totalCount
                // Extract text only for the first incomplete item
                firstIncompleteText = line.substring(5).trim()
            }

            totalCount++
        }

        if (lineEnd === -1) {
            break
        }
        lineStart = lineEnd + 1
        lineEnd = text.indexOf("\n", lineStart)
    }

    if (totalCount === 0) {
        todoInfoCache.set(text, null)
        return null
    }

    const currentTodo = firstIncompleteText ? { text: firstIncompleteText, completed: false, index: firstIncompleteIndex } : null

    const result: TodoInfo = {
        currentTodo,
        currentIndex: firstIncompleteIndex >= 0 ? firstIncompleteIndex + 1 : totalCount,
        completedCount,
        totalCount,
        progressPercentage: (completedCount / totalCount) * 100,
    }

    // Cache the result with size management
    if (todoInfoCache.size >= MAX_CACHE_SIZE) {
        // Remove oldest entry (first key)
        const firstKey = todoInfoCache.keys().next().value
        if (firstKey) {
            todoInfoCache.delete(firstKey)
        }
    }
    todoInfoCache.set(text, result)
    return result
}

// History entry with timestamp, main title and sections
interface HistorySection {
    title: string | null
    items: string[]
}

interface HistoryEntry {
    timing?: FocusChainTiming
    completedAt: string
    mainTitle: string | null
    sections: HistorySection[]
}

// Parse history content into entries grouped by ## Completed — date markers
const parseHistoryContent = (historyText: string): { entries: HistoryEntry[] } => {
    const entries: HistoryEntry[] = []
    const lines = historyText.split("\n")
    let currentEntry: HistoryEntry | null = null
    let currentSectionTitle: string | null = null
    let currentSectionItems: string[] = []

    const flushSection = () => {
        if (currentEntry && currentSectionItems.length > 0) {
            currentEntry.sections.push({ title: currentSectionTitle, items: [...currentSectionItems] })
        }
    }

    const flushEntry = () => {
        flushSection()
        if (currentEntry) {
            entries.push(currentEntry)
            currentEntry = null
        }
        currentSectionTitle = null
        currentSectionItems = []
    }

    for (const line of lines) {
        const trimmed = line.trim()
        // Only the canonical archive marker starts an entry; model section titles stay content.
        const completion = /^## Completed — (.+)$/.exec(trimmed)
        if (completion) {
            flushEntry()
            currentEntry = { completedAt: completion[1], mainTitle: null, sections: [] }
            continue
        }
        if (!currentEntry) continue // skip lines before first entry
        if (trimmed.startsWith("<!-- dline-todo-time:")) {
            currentEntry.timing = readChecklistTiming(trimmed)
            continue
        }

        if (trimmed.startsWith("<!-- dline-todo-run:") && currentEntry.timing) {
            currentEntry.timing.run = readChecklistRun(trimmed)
            continue
        }

        // # Title (skip file header)
        if (trimmed.startsWith("# ") && !trimmed.startsWith("## ") && !trimmed.includes("Focus Chain List")) {
            if (!currentEntry.mainTitle) {
                currentEntry.mainTitle = trimmed.replace(/^#\s+/, "")
            }
            continue
        }
        // ## Section
        if (trimmed.startsWith("## ")) {
            flushSection()
            currentSectionTitle = trimmed.replace(/^##\s+/, "")
            currentSectionItems = []
            continue
        }
        if (isFocusChainItem(trimmed)) {
            currentSectionItems.push(trimmed)
        }
    }

    flushEntry()
    return { entries }
}

function localHistoryEnd(value?: string): string | undefined {
    if (!value) return undefined
    const match = /^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) UTC([+-]\d{1,2}(?:\.\d{1,2})?)$/.exec(value)
    if (!match) return value

    // Interpret the archived wall clock independently of the viewer's time zone.
    const iso = `${match[1]}T${match[2]}.000Z`
    const clock = new Date(iso)
    const offsetHours = Number(match[3])
    if (!Number.isFinite(clock.getTime()) || clock.toISOString() !== iso || offsetHours < -12 || offsetHours > 14) return value
    return localDateTime(new Date(clock.getTime() - offsetHours * 3_600_000))
}

function ChecklistTimes({ timing, legacyEnd }: { timing?: FocusChainTiming | null; legacyEnd?: string }) {
    const { t } = useUiTranslation()
    const start = timing?.startedAt == null ? undefined : localDateTime(new Date(timing.startedAt))
    const end = timing?.endedAt == null ? localHistoryEnd(legacyEnd) : localDateTime(new Date(timing.endedAt))
    if (!start && !end && !timing?.run) return null
    return (
        <div className="mb-1 flex flex-wrap gap-x-2 text-[11px] tabular-nums" data-testid="checklist-times">
            {start && <time>{t("chatInput.focus.started", { date: start })}</time>}
            {end && <time>{t("chatInput.focus.ended", { date: end })}</time>}
            {timing?.run && <TodoElapsed run={timing.run} />}
        </div>
    )
}

// Main component with aggressive optimization
export const FocusChain: React.FC<FocusChainProps> = memo(
    ({ currentTaskItemId, lastProgressMessageText, showPlaceholderWhenEmpty }) => {
        const { t } = useUiTranslation()
        const [isExpanded, setIsExpanded] = useState(false)
        const footerInset = useFooterInset(isExpanded)
        const scrollRef = React.useRef<HTMLDivElement>(null)
        const restoringFocus = React.useRef(false)
        const { focusChainHistory, focusChainTiming, taskViewState, taskLockStatus } = useExtensionState()
        const locked = taskLockStatus?.isLocked === true
        const [editFailed, setEditFailed] = useState(false)
        const page = useTodoPage(isExpanded, currentTaskItemId, taskViewState?.taskInstanceId, focusChainTiming?.revision)
        const current = page.data?.current

        // Parse todo info with caching
        const todoInfo = useMemo(
            () => (lastProgressMessageText ? parseCurrentTodoInfo(lastProgressMessageText) : null),
            [lastProgressMessageText],
        )

        // Parse history content
        const historyEntries = useMemo(
            () => (focusChainHistory ? parseHistoryContent(focusChainHistory).entries : []),
            [focusChainHistory],
        )

        // Static callbacks that don't change
        const handleToggle = useCallback(() => setIsExpanded((prev) => !prev), [])

        // One entry point for every affordance that opens the checklist file, so the
        // empty placeholder and the expanded content cannot drift apart.
        const openFocusChainFile = useCallback(() => {
            if (currentTaskItemId && !locked) {
                setEditFailed(false)
                void FileServiceClient.openFocusChainFile(StringRequest.create({ value: currentTaskItemId })).catch(() =>
                    setEditFailed(true),
                )
            }
        }, [currentTaskItemId, locked])

        const handleEditClick = useCallback(
            (e: React.MouseEvent) => {
                e.preventDefault()
                e.stopPropagation()
                openFocusChainFile()
            },
            [openFocusChainFile],
        )

        // The checklist title belongs to the expanded list, not the current item.
        const mainTitle = useMemo(
            () => (lastProgressMessageText ? extractMainTitle(lastProgressMessageText) : null),
            [lastProgressMessageText],
        )

        // Early return for no content
        if (!todoInfo) {
            if (!showPlaceholderWhenEmpty) {
                return null
            }

            // The empty checklist is still the task's checklist file: an empty list is
            // a real state the user may want to open and edit, not decoration. With no
            // task to address there is nothing to open, so it stays inert text.
            const canOpen = !!currentTaskItemId && !locked
            const openHandler = canOpen
                ? {
                      role: "button",
                      tabIndex: 0,
                      onClick: handleEditClick,
                      onKeyDown: (e: React.KeyboardEvent) => {
                          if (e.key === "Enter" || e.key === " ") {
                              e.preventDefault()
                              e.stopPropagation()
                              openFocusChainFile()
                          }
                      },
                  }
                : { "aria-hidden": true as const }

            return (
                <div
                    {...openHandler}
                    className={cn(
                        "flex min-h-7 items-center gap-2 select-none text-sm text-description",
                        canOpen && "cursor-pointer hover:text-foreground",
                    )}>
                    <ListTodoIcon className="size-4 shrink-0" />
                    <span className={COUNT_CLASS}>0/0</span>
                    <span className="truncate">
                        {editFailed ? t("chatInput.focus.editFailed") : t("chatInput.focus.placeholder")}
                    </span>
                </div>
            )
        }

        if (isExpanded && !lastProgressMessageText) {
            return null
        }

        const isCompleted = todoInfo.completedCount === todoInfo.totalCount
        const hasHistory = historyEntries.length > 0
        const run = focusChainTiming?.run
        const focused =
            run?.current == null
                ? undefined
                : lastProgressMessageText
                      ?.split("\n")
                      .map((line) => line.trim())
                      .filter(isFocusChainItem)[run.current]
        const displayText = isCompleted
            ? t("chatInput.focus.completed")
            : focused?.slice(5).trim() || todoInfo.currentTodo?.text || t("chatInput.focus.todoList")

        return (
            <Popover onOpenChange={setIsExpanded} open={isExpanded}>
                <Tooltip disableHoverableContent>
                    <TooltipTrigger
                        asChild
                        onFocus={(event) => {
                            if (restoringFocus.current) event.preventDefault()
                        }}>
                        <PopoverTrigger asChild>
                            <div
                                aria-label={t(isExpanded ? "chatInput.focus.collapse" : "chatInput.focus.expand")}
                                className="cursor-pointer select-none text-description hover:text-foreground focus-visible:outline-1 focus-visible:outline-border"
                                onKeyDown={(e) => {
                                    if (e.key === "Enter" || e.key === " ") {
                                        e.preventDefault()
                                        e.stopPropagation()
                                        handleToggle()
                                    }
                                }}
                                role="button"
                                tabIndex={0}>
                                <ToDoListHeader displayText={displayText} isExpanded={isExpanded} run={run} todoInfo={todoInfo} />
                            </div>
                        </PopoverTrigger>
                    </TooltipTrigger>
                    {!isExpanded && (
                        <TooltipContent contentClassName="min-w-0 wrap-anywhere" side="top" sideOffset={6}>
                            <LightMarkdown compact text={displayText} />
                        </TooltipContent>
                    )}
                </Tooltip>
                <PopoverContent
                    aria-label={mainTitle || t("chatInput.focus.todoList")}
                    avoidCollisions={false}
                    className="focus-chain-popover w-(--radix-popover-trigger-width) overflow-hidden rounded-chat bg-[var(--vscode-sideBar-background,var(--vscode-editor-background))] p-0 text-foreground"
                    onCloseAutoFocus={() => {
                        // Keep Radix focus restoration without reopening a hint over the adjacent controls.
                        restoringFocus.current = true
                        queueMicrotask(() => {
                            restoringFocus.current = false
                        })
                    }}
                    showArrow={false}
                    side="bottom"
                    sideOffset={8}>
                    <div
                        className="focus-chain-scrollable scrollable overflow-y-auto overscroll-contain bg-toolbar-hover/65 px-3.5 py-2.5"
                        data-testid="focus-chain-expanded-content"
                        ref={scrollRef}
                        style={{ maxHeight: `calc((var(--radix-popover-content-available-height) - ${footerInset}px) * 0.8)` }}>
                        <div
                            className={cn(checklistGroup, !locked && "cursor-pointer")}
                            onClick={locked ? undefined : handleEditClick}>
                            {mainTitle && (
                                <div className="mb-1.5 text-xs font-bold text-foreground/80 group-hover/checklist:text-foreground">
                                    {mainTitle}
                                </div>
                            )}
                            <ChecklistTimes timing={focusChainTiming} />
                            <ChecklistRenderer
                                renderTime={(index) =>
                                    current?.items[index] ? (
                                        <ItemTime
                                            index={index}
                                            item={current.items[index]}
                                            key={current.items[index].id}
                                            run={run}
                                        />
                                    ) : (
                                        run && <TodoElapsed item={index} run={run} />
                                    )
                                }
                                scrollRef={scrollRef}
                                text={lastProgressMessageText!}
                            />
                            {isCompleted && (
                                <div className="mt-2 text-xs font-semibold text-muted-foreground">
                                    {t("chatInput.focus.newSteps")}
                                </div>
                            )}
                        </div>

                        {editFailed && <div role="alert">{t("chatInput.focus.editFailed")}</div>}
                        {page.data?.history.map((list) => (
                            <div
                                className={cn(checklistGroup, "mt-1 border-t border-border/50 text-description/90")}
                                data-testid="todo-archive"
                                key={list.listId}>
                                <ChecklistTimes timing={{ startedAt: list.startedAt, endedAt: list.endedAt }} />
                                <ChecklistRenderer
                                    renderTime={(index) =>
                                        list.items[index] && (
                                            <ItemTime index={index} item={list.items[index]} key={list.items[index].id} />
                                        )
                                    }
                                    text={list.markdown}
                                />
                            </div>
                        ))}
                        {page.loading && (
                            <div className="py-1 text-xs text-description" role="status">
                                {t("chatInput.focus.loading")}
                            </div>
                        )}
                        {!page.loading && (page.failed || page.data?.next !== undefined) && (
                            <button
                                className="my-1 w-full rounded py-1 text-xs text-link hover:bg-toolbar-hover"
                                onClick={page.more}
                                type="button">
                                {t(page.failed ? "chatInput.focus.retry" : "chatInput.focus.more")}
                            </button>
                        )}
                        {hasHistory && page.data?.next === undefined && (
                            <div className="border-t border-border/50 pt-1 mt-1">
                                <div className="flex flex-col gap-1 text-description/90" data-testid="focus-chain-history">
                                    {historyEntries.map((entry, entryIdx) => (
                                        <div
                                            className={cn(checklistGroup, entryIdx > 0 && "border-t border-border/20")}
                                            key={entryIdx}>
                                            <ChecklistTimes legacyEnd={entry.completedAt} timing={entry.timing} />
                                            {entry.mainTitle && (
                                                <div className="text-xs font-semibold mb-1">{entry.mainTitle}</div>
                                            )}
                                            <div>
                                                {entry.sections.map((section, sectionIdx) => (
                                                    <div className="mb-1 last:mb-0" key={sectionIdx}>
                                                        {section.title && (
                                                            <div className="text-[10px] font-medium mb-0.5">{section.title}</div>
                                                        )}
                                                        {section.items.map((item, itemIdx) => {
                                                            const isCompleted =
                                                                item.startsWith("- [x]") || item.startsWith("- [X]")
                                                            return (
                                                                <div className="flex items-center gap-1 pl-1" key={itemIdx}>
                                                                    {isCompleted ? (
                                                                        <CheckIcon className="shrink-0 text-success" size={8} />
                                                                    ) : (
                                                                        <XIcon className="shrink-0 text-error" size={8} />
                                                                    )}
                                                                    <span className="min-w-0 flex-1 text-[11px] wrap-anywhere">
                                                                        {item.replace(/^-\s*\[[xX ]\]\s*/, "")}
                                                                    </span>
                                                                    {entry.timing?.run && (
                                                                        <TodoElapsed
                                                                            item={entry.sections
                                                                                .slice(0, sectionIdx)
                                                                                .reduce(
                                                                                    (n, group) => n + group.items.length,
                                                                                    itemIdx,
                                                                                )}
                                                                            known={isCompleted}
                                                                            run={entry.timing.run}
                                                                        />
                                                                    )}
                                                                </div>
                                                            )
                                                        })}
                                                    </div>
                                                ))}
                                            </div>
                                        </div>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </PopoverContent>
            </Popover>
        )
    },
    (prevProps, nextProps) => {
        // Custom comparison for better performance
        return (
            prevProps.lastProgressMessageText === nextProps.lastProgressMessageText &&
            prevProps.currentTaskItemId === nextProps.currentTaskItemId &&
            prevProps.showPlaceholderWhenEmpty === nextProps.showPlaceholderWhenEmpty
        )
    },
)

FocusChain.displayName = "FocusChain"
