import { ActivityIcon, LoaderCircleIcon, SquareIcon, TerminalIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { useTaskActivityNavigation } from "./activity/TaskActivityNavigationContext"
import { useTaskActivities } from "./activity/useTaskActivities"
import { killCommandLabel, projectKillCommandOutcome } from "./killCommandOutcome"
import { toolIcon } from "./ToolPresentation"

interface KillCommandRowProps {
    command: string
    result: string
    activityId?: string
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

export function KillCommandRowView({ command, result, activityId, status }: KillCommandRowProps & { status?: string }) {
    const { t } = useUiTranslation()
    const navigateToActivity = useTaskActivityNavigation()
    const outcome = projectKillCommandOutcome(activityId, status)
    return (
        <div className="chat-output-stack" data-phase={outcome.phase} data-testid="kill-command-result">
            <div className="flex shrink-0 flex-wrap items-center gap-x-2 gap-y-1 py-1">
                <span className="inline-flex min-w-0 items-center gap-1.5 font-medium">
                    <span aria-hidden="true" className="relative inline-flex shrink-0">
                        <TerminalIcon className={toolIcon} />
                        <SquareIcon className="absolute top-0 right-0 size-[42%] fill-current text-error" />
                    </span>
                    {killCommandLabel(outcome, t)}
                    {outcome.pending && <LoaderCircleIcon aria-hidden="true" className="size-3 animate-spin" />}
                </span>
                {activityId && (
                    <Button
                        className="ml-auto gap-1 text-description hover:text-foreground"
                        onClick={() => navigateToActivity(activityId)}
                        size="xs"
                        variant="ghost">
                        <ActivityIcon aria-hidden="true" className="size-3.5" />
                        {t("chatRows.kill.viewActivity")}
                    </Button>
                )}
            </div>
            <div className="min-w-0 shrink-0 pl-5 text-sm wrap-anywhere" data-testid="kill-command-scroll">
                <code className="ph-no-capture bg-transparent font-mono whitespace-pre-wrap">{command}</code>
                {outcome.phase === "requested" && result && <div className="mt-1 text-description">{result}</div>}
            </div>
        </div>
    )
}
