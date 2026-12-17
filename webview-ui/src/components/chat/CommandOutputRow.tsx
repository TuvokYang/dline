import { findCommandLogNotice } from "@shared/command-log-notice"
import { readCommandRow } from "@shared/commandRow"
import type { CommandStatus, UiMessage } from "@shared/ExtensionMessage"
import AnsiUp from "ansi-to-html"
import DOMPurify from "dompurify"
import { FolderRootIcon, TriangleAlertIcon } from "lucide-react"
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import CodeBlock from "../common/CodeBlock"
import { OpenFilePathLink } from "../common/OpenFilePathLink"
import { CommandToggle } from "./CommandToggle"
import { getCommandOutputSummary, sanitizeCommandOutput, stripCommandPromptArtifacts } from "./command-output"
import ExpandHandle from "./ExpandHandle"
import { StatusRail, ToolAction, ToolCopy, toolDetail, toolHeader, toolRow } from "./ToolPresentation"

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
        const outputLines = displayOutput.split("\n")
        const lineCount = outputLines.length
        const shouldAutoShow = lineCount <= 5
        const outputRef = useRef<HTMLDivElement>(null)

        useEffect(() => {
            // Auto-scroll to bottom when streaming output grows
            if (outputRef.current) {
                outputRef.current.scrollTop = outputRef.current.scrollHeight
                setTimeout(() => {
                    if (outputRef.current) {
                        outputRef.current.scrollTop = outputRef.current.scrollHeight
                    }
                }, 50)
            }
        }, [output])

        if (!isContainerExpanded) {
            return null
        }

        // The notice is the only in-output marker; `logPath` is the structured fact and wins.
        const logNotice = findCommandLogNotice(displayOutput)
        const logFilePath = logPath ?? logNotice?.logFilePath ?? null
        const logPathLineStart = logNotice?.start ?? -1
        const logPathLineEnd = logNotice?.end ?? -1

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

        const logRowClassName = "px-3 py-1.5 text-foreground transition-colors hover:bg-toolbar-hover"

        const renderOutput = () => {
            const renderSegment = hasAnsiSequences(displayOutput)
                ? renderAnsiOutput
                : (text: string) => <CodeBlock forceWrap={true} source={`${"```"}shell\n${text}\n${"```"}`} />

            if (!logFilePath) {
                return renderSegment(displayOutput)
            }

            // Replace the in-output notice line, when present, with one clickable log link.
            const beforeLogPath = logPathLineStart >= 0 ? displayOutput.substring(0, logPathLineStart) : displayOutput
            const afterLogPath = logPathLineStart >= 0 && logPathLineEnd !== -1 ? displayOutput.substring(logPathLineEnd) : ""
            return (
                <div>
                    {beforeLogPath && renderSegment(beforeLogPath)}
                    <div className={logRowClassName} data-testid={presentation === "activity" ? "activity-log-row" : undefined}>
                        <OpenFilePathLink filePath={logFilePath} label={t("chatRows.command.logNotice")} />
                    </div>
                    {afterLogPath && renderSegment(afterLogPath)}
                </div>
            )
        }

        // Keep every long output independently scrollable without allowing it to consume the whole view.
        const maxH = shouldAutoShow
            ? undefined
            : presentation === "activity"
              ? isOutputFullyExpanded
                  ? "max-h-[50vh]"
                  : "max-h-[96px]"
              : isOutputFullyExpanded
                ? "max-h-[80vh]"
                : "max-h-[120px]"

        return (
            <div
                className="relative w-full overflow-visible bg-editor-background"
                data-testid={presentation === "activity" ? "activity-command-output" : undefined}>
                <div
                    className={cn("terminal-text text-code-foreground scroll-smooth overflow-auto", {
                        [maxH || ""]: !!maxH,
                        "overflow-y-visible": shouldAutoShow,
                    })}
                    data-testid="command-output-scroll"
                    ref={outputRef}>
                    {renderOutput()}
                </div>
                {lineCount > 5 && !shouldAutoShow && <ExpandHandle isExpanded={isOutputFullyExpanded} onToggle={onToggle} />}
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
    const status = commandOutcome(message)
    const statusText = t(`chatRows.command.status.${status}`)
    const active = status === "running" || status === "pending"
    const { command, workingDirectory, output, requestsApproval } = readCommandRow(message)
    const summary = isCollapsed ? getCommandOutputSummary(sanitizeCommandOutput(output)) : undefined
    return (
        <div className={cn(toolRow, "@container")} data-status={status} data-testid="command-card">
            {!isCollapsed && <StatusRail status={status} testId="command-status-accent" />}
            {command && (
                <div className={cn(toolHeader, "items-start", !isCollapsed && "bg-foreground/5")}>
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
                <div className={toolDetail}>
                    <div className="terminal-text bg-foreground/10 text-sm" data-testid="command-line">
                        <CollapsibleCommandText command={command} />
                    </div>
                    {(output || message.logPath) && (
                        <CommandOutputContent
                            isCommandActive={active}
                            isContainerExpanded
                            isOutputFullyExpanded={isOutputFullyExpanded}
                            logPath={message.logPath}
                            onToggle={() => setIsOutputFullyExpanded(!isOutputFullyExpanded)}
                            output={output}
                        />
                    )}
                    {requestsApproval && (
                        <div className="flex items-center gap-1.5 px-2 py-1.5 text-foreground">
                            <TriangleAlertIcon aria-hidden="true" className="size-4 shrink-0 text-editor-warning-foreground" />
                            <span>{t("chatRows.command.requestsApproval")}</span>
                        </div>
                    )}
                    {workingDirectory && (
                        <div
                            className="flex items-center gap-1.5 px-2 py-1 text-sm text-foreground/80"
                            data-testid="command-workdirectory">
                            <span
                                aria-label={t("chatRows.common.workingDirectory")}
                                className="shrink-0"
                                title={t("chatRows.common.workingDirectory")}>
                                <FolderRootIcon aria-hidden="true" className="size-3.5" />
                            </span>
                            <span className="min-w-0 break-all font-mono" title={workingDirectory}>
                                {workingDirectory}
                            </span>
                        </div>
                    )}
                </div>
            )}
        </div>
    )
})
