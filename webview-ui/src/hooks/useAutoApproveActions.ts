import type { AutoApprovalSettings } from "@shared/AutoApprovalSettings"
import { useCallback } from "react"
import { updateAutoApproveSettings } from "@/components/chat/auto-approve-menu/AutoApproveSettingsAPI"
import { ActionMetadata } from "@/components/chat/auto-approve-menu/types"
import { useExtensionState } from "@/context/ExtensionStateContext"

export function useAutoApproveActions(saveSettings = updateAutoApproveSettings) {
    const { autoApprovalSettings } = useExtensionState()

    // Check if action is enabled
    const isChecked = useCallback(
        (action: ActionMetadata): boolean => {
            switch (action.id) {
                case "enableNotifications":
                    return autoApprovalSettings.enableNotifications
                default:
                    return autoApprovalSettings.actions[action.id] ?? false
            }
        },
        [autoApprovalSettings],
    )

    // Update notifications setting
    const updateNotifications = useCallback(
        async (action: ActionMetadata, checked: boolean) => {
            if (action.id === "enableNotifications") {
                await saveSettings({
                    version: (autoApprovalSettings.version ?? 1) + 1,
                    enableNotifications: checked,
                })
            }
        },
        [autoApprovalSettings, saveSettings],
    )

    // Update action state
    const updateAction = useCallback(
        async (action: ActionMetadata, value: boolean) => {
            const actionId = action.id
            const subActionId = action.subAction?.id

            if (actionId === "enableNotifications" || subActionId === "enableNotifications") {
                await updateNotifications(action, value)
                return
            }

            const actionPatch: Partial<AutoApprovalSettings["actions"]> = {
                [actionId]: value,
            }

            if (value === false && subActionId) {
                actionPatch[subActionId] = false
            }

            if (value === true && action.parentActionId) {
                actionPatch[action.parentActionId] = true
            }

            await saveSettings({
                version: (autoApprovalSettings.version ?? 1) + 1,
                actions: actionPatch,
            })
        },
        [autoApprovalSettings, saveSettings, updateNotifications],
    )

    return {
        isChecked,
        updateAction,
        updateNotifications,
    }
}
