import { hasWorkspaceHint, resolveWorkspaceLinkTarget, type WorkspaceLinkTarget } from "@core/workspace"
import { normalizeWorkspaceRelativeInputPath } from "@core/workspace/utils/normalizeWorkspaceRelativeInputPath"
import { parseAbsoluteLocalLink } from "@shared/file-link"
import { getWorkspacePath } from "@utils/path"
import * as path from "path"
import type { Controller } from ".."

/**
 * Resolves a file link from chat against the open workspace, or directly when
 * the link already names a local absolute path or `file://` URI.
 *
 * Only a `@<workspace>:` hinted link consults the workspace manager. Unhinted
 * links keep resolving against the primary root, and inline-code existence
 * checks run for every path-like token, so they must not trigger root detection.
 *
 * @returns undefined when no workspace is open and the link is relative.
 */
export async function resolveWorkspaceLink(controller: Controller, link: string): Promise<WorkspaceLinkTarget | undefined> {
    const cwd = await getWorkspacePath()
    if (!cwd) {
        if (hasWorkspaceHint(link)) {
            return undefined
        }
        const absoluteLink = parseAbsoluteLocalLink(link)
        if (!absoluteLink) {
            return undefined
        }
        const normalized = normalizeWorkspaceRelativeInputPath(absoluteLink.path)
        if (!path.isAbsolute(normalized)) {
            return undefined
        }
        return { absolutePath: path.resolve(normalized), line: absoluteLink.line }
    }
    const workspaceManager = hasWorkspaceHint(link) ? await controller.ensureWorkspaceManager() : undefined
    return resolveWorkspaceLinkTarget(link, { cwd, workspaceManager })
}
