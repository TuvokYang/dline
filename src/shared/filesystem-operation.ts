import type { FilesystemApprovalAction } from "./AutoApprovalSettings"

export interface FilesystemOperationPresentation {
    readonly operation: FilesystemApprovalAction
    readonly source: string
    readonly destination?: string
    readonly scope: "workspace" | "external"
    readonly recursive: boolean
    readonly overwrite: boolean
    readonly destructive: boolean
    readonly status: "pending" | "completed" | "failed" | "partial" | "cancelled"
    readonly counts?: {
        readonly created: number
        readonly removed: number
        readonly modified: number
        readonly failed: number
        readonly pending: number
    }
}
