import fs, { type FileHandle, open, stat } from "node:fs/promises"
import { IgnoreController } from "@core/ignore/IgnoreController"
import { CanonicalPathBoundary, isPathInsideRoot, resolveWorkspacePath, type WorkspaceRootManager } from "@core/workspace"
import { FILE_BYTES, hashText, isPreviewPath, PreviewError, videoFormat } from "./PreviewData"

export const VIDEO_BYTES = 1_000_000_000

export interface PreviewWorkspace {
    readonly cwd: string
    readonly isMultiRootEnabled?: boolean
    readonly workspaceManager?: WorkspaceRootManager
    canRead(file: string): boolean
}

export interface PreviewSource {
    readonly handle: FileHandle
    readonly size: number
    readonly targetHash: string
    checkAccess(): void
}

function checkSize(size: number, limit: number) {
    if (!size) throw new PreviewError("invalid_input", "Preview requires a non-empty file.")
    if (size > limit) throw new PreviewError("file_too_large", "Preview file exceeds the size limit.")
}

function denied(): never {
    throw new PreviewError("path_denied", "The preview source is not available for reading.")
}

/** Recheck the approved location on every open. The consumer only receives an identity-checked handle. */
export async function withPreviewFile<T>(
    workspace: PreviewWorkspace,
    file: string,
    signal: AbortSignal,
    consume: (source: PreviewSource) => Promise<T>,
    options: { beforeRead?: () => Promise<unknown>; targetHash?: string } = {},
): Promise<T> {
    signal.throwIfAborted()
    if (!isPreviewPath(file)) denied()
    const resolved = resolveWorkspacePath(workspace, file, "preview")
    const target = typeof resolved === "string" ? resolved : resolved.absolutePath
    const roots = workspace.isMultiRootEnabled ? workspace.workspaceManager?.getRoots().map((root) => root.path) : undefined
    const allowedRoots = roots?.length ? roots : [workspace.cwd]
    if (!allowedRoots.some((root) => isPathInsideRoot(target, root)) || !workspace.canRead(target)) denied()
    await options.beforeRead?.()
    signal.throwIfAborted()
    const boundary = await new CanonicalPathBoundary().review({ targets: [target], roots: allowedRoots })
    if (boundary.outcome !== "confirmed" || boundary.isExternal) denied()
    const [canonical] = boundary.canonicalTargets
    const targetHash = hashText(JSON.stringify([target, canonical]))
    if ((options.targetHash !== undefined && options.targetHash !== targetHash) || !workspace.canRead(canonical)) denied()
    // The primary ignore controller treats paths in other roots as outside its scope.
    const secondary = allowedRoots.filter(
        (root) => root !== workspace.cwd && (isPathInsideRoot(target, root) || isPathInsideRoot(canonical, root)),
    )
    const rules = await Promise.all(secondary.map((root) => IgnoreController.loadSnapshot(root)))
    const checkAccess = () => {
        signal.throwIfAborted()
        if (!workspace.canRead(target) || !workspace.canRead(canonical)) denied()
        if (rules.some((rule) => !rule.validateAccess(target) || !rule.validateAccess(canonical))) denied()
    }
    checkAccess()
    const limit = videoFormat(file) ? VIDEO_BYTES : FILE_BYTES
    const source = await openSource(canonical, limit, signal)
    try {
        const current = await source.handle.stat()
        if (!current.isFile() || current.dev !== source.metadata.dev || current.ino !== source.metadata.ino) denied()
        checkSize(current.size, limit)
        // The parent or leaf may have been redirected between boundary review and open.
        if ((await fs.realpath(target)) !== canonical) denied()
        const latest = await stat(target)
        if (current.dev !== latest.dev || current.ino !== latest.ino) denied()
        checkAccess()
        return await consume({ handle: source.handle, size: current.size, targetHash, checkAccess })
    } finally {
        await source.handle.close()
    }
}

async function openSource(canonical: string, limit: number, signal: AbortSignal) {
    try {
        const metadata = await stat(canonical)
        if (!metadata.isFile()) denied()
        checkSize(metadata.size, limit)
        signal.throwIfAborted()
        return { metadata, handle: await open(canonical, "r") }
    } catch (error) {
        signal.throwIfAborted()
        const code = (error as NodeJS.ErrnoException).code
        if (code === "ENOENT" || code === "ENOTDIR") throw new PreviewError("path_missing", "Preview source path is missing.")
        if (code === "EACCES" || code === "EPERM") denied()
        throw error
    }
}
