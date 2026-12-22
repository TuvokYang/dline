import { ActivityIcon, ChevronRightIcon, LoaderCircleIcon, SquareIcon, TerminalIcon } from "lucide-react"
import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { useTaskActivityNavigation } from "./activity/TaskActivityNavigationContext"
import { useTaskActivities } from "./activity/useTaskActivities"
import { killCommandLabel, projectKillCommandOutcome } from "./killCommandOutcome"
import { toolHeader, toolIcon, toolRow, toolToggle } from "./ToolPresentation"

interface KillCommandRowProps {
    command: string
    result: string
    activityId?: string
    expansion?: { expanded: boolean; onToggle: () => void }
}

/** The task that owns the targeted command activity. */
interface KillCommandRowOwner {
    taskId?: string
    taskInstanceId?: string
}

/** A kill_command row that follows the targeted command activity to its terminal state. */
export function KillCommandRow({ taskId, taskInstanceId, ...props }: KillCommandRowProps & KillCommandRowOwner) {
    const { getById } = useTaskActivities(taskId, taskInstanceId ?? "")
    const status = props.activityId ? getById(props.activityId)?.status : undefined
    return <KillCommandRowView {...props} status={status} />
}

export function KillCommandRowView({
    command,
    result,
    activityId,
    status,
    expansion,
}: KillCommandRowProps & { status?: string }) {
    const { t } = useUiTranslation()
    const navigateToActivity = useTaskActivityNavigation()
    const outcome = projectKillCommandOutcome(activityId, status)
    const label = killCommandLabel(outcome, t)
    const activityLabel = t("chatRows.kill.viewActivity")
    const detailsId = useId()
    const [open, setOpen] = useState(false)
    const { expanded, onToggle } = expansion ?? { expanded: open, onToggle: () => setOpen(!open) }
    return (
        <div
            className={cn(toolRow, "@container flex max-h-[60vh] min-h-0 flex-col")}
            data-phase={outcome.phase}
            data-testid="kill-command-result">
            <div className={cn(toolHeader, "shrink-0")}>
                <button
                    aria-controls={detailsId}
                    aria-expanded={expanded}
                    className={cn(toolToggle, "whitespace-nowrap leading-5")}
                    data-testid="kill-command-toggle"
                    onClick={onToggle}
                    type="button">
                    <span aria-hidden="true" className="relative inline-flex shrink-0">
                        <TerminalIcon className={toolIcon} />
                        <SquareIcon className="absolute top-0 right-0 size-[42%] fill-current text-error" />
                    </span>
                    <span className="truncate font-medium" title={label}>
                        {label}
                    </span>
                    {outcome.pending && <LoaderCircleIcon aria-hidden="true" className="size-3 shrink-0 animate-spin" />}
                    <ChevronRightIcon
                        aria-hidden="true"
                        className={cn("size-3.5 shrink-0 text-description", expanded && "rotate-90")}
                    />
                    {!expanded && (
                        <span className="ph-no-capture min-w-0 flex-1 truncate font-mono" title={command}>
                            {command}
                        </span>
                    )}
                </button>
                {activityId && (
                    <Button
                        aria-label={activityLabel}
                        className="ml-auto shrink-0 gap-1 text-description hover:text-foreground"
                        onClick={() => navigateToActivity(activityId)}
                        size="xs"
                        title={activityLabel}
                        variant="ghost">
                        <ActivityIcon aria-hidden="true" className="size-3.5" />
                        {expanded && <span className="hidden @min-[22rem]:inline">{activityLabel}</span>}
                    </Button>
                )}
            </div>
            <div
                className="min-h-0 min-w-0 overflow-y-auto overscroll-x-contain px-1.5 py-1 text-sm wrap-anywhere"
                data-testid="kill-command-scroll"
                hidden={!expanded}
                id={detailsId}>
                <code className="ph-no-capture bg-transparent font-mono whitespace-pre-wrap">{command}</code>
                {outcome.phase === "requested" && result && <div className="mt-1 text-description">{result}</div>}
            </div>
        </div>
    )
}
