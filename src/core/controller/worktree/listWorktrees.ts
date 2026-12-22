import { WorktreeList, WorktreeListRequest } from "@shared/proto/dline/worktree"
import { getGitRootPath, listWorktrees as listWorktreesUtil } from "@utils/git-worktree"
import { arePathsEqual, getWorkspacePath } from "@utils/path"
import { HostProvider } from "@/hosts/host-provider"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."

/**
 * Lists the worktrees of one workspace root, or of the active workspace when no root is named.
 * @param controller The controller instance
 * @param request Optional workspace root to inspect
 * @returns WorktreeList containing the worktrees of that workspace root
 */
export async function listWorktrees(_controller: Controller, request: WorktreeListRequest): Promise<WorktreeList> {
    const workspacePaths = (await HostProvider.workspace.getWorkspacePaths({})).paths
    const isMultiRoot = workspacePaths.length > 1
    const requestedRoot = request.rootPath?.trim()

    let cwd: string
    if (requestedRoot) {
        // Only trust roots published by the active workspace.
        const matched = workspacePaths.find((root) => arePathsEqual(root, requestedRoot))
        if (!matched) {
            return WorktreeList.create({
                worktrees: [],
                isGitRepo: false,
                isMultiRoot,
                isSubfolder: false,
                gitRootPath: "",
                error: "Unknown workspace root",
            })
        }
        cwd = matched
    } else {
        // A multi-root workspace has no single repository; a caller that shows one root must name it.
        if (isMultiRoot) {
            return WorktreeList.create({
                worktrees: [],
                isGitRepo: false,
                isMultiRoot: true,
                isSubfolder: false,
                gitRootPath: "",
                error: "",
            })
        }
        const resolved = await getWorkspacePath()
        if (!resolved) {
            return WorktreeList.create({
                worktrees: [],
                isGitRepo: false,
                isMultiRoot: false,
                isSubfolder: false,
                gitRootPath: "",
                error: "No workspace folder open",
            })
        }
        cwd = resolved
    }

    // Check if workspace is a subfolder of a git repo (not at repo root)
    const gitRootPath = await getGitRootPath(cwd)
    const isSubfolder = gitRootPath !== null && !arePathsEqual(cwd, gitRootPath)

    // The worktrees view reports a subfolder instead of listing the repository it belongs to.
    // A caller that named its root still gets that root's worktrees for its own picker.
    if (isSubfolder && !requestedRoot) {
        return WorktreeList.create({
            worktrees: [],
            isGitRepo: true,
            isMultiRoot: false,
            isSubfolder: true,
            gitRootPath: gitRootPath || "",
            error: "",
        })
    }

    try {
        const result = await listWorktreesUtil(cwd)

        return WorktreeList.create({
            worktrees: result.worktrees.map((wt) => ({
                path: wt.path,
                branch: wt.branch,
                commitHash: wt.commitHash,
                isCurrent: wt.isCurrent,
                isBare: wt.isBare,
                isDetached: wt.isDetached,
                isLocked: wt.isLocked,
                lockReason: wt.lockReason,
            })),
            isGitRepo: result.isGitRepo,
            isMultiRoot,
            isSubfolder,
            gitRootPath: gitRootPath || "",
            error: result.error || "",
        })
    } catch (error) {
        Logger.error(`Error listing worktrees: ${JSON.stringify(error)}`)
        return WorktreeList.create({
            worktrees: [],
            isGitRepo: false,
            isMultiRoot,
            isSubfolder: false,
            gitRootPath: "",
            error: error instanceof Error ? error.message : String(error),
        })
    }
}
