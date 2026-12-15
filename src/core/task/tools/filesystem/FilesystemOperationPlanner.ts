import path from "node:path"
import { CanonicalPathBoundary, isPathInsideRoot } from "@core/workspace/CanonicalPathBoundary"
import {
    checkPermission,
    type EntryPath,
    entryKind,
    errnoCode,
    FilesystemReviewError,
    FilesystemTreeReview,
    samePath,
    statEntry,
} from "./FilesystemTree"
import type {
    FilesystemAccess,
    FilesystemErrorCode,
    FilesystemOperationError,
    FilesystemOperationRequest,
    FilesystemPermission,
    FilesystemPlanResult,
    FilesystemScope,
} from "./types"

function rejected(path: string, code: FilesystemErrorCode): FilesystemOperationError {
    return { status: "error", path, code }
}

function sourceAccess(operation: FilesystemOperationRequest["operation"]): FilesystemAccess[] {
    if (operation === "copy") return ["read"]
    return operation === "move" ? ["read", "write"] : ["write"]
}

async function missingParents(target: string): Promise<string[] | undefined> {
    const missing: string[] = []
    let parent = path.dirname(target)
    for (;;) {
        const entry = await statEntry(parent)
        if (entry) return entry.isDirectory() ? missing.reverse() : undefined
        missing.push(parent)
        const above = path.dirname(parent)
        if (above === parent) return undefined
        parent = above
    }
}

export interface FilesystemReviewOptions {
    readonly allow?: FilesystemPermission
    readonly signal?: AbortSignal
}

/** Plans entry operations after approval. Canonicalize parents, not a link being manipulated. */
export class FilesystemOperationPlanner {
    constructor(private readonly boundary = new CanonicalPathBoundary()) {}

    async plan(
        request: FilesystemOperationRequest,
        approvedScope: FilesystemScope,
        roots: readonly string[],
        { allow, signal }: FilesystemReviewOptions = {},
    ): Promise<FilesystemPlanResult> {
        const inputs = "destinationPath" in request ? [request.path, request.destinationPath] : [request.path]
        if (inputs.some((value) => !path.isAbsolute(value) || !path.basename(value))) {
            return rejected(request.path, "type_mismatch")
        }
        try {
            signal?.throwIfAborted()
            const boundary = await this.boundary.review({ targets: inputs, roots, preserveLeaf: true })
            if (boundary.outcome !== "confirmed") return rejected(request.path, "canonicalization_failed")
            const targets = boundary.canonicalTargets
            for (const target of targets) {
                if (boundary.canonicalRoots.some((root) => samePath(target, root))) return rejected(target, "type_mismatch")
                if (approvedScope === "workspace" && !boundary.canonicalRoots.some((root) => isPathInsideRoot(target, root))) {
                    return rejected(target, "scope_widened")
                }
            }
            const [source, destination] = targets
            const sourcePath: EntryPath = { canonical: source, lexical: inputs[0] }
            const destPath: EntryPath | undefined = destination ? { canonical: destination, lexical: inputs[1] } : undefined
            if (destination && samePath(source, destination)) return rejected(destination, "same_path")
            if (destination && isPathInsideRoot(destination, source)) return rejected(destination, "destination_inside_source")
            if (destination && isPathInsideRoot(source, destination)) return rejected(destination, "destination_contains_source")

            const sourceStats = await statEntry(source)
            const sourceKind = sourceStats && entryKind(sourceStats)
            if (sourceStats && !sourceKind) return rejected(source, "type_mismatch")
            if (request.operation === "create") {
                await checkPermission(allow, sourcePath, request.entryType, ["write"])
                if (sourceKind && !(request.entryType === "file" && sourceKind === "file" && request.overwrite)) {
                    return rejected(source, "target_exists")
                }
                // Truncation also mutates every hard link to the inode, even outside the approved tree.
                if (sourceStats && sourceStats.nlink !== 1n) return rejected(source, "shared_file")
            } else {
                if (!sourceKind) return rejected(source, "source_missing")
                if (request.entryType && request.entryType !== sourceKind) return rejected(source, "type_mismatch")
                if (sourceKind === "directory" && !request.recursive && request.operation === "copy") {
                    return rejected(source, "recursive_required")
                }
            }
            const destStats = destination ? await statEntry(destination) : undefined
            const destKind = destStats && entryKind(destStats)
            if (destination && "destinationPath" in request && destStats) {
                if (!destKind) return rejected(destination, "type_mismatch")
                if (!request.overwrite) return rejected(destination, "target_exists")
                if (destKind === "directory" && !request.recursive) return rejected(destination, "recursive_required")
            }
            const output = request.operation === "delete" ? undefined : (destPath ?? sourcePath)
            const parents = output ? await missingParents(output.canonical) : []
            if (!parents || (parents.length > 0 && !("createParents" in request && request.createParents))) {
                return rejected(output?.canonical ?? source, "parent_missing")
            }
            let lexicalParent = output?.lexical ?? source
            for (const parent of [...parents].reverse()) {
                lexicalParent = path.dirname(lexicalParent)
                await checkPermission(allow, { canonical: parent, lexical: lexicalParent }, "directory", ["write"])
            }
            const tree = new FilesystemTreeReview(allow, signal)
            const sourceTree =
                sourceStats && (await tree.read(sourcePath, sourceStats, sourceAccess(request.operation), destPath))
            if (request.operation === "delete" && !request.recursive && sourceTree?.children.length) {
                return rejected(source, "not_empty")
            }
            const destTree = destPath && destStats && (await tree.read(destPath, destStats, ["write"]))
            return {
                status: "ready",
                plan: Object.freeze({
                    request: Object.freeze({ ...request }),
                    source: sourceTree,
                    destination: destTree,
                    targets: Object.freeze(targets),
                    approvedScope,
                    roots: Object.freeze([...roots]),
                    canonicalRoots: Object.freeze([...boundary.canonicalRoots]),
                    missingParents: Object.freeze(parents),
                }),
            }
        } catch (error) {
            signal?.throwIfAborted()
            if (error instanceof FilesystemReviewError) return rejected(error.path, error.code)
            return rejected(request.path, errnoCode(error) === "ENOTDIR" ? "parent_missing" : "canonicalization_failed")
        }
    }
}
