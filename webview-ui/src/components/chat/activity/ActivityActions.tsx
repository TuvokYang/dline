import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ToolAction } from "../ToolPresentation"
import { useActivityControlGuard } from "./useActivityControlGuard"
import { cancelTaskActivities, finishTaskActivities, retryTaskActivities } from "./useTaskActivities"

const controls = { finish: finishTaskActivities, retry: retryTaskActivities, cancel: cancelTaskActivities }
const actions = ["finish", "retry", "cancel"] as const

interface ActivityActionsProps {
    taskId: string
    taskInstanceId: string
    activityId: string
    compact: boolean
    cancel?: boolean
    retry?: boolean
    finish?: boolean
    cancelling?: boolean
}

/** The owning row determines which controls the live activity offers. */
export function ActivityActions({ taskId, taskInstanceId, activityId, compact, cancelling, ...visible }: ActivityActionsProps) {
    const { t } = useUiTranslation()
    const { isPending, runControl } = useActivityControlGuard()
    return actions.map((action) => {
        if (!visible[action]) return null
        const key = `${action}:${activityId}`
        return (
            <ToolAction
                action={action}
                compact={compact}
                disabled={isPending(key) || (action === "cancel" && cancelling)}
                key={key}
                onClick={() => void runControl(key, () => controls[action](taskId, [activityId], taskInstanceId))}>
                {t(`chatRows.common.${action}`)}
            </ToolAction>
        )
    })
}
