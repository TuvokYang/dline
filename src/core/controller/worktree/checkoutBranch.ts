import { CheckoutBranchRequest, WorktreeResult } from "@shared/proto/dline/worktree"
import simpleGit from "simple-git"
import { Controller } from ".."
import { resolveWorktreeRoot } from "./worktreeRoot"

/**
 * Checks out a branch in the current worktree (git checkout)
 * @param controller The controller instance
 * @param request The checkout branch request containing the branch name
 * @returns WorktreeResult indicating success or failure
 */
export async function checkoutBranch(_controller: Controller, request: CheckoutBranchRequest): Promise<WorktreeResult> {
    const cwd = await resolveWorktreeRoot(request.rootPath)
    if (!cwd) {
        return WorktreeResult.create({
            success: false,
            message: "No workspace folder found",
        })
    }

    const { branch } = request

    if (!branch) {
        return WorktreeResult.create({
            success: false,
            message: "Branch name is required",
        })
    }

    try {
        const git = simpleGit(cwd)
        await git.checkout(branch)

        return WorktreeResult.create({
            success: true,
            message: `Switched to branch '${branch}'`,
        })
    } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error)
        return WorktreeResult.create({
            success: false,
            message: `Failed to checkout branch: ${errorMessage}`,
        })
    }
}
