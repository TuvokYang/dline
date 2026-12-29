import { ChevronRightIcon, TerminalIcon, TriangleAlertIcon } from "lucide-react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { ExecutionMode, StatusLabel, statusTone, ToolStatusIcon, toolIcon, toolToggle } from "./ToolPresentation"

interface CommandToggleProps {
    command: string
    status: string
    label: string
    labels: string[]
    expanded: boolean
    background: boolean
    activity?: boolean
    environment?: string
    outputIncomplete?: boolean
    exitCode?: number
    onToggle: () => void
}

export function CommandToggle({
    command,
    status,
    label,
    labels,
    expanded,
    background,
    activity,
    environment,
    outputIncomplete,
    exitCode,
    onToggle,
}: CommandToggleProps) {
    const { t } = useUiTranslation()
    const wrapMetadata = expanded || Boolean(environment) || outputIncomplete || exitCode !== undefined
    return (
        <button
            aria-expanded={expanded}
            aria-label={expanded ? t("chatRows.common.collapseSection", { title: command }) : command}
            className={cn(toolToggle, "flex-col items-stretch gap-0 leading-5")}
            data-testid={activity ? "activity-toggle" : undefined}
            onClick={onToggle}
            type="button">
            <span
                className={cn("flex min-h-6 min-w-0 items-center gap-1", wrapMetadata && "flex-wrap gap-y-0")}
                data-testid={activity ? "activity-metadata" : undefined}>
                <TerminalIcon
                    aria-hidden="true"
                    className={cn(toolIcon, statusTone(status))}
                    data-testid={activity ? "activity-kind-icon" : undefined}
                />
                <ToolStatusIcon status={status} testId={activity ? undefined : "command-status-icon"} />
                <StatusLabel label={label} labels={labels} status={status} />
                {wrapMetadata && <span aria-hidden="true" className="basis-full @min-[25rem]:hidden" />}
                <span
                    className={cn(
                        "inline-flex max-w-full items-center gap-1",
                        environment ? "min-w-0 max-w-[45%] @max-[25rem]:max-w-[75%]" : "shrink-0",
                    )}
                    data-testid={activity ? "activity-environment-mode" : undefined}>
                    {environment && (
                        <span
                            className="min-w-0 truncate font-mono text-xs text-description"
                            data-testid="activity-environment-label"
                            title={t("chatRows.activity.environmentTitle", { environment })}>
                            ({environment})
                        </span>
                    )}
                    <ExecutionMode background={background} compact={!expanded} source={activity ? "activity" : "command"} />
                </span>
                {exitCode !== undefined && (
                    <span className="text-xs text-description" data-testid="command-exit-code">
                        {t("chatRows.command.exitCode", { code: exitCode })}
                    </span>
                )}
                {outputIncomplete && (
                    <span
                        className="inline-flex items-center gap-1 text-xs text-description"
                        data-testid="command-output-incomplete">
                        <TriangleAlertIcon aria-hidden="true" className="size-3 shrink-0" />
                        {t("chatRows.command.outputIncomplete")}
                    </span>
                )}
                <ChevronRightIcon
                    aria-hidden="true"
                    className={cn("size-3.5 shrink-0 text-description motion-safe:transition-transform", expanded && "rotate-90")}
                />
                {!expanded && (
                    <span className="min-w-0 flex-1 truncate font-mono" data-testid="command-preview" title={command}>
                        {command}
                    </span>
                )}
            </span>
        </button>
    )
}
