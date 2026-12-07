import { parseFileUri, splitFileLineSuffix } from "@shared/file-link"
import * as path from "path"
import { parseWorkspaceInlinePath } from "./utils/parseWorkspaceInlinePath"
import { WorkspacePathAdapter } from "./WorkspacePathAdapter"
import { workspaceResolver } from "./WorkspaceResolver"
import type { WorkspaceRootManager } from "./WorkspaceRootManager"

/** A file link from chat, resolved to the file it names. */
export interface WorkspaceLinkTarget {
    absolutePath: string
    /** Line from a trailing `:<line>` suffix, passed to the editor unchanged. */
    line?: number
}

export interface WorkspaceLinkContext {
    /** Primary workspace root. Links without a workspace hint resolve against it. */
    cwd: string
    /**
     * Roots that a `@<workspace>:` hint is matched against. Without a manager the
     * hint is dropped and the path resolves against `cwd`.
     */
    workspaceManager?: WorkspaceRootManager
}

const TRACE_CONTEXT = "resolveWorkspaceLinkTarget"

/**
 * Resolves a file link rendered in chat to an absolute path and optional line.
 *
 * Links support `file://` URIs, workspace-relative paths, absolute paths, and
 * multi-root `@<workspace>:<path>` hints, optionally followed by `:<line>`,
 * `:<line>:<col>`, or `#L<line>` / `#L<start>-L<end>` fragments. The workspace
 * hint is parsed before the line suffix so its separator is never read as a
 * line delimiter. A hinted path is resolved with the same root matching the
 * tools use, so the link opens the file the tool actually touched; an unknown
 * hint falls back to the primary root, as it does for tools.
 */
export function resolveWorkspaceLinkTarget(link: string, context: WorkspaceLinkContext): WorkspaceLinkTarget {
    const fileUri = parseFileUri(link)
    if (fileUri) {
        return { absolutePath: path.resolve(fileUri.path), line: fileUri.line }
    }

    const { workspaceHint, relPath } = parseWorkspaceInlinePath(link)
    const { path: filePath, line } = splitFileLineSuffix(relPath)

    if (!workspaceHint) {
        const absolutePath = workspaceResolver.resolveWorkspacePath(context.cwd, filePath, TRACE_CONTEXT) as string
        return { absolutePath, line }
    }

    const adapter = new WorkspacePathAdapter({
        cwd: context.cwd,
        isMultiRootEnabled: true,
        workspaceManager: context.workspaceManager,
    })
    return { absolutePath: adapter.resolvePath(filePath, workspaceHint), line }
}
