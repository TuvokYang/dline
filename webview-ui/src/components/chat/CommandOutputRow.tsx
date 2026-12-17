import { findCommandLogNotice } from "@shared/command-log-notice"
import { readCommandRow } from "@shared/commandRow"
import type { CommandStatus, UiMessage } from "@shared/ExtensionMessage"
import AnsiUp from "ansi-to-html"
import DOMPurify from "dompurify"
import { FileTextIcon, FolderRootIcon, TriangleAlertIcon } from "lucide-react"
import { memo, useCallback, useLayoutEffect, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import CodeBlock from "../common/CodeBlock"
import { OpenFilePathLink } from "../common/OpenFilePathLink"
import { CommandTiming, timedHeader } from "./activity/RunTiming"
import { useTaskActivities } from "./activity/useTaskActivities"
import { CommandToggle } from "./CommandToggle"
import { getCommandOutputSummary, sanitizeCommandOutput, stripCommandPromptArtifacts } from "./command-output"
import ExpandHandle from "./ExpandHandle"
import { StatusRail, ToolAction, ToolCopy, toolDetail, toolHeader, toolRow } from "./ToolPresentation"
import { useOutputPages } from "./useOutputPages"

// ANSI color converter instance (shared across renders for performance)
const ansiUp = new AnsiUp()

// ANSI escape sequence regex pattern for detection
const ANSI_ESCAPE_PATTERN = /\x1b\[[\d;]*[A-Za-z]/

/**
 * Check if a string contains ANSI escape sequences.
 */
function hasAnsiSequences(text: string): boolean {
    return ANSI_ESCAPE_PATTERN.test(text)
}

/**
 * Height ceiling for the command text before it collapses.
 *
 * A long here-doc or a generated one-liner would otherwise push the output and
 * the controls far below the fold, so the command claims at most this much of
 * the viewport and offers a handle to see the rest.
 */
const COMMAND_TEXT_MAX_HEIGHT = "40vh"

/**
 * Render the command text, collapsing it when it would claim too much height.
 *
 * Collapsing is decided from the measured element rather than the character
 * count: wrapping makes the rendered height the only honest signal, and a
 * command that fits must not grow a handle it does not need.
 */
const CollapsibleCommandText = memo(({ command }: { command: string }) => {
    const scrollRef = useRef<HTMLDivElement>(null)
    const [isExpanded, setIsExpanded] = useState(false)
    const [isOverflowing, setIsOverflowing] = useState(false)

    useLayoutEffect(() => {
        const element = scrollRef.current
        if (!element) return

        const measure = () => {
            if (!isExpanded) setIsOverflowing(element.scrollHeight > element.clientHeight + 1)
        }
        measure()

        // Wrapping depends on the panel width, so a resize can change the verdict
        // without the command text changing at all.
        if (typeof ResizeObserver === "undefined") return
        const observer = new ResizeObserver(measure)
        observer.observe(element)
        return () => observer.disconnect()
    }, [command, isExpanded])

    const toggle = useCallback(() => setIsExpanded((expanded) => !expanded), [])

    return (
        <div className={cn("relative", isOverflowing && "mb-2")}>
            <div
                className="overflow-y-auto"
                data-testid="command-text-scroll"
                ref={scrollRef}
                style={{ maxHeight: isExpanded ? undefined : COMMAND_TEXT_MAX_HEIGHT }}>
                <CodeBlock forceWrap={true} source={`${"```"}shell\n${command}\n${"```"}`} />
            </div>
            {isOverflowing && <ExpandHandle isExpanded={isExpanded} onToggle={toggle} />}
        </div>
    )
})

const pathRow = "flex flex-wrap items-center gap-x-1.5 px-2 py-0.5 text-xs text-description"

export function CommandDirectory({ directory }: { directory?: string }) {
    const { t } = useUiTranslation()
    return (
        <div className={pathRow} data-testid="command-workdirectory">
            <span aria-label={t("chatRows.common.workingDirectory")} className="inline-flex items-center gap-1">
                <FolderRootIcon aria-hidden="true" className="size-3.5 shrink-0" />
                {t("chatRows.command.currentDirectory")}
            </span>
            <span className="min-w-0 break-all font-mono">{directory || t("chatRows.command.noDirectory")}</span>
        </div>
    )
}

export const CommandOutputContent = memo(
    ({
        output,
        isOutputFullyExpanded,
        onToggle,
        isContainerExpanded,
        isCommandActive = false,
        logPath,
        presentation = "default",
    }: {
        output: string
        isOutputFullyExpanded: boolean
        onToggle: () => void
        isContainerExpanded: boolean
        isCommandActive?: boolean
        logPath?: string
        presentation?: "default" | "activity"
    }) => {
        const { t } = useUiTranslation()
        const displayOutput = sanitizeCommandOutput(stripCommandPromptArtifacts(output))
        const logNotice = findCommandLogNotice(displayOutput)
        const logFilePath = logPath || logNotice?.logFilePath
        const text = logNotice ? displayOutput.slice(0, logNotice.start) + displayOutput.slice(logNotice.end) : displayOutput
        const pages = useOutputPages(text, isOutputFullyExpanded, isContainerExpanded)
        if (!isContainerExpanded) return null

        /**
         * Render ANSI-colored output as sanitized HTML.
         * Converts ANSI escape sequences to HTML spans with inline styles.
         */
        const renderAnsiOutput = (text: string) => {
            const rawHtml = ansiUp.toHtml(text)
            const cleanHtml = DOMPurify.sanitize(rawHtml, {
                ALLOWED_TAGS: ["span", "br"],
                ALLOWED_ATTR: ["style"],
            })
            return (
                <pre
                    className="m-0 font-mono text-code-foreground whitespace-pre-wrap break-all"
                    dangerouslySetInnerHTML={{ __html: cleanHtml }}
                />
            )
        }

        const maxH =
            presentation === "activity"
                ? isOutputFullyExpanded
                    ? "max-h-[50vh]"
                    : "max-h-[96px]"
                : isOutputFullyExpanded
                  ? "max-h-[80cqh]"
                  : "max-h-[120px]"
        const showHandle = pages.overflow || isOutputFullyExpanded

        return (
            <div
                className="relative flex min-h-0 w-full flex-col bg-editor-background"
                data-testid={presentation === "activity" ? "activity-command-output" : undefined}>
                <div
                    aria-label={t("chatRows.common.output")}
                    className={cn("terminal-text min-h-0 text-code-foreground overflow-auto overscroll-x-contain", maxH)}
                    data-testid="command-output-scroll"
                    onScroll={pages.measure}
                    ref={pages.ref}
                    role="region"
                    tabIndex={pages.overflow ? 0 : undefined}>
                    {text ? (
                        hasAnsiSequences(text) ? (
                            renderAnsiOutput(text)
                        ) : (
                            <CodeBlock forceWrap source={`${"```"}shell\n${text}\n${"```"}`} />
                        )
                    ) : !logFilePath && !isCommandActive ? (
                        <div className="px-2 py-1 text-xs text-description">{t("chatRows.command.noOutput")}</div>
                    ) : null}
                </div>
                {(logFilePath || showHandle) && (
                    <div className="flex min-w-0 shrink-0 items-center">
                        {logFilePath && (
                            <div
                                className={cn(pathRow, "min-w-0 flex-1 hover:bg-toolbar-hover")}
                                data-testid={presentation === "activity" ? "activity-log-row" : "command-log-row"}>
                                <span className="inline-flex items-center gap-1">
                                    <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
                                    {t("chatRows.command.logNotice")}
                                </span>
                                <OpenFilePathLink filePath={logFilePath} />
                            </div>
                        )}
                        {showHandle && (
                            <ExpandHandle
                                className="ml-auto w-8 shrink-0"
                                isExpanded={isOutputFullyExpanded}
                                onToggle={onToggle}
                            />
                        )}
                    </div>
                )}
            </div>
        )
    },
)

CommandOutputContent.displayName = "CommandOutputContent"

interface CommandProps {
    message: UiMessage
    onCancelCommand?: () => void
    isOutputFullyExpanded: boolean
    setIsOutputFullyExpanded: (expanded: boolean) => void
    isCollapsed: boolean
    onToggleCollapsed: () => void
}

const commandStatuses = ["pending", "running", "completed", "failed", "cancelled", "skipped", "interrupted", "success"] as const

/** A missing status is unsettled. Only a completed command has an exit-code verdict. */
function commandOutcome({ commandStatus, exitCode }: UiMessage): CommandStatus | "success" {
    if (commandStatus !== "completed" || exitCode == null) return commandStatus ?? "pending"
    return exitCode === 0 ? "success" : "failed"
}

export const CommandOutputRow = memo(function CommandOutputRow({
    message,
    onCancelCommand,
    isOutputFullyExpanded,
    setIsOutputFullyExpanded,
    isCollapsed,
    onToggleCollapsed,
}: CommandProps) {
    const { t } = useUiTranslation()
    const { taskViewState } = useExtensionState()
    const { getById } = useTaskActivities(message.activityId ? taskViewState?.taskId : undefined, taskViewState?.taskInstanceId)
    const activity = message.activityId ? getById(message.activityId) : undefined
    const status = commandOutcome(message)
    const statusText = t(`chatRows.command.status.${status}`)
    const active = status === "running" || status === "pending"
    const { command, workingDirectory, output, requestsApproval } = readCommandRow(message)
    const summary = isCollapsed ? getCommandOutputSummary(sanitizeCommandOutput(output)) : undefined
    return (
        <div
            className={cn(toolRow, "@container chat-output-stack overflow-y-auto")}
            data-status={status}
            data-testid="command-card">
            {!isCollapsed && <StatusRail status={status} testId="command-status-accent" />}
            {command && (
                <div
                    className={cn(
                        toolHeader,
                        activity && timedHeader,
                        "shrink-0 items-start",
                        !isCollapsed && "bg-foreground/5",
                    )}>
                    <CommandToggle
                        background={message.commandExecutionMode === "background"}
                        command={command}
                        expanded={!isCollapsed}
                        label={statusText}
                        labels={commandStatuses.map((value) => t(`chatRows.command.status.${value}`))}
                        onToggle={onToggleCollapsed}
                        status={status}
                        summary={summary}
                    />
                    {activity && <CommandTiming activity={activity} />}
                    <div className="ml-auto flex h-6 shrink-0 items-center gap-1">
                        {active && onCancelCommand && (
                            <ToolAction action="cancel" compact={isCollapsed} onClick={onCancelCommand}>
                                {t("chatRows.common.cancel")}
                            </ToolAction>
                        )}
                        <ToolCopy ariaLabel={t("chatRows.common.copyCommand")} textToCopy={command} />
                    </div>
                </div>
            )}
            {!isCollapsed && (
                <div className={cn(toolDetail, "flex min-h-0 flex-col overflow-y-auto")}>
                    <div className="terminal-text shrink-0 bg-foreground/10 text-sm" data-testid="command-line">
                        <CollapsibleCommandText command={command} />
                    </div>
                    <CommandOutputContent
                        isCommandActive={active}
                        isContainerExpanded
                        isOutputFullyExpanded={isOutputFullyExpanded}
                        logPath={message.logPath}
                        onToggle={() => setIsOutputFullyExpanded(!isOutputFullyExpanded)}
                        output={output}
                    />
                    {requestsApproval && (
                        <div className="flex items-center gap-1.5 px-2 py-1.5 text-foreground">
                            <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-editor-warning-foreground" />
                            <span>{t("chatRows.command.requestsApproval")}</span>
                        </div>
                    )}
                    <CommandDirectory directory={workingDirectory} />
                </div>
            )}
        </div>
    )
})
