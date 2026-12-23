import { realpath, stat } from "node:fs/promises"
import path from "node:path"
import type { WorktreeLocation } from "@shared/multi-root/types"
import { type CommandDirectoryRequest, CommandDirectoryResponse, Worktree } from "@shared/proto/dline/worktree"
import { listWorktrees } from "@utils/git-worktree"
import { arePathsEqual } from "@utils/path"
import { featureFlagsService } from "@/services/feature-flags"
import type { Controller } from ".."

function unavailable() {
    return CommandDirectoryResponse.create({ error: "Command directory unavailable for this task opening." })
}

/** Only trust paths published by the active workspace and its own Git worktree list. */
export async function commandDirectory(
    controller: Controller,
    request: CommandDirectoryRequest,
): Promise<CommandDirectoryResponse> {
    const session = controller.task
    const { taskId, taskInstanceId, rootPath, selectPath } = request
    if (!session || !taskId || !taskInstanceId || session.taskId !== taskId || session.taskInstanceId !== taskInstanceId) {
        return unavailable()
    }
    const listOnly = selectPath === undefined
    const needsGit = listOnly || selectPath !== rootPath
    const current = () =>
        controller.isUiAttached() &&
        controller.task === session &&
        session.writable &&
        controller
            .getWorkspaceManager()
            ?.getRoots()
            .some((root) => root.path === rootPath) &&
        (!needsGit ||
            (controller.stateManager.getGlobalSettingsKey("worktreesEnabled") && featureFlagsService.getWorktreesEnabled()))
    if (!current()) return unavailable()
    const commit = listOnly ? undefined : session.owners.commandDirectory.beginSelection()
    let worktree: WorktreeLocation | undefined
    if (needsGit) {
        const result = await listWorktrees(rootPath)
        if (!current() || result.error || !result.isGitRepo) return unavailable()
        const linked = result.worktrees.filter(
            (tree) => !tree.isCurrent && !tree.isBare && path.isAbsolute(tree.path) && !arePathsEqual(tree.path, rootPath),
        )
        if (listOnly) return CommandDirectoryResponse.create({ linked: linked.map((tree) => Worktree.create(tree)) })
        const target = linked.find((tree) => tree.path === selectPath)
        if (!target) return unavailable()
        worktree = { path: target.path, branch: target.branch, commit: target.commitHash }
    }
    const directory = worktree?.path ?? rootPath
    try {
        if (!(await stat(directory)).isDirectory()) return unavailable()
        if (worktree && !arePathsEqual(await realpath(directory), directory)) return unavailable()
    } catch {
        return unavailable()
    }
    if (!current() || !commit?.({ rootPath, worktree })) return unavailable()
    // The choice is durable before the surface reports it as committed.
    await controller.stateManager.flushTaskSettings(taskId)
    await controller.postStateToWebview({ immediate: true })
    return CommandDirectoryResponse.create({})
}
