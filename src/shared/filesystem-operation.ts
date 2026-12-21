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
    /** The model's risk assessment, absent on older rows. Not an approval decision. */
    readonly isSafe?: boolean
    readonly status: "pending" | "running" | "completed" | "failed" | "partial" | "cancelled" | "skipped" | "interrupted"
    readonly counts?: {
        readonly created: number
        readonly removed: number
        readonly modified: number
        readonly failed: number
        readonly pending: number
    }
}
