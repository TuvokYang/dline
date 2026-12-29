import { ShowCommandTerminalRequest, type TaskActivity } from "@shared/proto/dline/task"
import { TerminalIcon } from "lucide-react"
import { useEffect, useRef, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { TaskServiceClient } from "@/services/grpc-client"

type TerminalActivity = Pick<TaskActivity, "activityId" | "taskId" | "kind" | "usesVscodeTerminal">
type TerminalState = { key: string; status: "pending" | "unavailable" }

/** Reveal only the retained terminal for this activity in the current Task opening. */
export function useCommandTerminal(activity?: TerminalActivity) {
    const { taskViewState } = useExtensionState()
    const taskId = taskViewState?.taskId
    const taskInstanceId = taskViewState?.taskInstanceId
    const activityId = activity?.activityId
    const visible = Boolean(
        activity?.kind === "command" &&
            activity.usesVscodeTerminal === true &&
            activityId &&
            taskId &&
            taskInstanceId &&
            activity.taskId === taskId,
    )
    const key = JSON.stringify([taskId, taskInstanceId, activityId, visible])
    const currentKey = useRef(key)
    currentKey.current = key
    const inFlight = useRef<{ key: string }>()
    const [state, setState] = useState<TerminalState>()
    useEffect(
        () => () => {
            inFlight.current = undefined
        },
        [],
    )

    async function showTerminal() {
        if (!visible || !taskId || !taskInstanceId || !activityId || inFlight.current?.key === key) return
        const request = { key }
        inFlight.current = request
        setState({ key, status: "pending" })
        try {
            const response = await TaskServiceClient.showCommandTerminal(
                ShowCommandTerminalRequest.create({ taskId, taskInstanceId, activityId }),
            )
            if (inFlight.current === request && currentKey.current === key) {
                setState(response.value ? undefined : { key, status: "unavailable" })
            }
        } catch {
            if (inFlight.current === request && currentKey.current === key) setState({ key, status: "unavailable" })
        } finally {
            if (inFlight.current === request) inFlight.current = undefined
        }
    }

    return {
        visible,
        pending: state?.key === key && state.status === "pending",
        unavailable: state?.key === key && state.status === "unavailable",
        showTerminal,
    }
}

export function CommandTerminalButton({
    control,
    compact,
}: {
    control: ReturnType<typeof useCommandTerminal>
    compact: boolean
}) {
    const { t } = useUiTranslation()
    if (!control.visible) return null
    const label = t("chatRows.command.showTerminal")
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <button
                    aria-label={label}
                    className={cn(
                        "inline-flex h-6 shrink-0 cursor-pointer items-center justify-center gap-1 rounded-sm border-0 bg-transparent px-1 text-sm text-description hover:bg-toolbar-hover hover:text-foreground focus-visible:-outline-offset-1 disabled:cursor-default disabled:opacity-50",
                        compact && "w-6 p-0",
                    )}
                    disabled={control.pending || control.unavailable}
                    onClick={() => void control.showTerminal()}
                    type="button">
                    <TerminalIcon aria-hidden="true" className="size-3.5 shrink-0" />
                    <span className={compact ? "sr-only" : undefined}>{label}</span>
                </button>
            </TooltipTrigger>
            <TooltipContent>{label}</TooltipContent>
        </Tooltip>
    )
}

export function CommandTerminalUnavailable({ visible }: { visible: boolean }) {
    const { t } = useUiTranslation()
    return visible ? (
        <div className="px-2 py-1 text-xs text-description" data-testid="command-terminal-unavailable" role="status">
            {t("chatRows.command.terminalUnavailable")}
        </div>
    ) : null
}
