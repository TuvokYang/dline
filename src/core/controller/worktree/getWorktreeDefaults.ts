import { WorktreeDefaults, WorktreeRootRequest } from "@shared/proto/dline/worktree"
import path from "path"
import { getDocumentsPath } from "@/core/storage/disk"
import { Controller } from ".."
import { resolveWorktreeRoot } from "./worktreeRoot"

/**
 * Generates a random suffix for worktree names
 * Returns a 5-character alphanumeric string
 */
function generateRandomSuffix(): string {
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789"
    let result = ""
    for (let i = 0; i < 5; i++) {
        result += chars.charAt(Math.floor(Math.random() * chars.length))
    }
    return result
}

/**
 * Gets suggested defaults for creating a new worktree
 * @param controller The controller instance
 * @param request Empty request
 * @returns WorktreeDefaults with suggested branch name and path
 */
export async function getWorktreeDefaults(_controller: Controller, request: WorktreeRootRequest): Promise<WorktreeDefaults> {
    const suffix = generateRandomSuffix()

    // Generate suggested branch name
    const suggestedBranch = `worktree/cline-${suffix}`

    // Generate suggested path in Documents/Cline/Worktrees/<project-name>-<suffix>
    const documentsPath = await getDocumentsPath()
    const cwd = await resolveWorktreeRoot(request.rootPath)

    // Get project name from workspace path
    let projectName = "project"
    if (cwd) {
        projectName = path.basename(cwd)
    }

    const suggestedPath = path.join(documentsPath, "Cline", "Worktrees", `${projectName}-${suffix}`)

    return WorktreeDefaults.create({
        suggestedBranch,
        suggestedPath,
    })
}
