import { ActivityIcon, CircleStopIcon, LoaderCircleIcon } from "lucide-react"
import { Button } from "@/components/ui/button"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { useTaskActivityNavigation } from "./activity/TaskActivityNavigationContext"
import { useTaskActivities } from "./activity/useTaskActivities"
import { killCommandLabel, projectKillCommandOutcome } from "./killCommandOutcome"
import { ToolBody } from "./ToolBody"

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
            <div className="mb-3 flex shrink-0 items-center gap-2.5">
                {outcome.pending ? <LoaderCircleIcon className="size-3 animate-spin" /> : <CircleStopIcon className="size-2" />}
                <span className="font-bold">{killCommandLabel(outcome, t)}</span>
            </div>
            <ToolBody
                className="rounded-[3px] border border-editor-group-border bg-code px-2.5 py-2"
                testId="kill-command-scroll">
                <code className="tool-request ph-no-capture break-all">{command}</code>
                {/* Until the activity status arrives, the tool's own result is the only outcome known. */}
                {outcome.phase === "requested" && result ? (
                    <div className="tool-result mt-1 text-description break-words">{result}</div>
                ) : null}
                {activityId ? (
                    <Button
                        className="mt-2 self-start"
                        onClick={() => navigateToActivity(activityId)}
                        size="sm"
                        variant="secondary">
                        <ActivityIcon className="size-3.5" />
                        {t("chatRows.kill.viewActivity")}
                    </Button>
                ) : null}
            </ToolBody>
        </div>
    )
}
