import type { AutoApprovalSettings } from "@shared/AutoApprovalSettings"

type ActionId = keyof AutoApprovalSettings["actions"]

export interface ActionMetadata {
    id: ActionId | "enableNotifications"
    label: string
    shortName: string
    icon: string
    subAction?: ActionMetadata
    sub?: boolean
    parentActionId?: ActionId
}
