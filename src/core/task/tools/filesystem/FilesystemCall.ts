import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import type { FilesystemOperationRequest, FilesystemScope } from "./types"

interface FilesystemCall {
    readonly request: FilesystemOperationRequest
    readonly declaredScope: FilesystemScope
    readonly isSafe: boolean
    readonly requiresApproval: boolean
    readonly destructive: boolean
}

export interface ApprovedFilesystemCall {
    readonly request: FilesystemOperationRequest
    readonly scope: FilesystemScope
    readonly roots: readonly string[]
    readonly canonicalRoots: readonly string[]
    readonly targets: readonly string[]
    readonly presentation: FilesystemOperationPresentation
}

function pathParam(value: unknown): value is string {
    return typeof value === "string" && value.trim().length > 0 && !value.includes("\0")
}

function booleanParam(value: unknown): boolean | undefined | null {
    if (value === undefined) return undefined
    if (value === true || value === "true") return true
    if (value === false || value === "false") return false
    return null
}

/** Interpret the same finalized parameters for approval and execution, without resolving any filesystem entry. */
export function parseFilesystemCall(params: Record<string, unknown>): FilesystemCall | { readonly invalid: string } {
    const { operation, path, destination_path, entry_type, access, scope } = params
    if (operation !== "create" && operation !== "delete" && operation !== "copy" && operation !== "move") {
        return { invalid: "operation" }
    }
    if (!pathParam(path)) return { invalid: "path" }
    if (access !== "read" && access !== "write") return { invalid: "access" }
    if (scope !== "workspace" && scope !== "external") return { invalid: "scope" }
    if (entry_type !== undefined && entry_type !== "file" && entry_type !== "directory") return { invalid: "entry_type" }

    const isSafe = booleanParam(params.is_safe)
    const requiresApproval = booleanParam(params.requires_approval)
    const recursive = booleanParam(params.recursive)
    const overwrite = booleanParam(params.overwrite)
    const createParents = booleanParam(params.create_parents)
    if (typeof isSafe !== "boolean") return { invalid: "is_safe" }
    if (typeof requiresApproval !== "boolean") return { invalid: "requires_approval" }
    if (recursive === null) return { invalid: "recursive" }
    if (overwrite === null) return { invalid: "overwrite" }
    if (createParents === null) return { invalid: "create_parents" }
    const facts: Omit<FilesystemCall, "request"> = {
        declaredScope: scope,
        isSafe,
        requiresApproval,
        destructive: operation === "delete" || operation === "move" || overwrite === true,
    }

    if (operation === "copy" || operation === "move") {
        if (!pathParam(destination_path)) return { invalid: "destination_path" }
        return {
            ...facts,
            request: {
                operation,
                path,
                destinationPath: destination_path,
                entryType: entry_type,
                overwrite,
                createParents,
                recursive,
            },
        }
    }
    if (destination_path !== undefined) return { invalid: "destination_path" }
    if (operation === "create") {
        if (entry_type === undefined) return { invalid: "entry_type" }
        if (recursive === true) return { invalid: "recursive" }
        return { ...facts, request: { operation, path, entryType: entry_type, overwrite, createParents } }
    }
    if (overwrite === true) return { invalid: "overwrite" }
    if (createParents === true) return { invalid: "create_parents" }
    return { ...facts, request: { operation, path, entryType: entry_type, recursive } }
}

export function filesystemPaths(request: FilesystemOperationRequest): string[] {
    return "destinationPath" in request ? [request.path, request.destinationPath] : [request.path]
}
