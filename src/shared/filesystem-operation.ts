import type { FilesystemApprovalAction } from "./AutoApprovalSettings"

export type FilesystemEntryKind = "file" | "directory" | "link"

export interface FilesystemOperationPresentation {
    readonly operation: FilesystemApprovalAction
    /** Requested constraint while pending; reviewed root kind on results. Older rows omit it. */
    readonly entryKind?: FilesystemEntryKind
    /** The previous destination was actually removed, not just authorized for overwrite. */
    readonly removedDestination?: FilesystemEntryKind
    readonly failureCode?: string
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
