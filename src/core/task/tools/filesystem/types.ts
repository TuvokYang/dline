import type { FilesystemEntryKind } from "@shared/filesystem-operation"
import type { FilesystemEntry } from "./FilesystemTree"

export type { FilesystemEntryKind }
export type FilesystemScope = "workspace" | "external"
export type FilesystemEntryType = Exclude<FilesystemEntryKind, "link">
export type FilesystemAccess = "read" | "write"
export type FilesystemPermission = (
    path: string,
    kind: FilesystemEntryKind,
    access: FilesystemAccess,
) => boolean | Promise<boolean>

interface OperationTarget {
    readonly path: string
    readonly entryType?: FilesystemEntryType
}

interface DestinationOptions {
    readonly overwrite?: boolean
    readonly createParents?: boolean
}

export type FilesystemOperationRequest = OperationTarget &
    (
        | ({ readonly operation: "create"; readonly entryType: FilesystemEntryType } & DestinationOptions)
        | { readonly operation: "delete"; readonly recursive?: boolean }
        | ({
              readonly operation: "copy" | "move"
              readonly destinationPath: string
              readonly recursive?: boolean
          } & DestinationOptions)
    )

export interface FilesystemOperationPlan {
    readonly request: FilesystemOperationRequest
    readonly source?: FilesystemEntry
    readonly destination?: FilesystemEntry
    readonly targets: readonly string[]
    readonly approvedScope: FilesystemScope
    readonly roots: readonly string[]
    readonly canonicalRoots: readonly string[]
    readonly missingParents: readonly string[]
}

export type FilesystemErrorCode =
    | "source_missing"
    | "delete_failed"
    | "target_exists"
    | "parent_missing"
    | "not_empty"
    | "type_mismatch"
    | "recursive_required"
    | "destination_inside_source"
    | "destination_contains_source"
    | "same_path"
    | "scope_widened"
    | "canonicalization_failed"
    | "target_changed"
    | "agentignore_denied"
    | "shared_file"
    | "link_kind_unverified"

export interface FilesystemOperationError {
    readonly status: "error"
    readonly path: string
    readonly code: FilesystemErrorCode
}

export type FilesystemPlanResult = { readonly status: "ready"; readonly plan: FilesystemOperationPlan } | FilesystemOperationError

export interface FilesystemChange {
    readonly path: string
    readonly kind: FilesystemEntryKind
    readonly effect: "created" | "removed" | "modified"
}

export type FilesystemPhase = "create" | "delete" | "copy" | "rename" | "verify" | "remove_source" | "cleanup"

export interface FilesystemFailure {
    readonly path: string
    readonly phase: FilesystemPhase
    readonly code: string
}

export type FilesystemOperationResult =
    | { readonly status: "completed" | "cancelled"; readonly changes: readonly FilesystemChange[] }
    | FilesystemOperationError
    | {
          readonly status: "partial"
          readonly changes: readonly FilesystemChange[]
          readonly failed: readonly FilesystemFailure[]
          readonly notExecuted: readonly string[]
      }
