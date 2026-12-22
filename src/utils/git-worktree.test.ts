import * as fs from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import simpleGit from "simple-git"
import { afterAll, beforeAll, describe, expect, it } from "vitest"
import { createWorktree, listWorktrees } from "./git-worktree"

function same(left: string, right: string): boolean {
    return path.resolve(left) === path.resolve(right)
}

describe("worktree listing", () => {
    let root: string
    let repo: string
    let linked: string
    let detached: string
    let subfolder: string

    beforeAll(async () => {
        root = await fs.mkdtemp(path.join(os.tmpdir(), "dline-worktree-"))
        repo = path.join(root, "repo")
        linked = path.join(root, "linked")
        detached = path.join(root, "detached")
        subfolder = path.join(repo, "nested")
        await fs.mkdir(subfolder, { recursive: true })
        const git = simpleGit(repo)
        await git.init()
        await git.addConfig("user.email", "test@example.com")
        await git.addConfig("user.name", "Test")
        await fs.writeFile(path.join(repo, "README.md"), "root\n")
        await git.add("README.md")
        await git.commit("init")
        const feature = await createWorktree(repo, linked, { branch: "feature/one", createNewBranch: true })
        expect(feature.success, feature.message).toBe(true)
        const head = await createWorktree(repo, detached)
        expect(head.success, head.message).toBe(true)
    }, 60_000)

    afterAll(async () => {
        await fs.rm(root, { recursive: true, force: true, maxRetries: 5 })
    })

    it("reports every worktree with the workspace root as current", async () => {
        const result = await listWorktrees(repo)
        expect(result.isGitRepo).toBe(true)
        const current = result.worktrees.find((worktree) => same(worktree.path, repo))
        expect(current).toMatchObject({ isCurrent: true, isDetached: false })
        expect(current?.branch).toBeTruthy()
        const feature = result.worktrees.find((worktree) => same(worktree.path, linked))
        expect(feature).toMatchObject({ isCurrent: false, isDetached: false, branch: "feature/one" })
        expect(feature?.commitHash).toMatch(/^[0-9a-f]{40}$/)
        const head = result.worktrees.find((worktree) => same(worktree.path, detached))
        expect(head).toMatchObject({ isCurrent: false, isDetached: true, branch: "" })
    })

    it("marks the linked worktree as current when the folder is that worktree", async () => {
        const result = await listWorktrees(linked)
        expect(result.worktrees.find((worktree) => same(worktree.path, linked))?.isCurrent).toBe(true)
        expect(result.worktrees.find((worktree) => same(worktree.path, repo))?.isCurrent).toBe(false)
    })

    it("finds the current worktree from a subfolder of the repository", async () => {
        const result = await listWorktrees(subfolder)
        expect(result.worktrees.find((worktree) => same(worktree.path, repo))?.isCurrent).toBe(true)
    })

    it("reports a folder outside any repository as not a git repository", async () => {
        const outside = path.join(root, "outside")
        await fs.mkdir(outside)
        const result = await listWorktrees(outside)
        expect(result.isGitRepo).toBe(false)
        expect(result.error).toBe("Not a git repository")
        expect(result.worktrees).toEqual([])
    })
})
