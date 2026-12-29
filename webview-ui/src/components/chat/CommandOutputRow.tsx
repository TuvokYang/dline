import { findCommandLogNotice } from "@shared/command-log-notice"
import { readCommandRow } from "@shared/commandRow"
import type { UiMessage } from "@shared/ExtensionMessage"
import AnsiUp from "ansi-to-html"
import DOMPurify from "dompurify"
import { FileTextIcon, FolderRootIcon, TriangleAlertIcon } from "lucide-react"
import { memo, useCallback, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import CodeBlock from "../common/CodeBlock"
import { OpenFilePathLink } from "../common/OpenFilePathLink"
import { CommandTiming, foldedCommandHeader, timedHeader } from "./activity/RunTiming"
import { useTaskActivities } from "./activity/useTaskActivities"
import { CommandExecutionFeedback } from "./CommandExecutionFeedback"
import { CommandTerminalButton, CommandTerminalUnavailable, useCommandTerminal } from "./CommandTerminalAction"
import { CommandToggle } from "./CommandToggle"
import { sanitizeCommandOutput, stripCommandPromptArtifacts } from "./command-output"
import { commandOutcome } from "./command-status"
import ExpandHandle from "./ExpandHandle"
import { ToolBody } from "./ToolBody"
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
 * Render the command text, collapsing it when it would claim too much height.
 *
 * Collapsing is decided from the measured element rather than the character
 * count: wrapping makes the rendered height the only honest signal, and a
 * command that fits must not grow a handle it does not need.
 */
const CollapsibleCommandText = memo(({ command }: { command: string }) => {
    const [isExpanded, setIsExpanded] = useState(false)
    const pages = useOutputPages(command, { anchor: "start", expanded: isExpanded })

    const toggle = useCallback(() => setIsExpanded((expanded) => !expanded), [])

    return (
        <div
            className={cn(
                "tool-request command-line terminal-text flex items-end bg-foreground/10 text-sm",
                !isExpanded && "[--request-preview:120px]",
            )}
            data-testid="command-line">
            <div
                className="command-text terminal-lines card-scroll-inset min-h-0 min-w-0 flex-1 overflow-y-auto"
                data-testid="command-text-scroll"
                ref={pages.ref}
                tabIndex={pages.overflow ? 0 : undefined}>
                <CodeBlock forceWrap={true} source={`${"```"}shell\n${command}\n${"```"}`} />
            </div>
            {(pages.overflow || isExpanded) && (
                <ExpandHandle className="mb-(--card-scroll-gap) w-6 shrink-0" isExpanded={isExpanded} onToggle={toggle} />
            )}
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
        const pages = useOutputPages(text, { anchor: "tail", expanded: isOutputFullyExpanded, visible: isContainerExpanded })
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

        const preview = presentation === "activity" ? "[--output-preview:96px]" : "[--output-preview:120px]"
        const showHandle = pages.overflow || isOutputFullyExpanded

        return (
            <div
                className="tool-result command-result flex w-full flex-col bg-(--vscode-editor-background)"
                data-testid={presentation === "activity" ? "activity-command-output" : "command-output"}>
                <div
                    aria-label={t("chatRows.common.output")}
                    className={cn(
                        "tool-result-content terminal-text terminal-lines card-scroll-inset min-h-0 text-code-foreground overflow-auto overscroll-contain",
                        preview,
                        !isOutputFullyExpanded && "max-h-(--output-preview)",
                        pages.overflow && !isOutputFullyExpanded && "command-output-preview",
                    )}
                    data-testid="command-output-scroll"
                    onScroll={pages.measure}
                    ref={pages.ref}
                    role="region"
                    tabIndex={pages.overflow ? 0 : undefined}>
                    {text.trim() ? (
                        hasAnsiSequences(text) ? (
                            renderAnsiOutput(text)
                        ) : (
                            <CodeBlock forceWrap source={`${"```"}shell\n${text}\n${"```"}`} />
                        )
                    ) : !isCommandActive ? (
                        <div className="px-2 text-xs text-description">{t("chatRows.command.noOutput")}</div>
                    ) : null}
                </div>
                {showHandle && (
                    <ExpandHandle
                        className="command-output-handle relative -mt-1 h-4 w-8 shrink-0 self-center rounded-t-full bg-foreground/15 hover:bg-foreground/25 focus-visible:bg-foreground/25"
                        isExpanded={isOutputFullyExpanded}
                        onToggle={onToggle}
                    />
                )}
                {logFilePath && (
                    <div
                        className={cn(pathRow, "command-log min-w-0 shrink-0 hover:bg-toolbar-hover")}
                        data-testid={presentation === "activity" ? "activity-log-row" : "command-log-row"}>
                        <span className="inline-flex items-center gap-1">
                            <FileTextIcon aria-hidden="true" className="size-3.5 shrink-0" />
                            {t("chatRows.command.logNotice")}
                        </span>
                        <OpenFilePathLink filePath={logFilePath} />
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

const commandStatuses = [
    "pending",
    "running",
    "completed",
    "failed",
    "cancelled",
    "skipped",
    "interrupted",
    "success",
    "not_started",
    "unverified",
    "timeout",
] as const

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
    const terminal = useCommandTerminal(activity)
    const status = commandOutcome(message.commandStatus ?? "pending", message.exitCode)
    const statusText = t(`chatRows.command.status.${status}`)
    const active = status === "running" || status === "pending"
    const { command, workingDirectory, output, requestsApproval } = readCommandRow(message)
    return (
        <div className={cn(toolRow, "@container chat-output-stack")} data-status={status} data-testid="command-card">
            {!isCollapsed && <StatusRail status={status} testId="command-status-accent" />}
            {command && (
                <div
                    className={cn(
                        toolHeader,
                        activity && (isCollapsed ? foldedCommandHeader : timedHeader),
                        "shrink-0 items-start",
                        !isCollapsed && "bg-foreground/5",
                    )}>
                    <CommandToggle
                        background={message.commandExecutionMode === "background"}
                        command={command}
                        exitCode={message.exitCode}
                        expanded={!isCollapsed}
                        label={statusText}
                        labels={commandStatuses.map((value) => t(`chatRows.command.status.${value}`))}
                        onToggle={onToggleCollapsed}
                        outputIncomplete={message.commandOutputIncomplete ?? activity?.outputIncomplete}
                        status={status}
                    />
                    {activity && <CommandTiming activity={activity} />}
                    <div className="ml-auto flex h-6 shrink-0 items-center gap-1">
                        {active && onCancelCommand && (
                            <ToolAction action="cancel" compact={isCollapsed} onClick={onCancelCommand}>
                                {t("chatRows.common.cancel")}
                            </ToolAction>
                        )}
                        <CommandTerminalButton compact={isCollapsed} control={terminal} />
                        <ToolCopy ariaLabel={t("chatRows.common.copyCommand")} textToCopy={command} />
                    </div>
                </div>
            )}
            <CommandTerminalUnavailable visible={terminal.unavailable} />
            <CommandExecutionFeedback status={status} />
            {!isCollapsed && (
                <ToolBody className={toolDetail} command>
                    <CollapsibleCommandText command={command} />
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
                </ToolBody>
            )}
        </div>
    )
})
