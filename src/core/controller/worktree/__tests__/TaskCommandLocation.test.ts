import path from "node:path"
import { TaskCommandDirectory } from "@core/task/session/TaskCommandDirectory"
import { CommandDirectoryRequest } from "@shared/proto/dline/worktree"
import { listWorktrees } from "@utils/git-worktree"
import { describe, expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { commandDirectory } from "../commandDirectory"

vi.mock("@utils/git-worktree", () => ({ listWorktrees: vi.fn() }))
vi.mock("@/services/feature-flags", () => ({ featureFlagsService: { getWorktreesEnabled: () => true } }))

const root = process.cwd()
const target = path.join(root, "webview-ui")
const other = path.join(root, "src")
const identity = { taskId: "task", taskInstanceId: "opening" }
const entry = {
    path: target,
    branch: "feature",
    commitHash: "123",
    isCurrent: false,
    isBare: false,
    isDetached: false,
    isLocked: false,
}

function fixture() {
    const directory = new TaskCommandDirectory(root)
    const session = { ...identity, writable: true, owners: { commandDirectory: directory } }
    const post = vi.fn(async () => undefined)
    const host = {
        task: session,
        isUiAttached: () => true,
        stateManager: { getGlobalSettingsKey: () => true },
        getWorkspaceManager: () => ({ getRoots: () => [{ path: root }, { path: other }] }),
        postStateToWebview: post,
    }
    const send = (request: Partial<CommandDirectoryRequest>) => {
        const input = CommandDirectoryRequest.create({ ...identity, rootPath: root, ...request })
        return commandDirectory(
            host as unknown as Controller,
            CommandDirectoryRequest.decode(CommandDirectoryRequest.encode(input).finish()),
        )
    }
    vi.mocked(listWorktrees)
        .mockReset()
        .mockResolvedValue({
            isGitRepo: true,
            worktrees: [{ ...entry, path: root, isCurrent: true }, { ...entry, path: other, isBare: true }, entry],
        })
    return { directory, host, post, send }
}

describe("command location for a writable opening", () => {
    it("round-trips presence, lists only linked trees and rechecks membership when selecting", async () => {
        const { directory, host, post, send } = fixture()
        expect((await send({})).linked.map((tree) => tree.path)).toEqual([target])
        expect(directory.path).toBe(root)
        expect((await send({ selectPath: "" })).error).toBeTruthy()
        expect((await send({ selectPath: target })).error).toBe("")
        expect(directory.location).toEqual({ rootPath: root, worktree: { path: target, branch: "feature", commit: "123" } })
        vi.mocked(listWorktrees).mockResolvedValue({ isGitRepo: true, worktrees: [] })
        expect((await send({ selectPath: target })).error).toBeTruthy()
        expect(post).toHaveBeenCalledTimes(1)
        host.stateManager.getGlobalSettingsKey = () => false
        directory.disableWorktrees()
        expect(directory.path).toBe(root)
        expect((await send({ selectPath: target })).error).toBeTruthy()
        expect((await send({ rootPath: other, selectPath: other })).error).toBe("")
        expect(directory.path).toBe(other)
        expect(new TaskCommandDirectory(root).path).toBe(root)
    })

    it("rejects forged roots, read-only sessions and stale requests without discovery", async () => {
        const { directory, host, send } = fixture()
        expect((await send({ rootPath: target })).error).toBeTruthy()
        expect((await send({ taskInstanceId: "other" })).error).toBeTruthy()
        host.task.writable = false
        expect((await send({ selectPath: target })).error).toBeTruthy()
        expect(listWorktrees).not.toHaveBeenCalled()
        expect(directory.path).toBe(root)
    })

    it("cannot commit a slow selection over a newer choice or into a reopened task", async () => {
        for (const reopen of [true, false]) {
            const { directory, host, send } = fixture()
            let release!: () => void
            const ready = new Promise<void>((resolve) => {
                release = resolve
            })
            vi.mocked(listWorktrees).mockImplementationOnce(async () => {
                await ready
                return { isGitRepo: true, worktrees: [entry] }
            })
            const pending = send({ selectPath: target })
            if (reopen) host.task = { ...host.task, taskInstanceId: "reopened" }
            else await send({ rootPath: other, selectPath: other })
            release()
            expect((await pending).error).toBeTruthy()
            expect(directory.path).toBe(reopen ? root : other)
        }
    })
})
