import path from "node:path"
import { WorktreeListRequest } from "@shared/proto/dline/worktree"
import { getGitRootPath, listWorktrees as listWorktreesUtil } from "@utils/git-worktree"
import { getWorkspacePath } from "@utils/path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { listWorktrees } from "../listWorktrees"

const host = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock("@/hosts/host-provider", () => ({
    HostProvider: { workspace: { getWorkspacePaths: async () => ({ paths: host.paths }) } },
}))
vi.mock("@utils/git-worktree", () => ({ getGitRootPath: vi.fn(), listWorktrees: vi.fn() }))
vi.mock("@utils/path", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@utils/path")>()
    return { ...actual, getWorkspacePath: vi.fn() }
})

const first = path.resolve("workspace-a")
const second = path.resolve("workspace-b")
const linked = path.resolve("linked")

function tree(pathName: string, isCurrent: boolean) {
    return { path: pathName, branch: "main", commitHash: "abc", isCurrent, isBare: false, isDetached: false, isLocked: false }
}

function read(rootPath = "") {
    return listWorktrees({} as Controller, WorktreeListRequest.create({ rootPath }))
}

describe("listWorktrees workspace root selection", () => {
    beforeEach(() => {
        host.paths = [first, second]
        vi.mocked(getGitRootPath).mockReset()
        vi.mocked(listWorktreesUtil).mockReset()
        vi.mocked(getWorkspacePath).mockReset()
    })

    it("lists each named root of a multi-root workspace and refuses an unknown one", async () => {
        vi.mocked(getGitRootPath).mockImplementation(async (cwd) => cwd)
        vi.mocked(listWorktreesUtil).mockImplementation(async (cwd) => ({
            isGitRepo: true,
            worktrees: [tree(cwd, true)],
        }))
        vi.mocked(getWorkspacePath).mockResolvedValue(first)

        const firstList = await read(first)
        expect(firstList.error).toBe("")
        expect(firstList.isMultiRoot).toBe(true)
        expect(firstList.isGitRepo).toBe(true)
        expect(firstList.worktrees.map((entry) => entry.path)).toEqual([first])
        expect(listWorktreesUtil).toHaveBeenLastCalledWith(first)

        const secondList = await read(second)
        expect(secondList.worktrees.map((entry) => entry.path)).toEqual([second])
        expect(listWorktreesUtil).toHaveBeenLastCalledWith(second)

        const unknown = await read(linked)
        expect(unknown.error).toBeTruthy()
        expect(unknown.worktrees).toEqual([])

        const unnamed = await read("")
        expect(unnamed.isMultiRoot).toBe(true)
        expect(unnamed.error).toBe("")
        expect(unnamed.worktrees).toEqual([])
        expect(getWorkspacePath).not.toHaveBeenCalled()
        expect(listWorktreesUtil).toHaveBeenCalledTimes(2)
    })

    it("reports a subfolder for the unnamed view but lists its repository for a named root", async () => {
        host.paths = [first]
        vi.mocked(getGitRootPath).mockResolvedValue(second)
        vi.mocked(listWorktreesUtil).mockResolvedValue({
            isGitRepo: true,
            worktrees: [tree(second, true), tree(linked, false)],
        })
        vi.mocked(getWorkspacePath).mockResolvedValue(first)

        const unnamed = await read("")
        expect(unnamed.isSubfolder).toBe(true)
        expect(unnamed.worktrees).toEqual([])
        expect(listWorktreesUtil).not.toHaveBeenCalled()

        const named = await read(first)
        expect(named.isSubfolder).toBe(true)
        expect(named.worktrees.map((entry) => entry.path)).toEqual([second, linked])
        expect(listWorktreesUtil).toHaveBeenCalledWith(first)
    })
})
