import { ChildProcess } from "node:child_process"
import fs from "fs/promises"
import * as os from "os"
import * as path from "path"
import simpleGit from "simple-git"
import { describe, expect, it, vi } from "vitest"
import { DefaultToolHandlerState } from "@/core/task/tools/state/ToolHandlerState"
import type { UiMessage, UiSay } from "@/shared/ExtensionMessage"

vi.unmock("@integrations/checkpoints")

import { GitOperations } from "../CheckpointGitOperations"
import { CheckpointMutexRegistry } from "../CheckpointMutexRegistry"
import CheckpointTracker from "../CheckpointTracker"
import { getShadowGitPath, hashWorkingDir } from "../CheckpointUtils"
import { type CheckpointRowFields, createTaskCheckpointManager } from "../index"
import { TaskFileTracker } from "../TaskFileTracker"
import { WorkspaceFileRegistry } from "../WorkspaceFileRegistry"

interface CheckpointSandbox {
    sandbox: string
    workspacePath: string
    documentsPath: string
    trackedFile: string
    staleFile: string
    missingFile: string
    previousDocumentsPath: string | undefined
}

/** Create one single-root user repository whose HEAD is unborn. */
async function createUnbornSandbox(): Promise<CheckpointSandbox> {
    const sandbox = await fs.mkdtemp(path.join(os.tmpdir(), "dline-unborn-tracked-"))
    const workspacePath = path.join(sandbox, "workspace")
    const documentsPath = path.join(sandbox, "documents")
    const trackedFile = path.join(workspacePath, "write_test.txt")
    const staleFile = path.join(workspacePath, "stale_test.txt")
    const missingFile = path.join(workspacePath, "missing_test.txt")
    const previousDocumentsPath = process.env.DLINE_DOCS_DIR
    process.env.DLINE_DOCS_DIR = documentsPath
    await fs.mkdir(workspacePath, { recursive: true })
    await fs.writeFile(trackedFile, "before checkpoint")
    await fs.writeFile(staleFile, "before deletion")
    await simpleGit(workspacePath).init()
    return {
        sandbox,
        workspacePath,
        documentsPath,
        trackedFile,
        staleFile,
        missingFile,
        previousDocumentsPath,
    }
}

/** Managers watch their workspace; each is released before its sandbox is deleted under the watcher. */
const openManagers: Array<{ dispose(): Promise<void> }> = []

async function disposeSandbox(input: CheckpointSandbox): Promise<void> {
    await Promise.all(openManagers.splice(0).map((manager) => manager.dispose()))
    if (input.previousDocumentsPath === undefined) delete process.env.DLINE_DOCS_DIR
    else process.env.DLINE_DOCS_DIR = input.previousDocumentsPath
    await fs.rm(input.sandbox, { recursive: true, force: true })
}

function expectCheckpointHash(value: string | undefined): asserts value is string {
    expect(value).toMatch(/^[0-9a-f]{40}$/)
}

function createManagerHarness(input: {
    taskId: string
    workspacePath: string
    taskFileTracker: TaskFileTracker
    messages: UiMessage[]
}) {
    const setCheckpointTracker = vi.fn()
    const updateTaskHistory = vi.fn().mockResolvedValue(undefined)
    let nextMessageTs = 200
    const say = vi.fn(async (type: UiSay) => {
        const message: UiMessage = {
            ts: ++nextMessageTs,
            type: "say",
            say: type,
        }
        input.messages.push(message)
        return message.ts
    })
    const beginRow = vi.fn((fields: CheckpointRowFields) => {
        const message: UiMessage = { ts: ++nextMessageTs, type: "say", say: "checkpoint_created", ...fields }
        input.messages.push(message)
        return { ts: message.ts, persistence: Promise.resolve(message) }
    })
    const manager = createTaskCheckpointManager(
        { taskId: input.taskId, controller: {} } as never,
        {
            enableCheckpoints: true,
            createCheckpointTracker: (taskId, enableCheckpoints, workspacePath) =>
                CheckpointTracker.create(taskId, enableCheckpoints, workspacePath),
        },
        {
            fileContextTracker: {},
            diffViewProvider: {},
            messageStateHandler: {
                clineMessages: input.messages,
                setCheckpointTracker,
                updateClineMessage: async (index: number, updates: Partial<UiMessage>) => {
                    Object.assign(input.messages[index], updates)
                },
                flushMessageUpdate: vi.fn().mockResolvedValue(undefined),
                updateTaskHistory,
            },
            taskState: new DefaultToolHandlerState(),
            taskFileTracker: input.taskFileTracker,
            workspaceManager: {
                getPrimaryRoot: () => ({ path: input.workspacePath }),
            },
        } as never,
        {
            updateTaskHistory: vi.fn().mockResolvedValue([]),
            cancelTask: vi.fn().mockResolvedValue(undefined),
            restoreChatRuntime: vi.fn().mockResolvedValue(undefined),
            say,
            beginRow,
            postStateToWebview: vi.fn().mockResolvedValue(undefined),
            publishMessage: vi.fn().mockResolvedValue(undefined),
        } as never,
        {},
    )
    openManagers.push(manager)

    return { manager, setCheckpointTracker, updateTaskHistory }
}

describe("CheckpointTracker with tracked files in an unborn user repository", () => {
    it("reuses, refreshes, and rebuilds the same shadow baseline as the workspace and its exclusions change", async () => {
        const sandbox = await createUnbornSandbox()
        const registry = WorkspaceFileRegistry.getInstance()
        const taskIds = new Set<string>()
        const addCheckpointFiles = GitOperations.prototype.addCheckpointFiles
        const modes: string[] = []
        const spy = vi.spyOn(GitOperations.prototype, "addCheckpointFiles").mockImplementation(async function (
            this: GitOperations,
            options,
        ) {
            modes.push(options.mode)
            return addCheckpointFiles.call(this, options)
        })

        async function openCheckpoint(taskId: string): Promise<string> {
            modes.length = 0
            taskIds.add(taskId)
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            tracker.setTaskFileTracker(new TaskFileTracker(taskId))
            const hash = await tracker.commit()
            expectCheckpointHash(hash)
            return hash
        }

        try {
            await fs.writeFile(path.join(sandbox.workspacePath, "later-ignored.txt"), "present before being excluded")
            const firstHash = await openCheckpoint("task-shadow-initial")
            const shadowGit = simpleGit(path.dirname(await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))))
            expect(await shadowGit.show([`${firstHash}:later-ignored.txt`])).toBe("present before being excluded")

            const unchangedHash = await openCheckpoint("task-shadow-unchanged")
            expect(unchangedHash).toBe(firstHash)

            await fs.writeFile(sandbox.trackedFile, "changed without touching exclusions")
            const refreshedHash = await openCheckpoint("task-shadow-refreshed")
            expect(refreshedHash).not.toBe(firstHash)
            expect(modes).toContain("workspace-scan")
            expect(modes).not.toContain("baseline")
            expect(await shadowGit.show([`${refreshedHash}:write_test.txt`])).toBe("changed without touching exclusions")
            expect(await shadowGit.show([`${refreshedHash}:later-ignored.txt`])).toBe("present before being excluded")

            await fs.writeFile(path.join(sandbox.workspacePath, ".gitignore"), "later-ignored.txt\n")
            const rebuiltHash = await openCheckpoint("task-shadow-rebuilt")
            expect(rebuiltHash).not.toBe(refreshedHash)
            expect(modes).toContain("baseline")
            await expect(shadowGit.show([`${rebuiltHash}:later-ignored.txt`])).rejects.toThrow()
            expect(await shadowGit.show([`${rebuiltHash}:write_test.txt`])).toBe("changed without touching exclusions")
        } finally {
            spy.mockRestore()
            for (const taskId of taskIds) registry.releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("restores the shadow index when an existing baseline refresh fails after staging", async () => {
        const sandbox = await createUnbornSandbox()
        const firstTaskId = "task-rollback-shadow-first"
        const failedTaskId = "task-rollback-shadow-failed"
        const retryTaskId = "task-rollback-shadow-retry"
        try {
            const firstTracker = await CheckpointTracker.create(firstTaskId, true, sandbox.workspacePath)
            if (!firstTracker) throw new Error("checkpoint_tracker_missing")
            firstTracker.setTaskFileTracker(new TaskFileTracker(firstTaskId))
            const firstHash = await firstTracker.commit()
            expectCheckpointHash(firstHash)
            const checkpointEvents = vi.spyOn(
                CheckpointTracker.prototype as unknown as {
                    sendCheckpointSubscriptionEvent: (operation: string, isActive: boolean) => Promise<void>
                },
                "sendCheckpointSubscriptionEvent",
            )

            await fs.writeFile(sandbox.trackedFile, "staged before simulated failure")
            const originalAddCheckpointFiles = GitOperations.prototype.addCheckpointFiles
            const addCheckpointFiles = vi.spyOn(GitOperations.prototype, "addCheckpointFiles").mockImplementation(async function (
                this: GitOperations,
                options,
            ) {
                const result = await originalAddCheckpointFiles.call(this, options)
                // Existing-shadow refresh stages the whole worktree; it picks
                // "baseline" or "workspace-scan" depending on whether the exclusion
                // ruleset changed, so match on that role rather than one mode name.
                const isRefreshStaging = options.mode === "baseline" || options.mode === "workspace-scan"
                return options.taskId === failedTaskId && isRefreshStaging
                    ? { success: false, stagedCount: 0, unstageableFiles: [] }
                    : result
            })

            await expect(CheckpointTracker.create(failedTaskId, true, sandbox.workspacePath)).rejects.toThrow(
                "Failed to refresh the existing checkpoints shadow baseline",
            )
            addCheckpointFiles.mockRestore()
            expect(checkpointEvents.mock.calls.map(([operation, isActive]) => [operation, isActive])).toEqual([
                ["CHECKPOINT_INIT", true],
                ["CHECKPOINT_INIT", false],
            ])

            const shadowGitPath = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const shadowGit = simpleGit(path.dirname(shadowGitPath))
            expect(await shadowGit.diff(["--cached", "--name-only"])).toBe("")
            expect((await shadowGit.revparse(["HEAD"])).trim()).toBe(firstHash)

            await fs.writeFile(sandbox.trackedFile, "retry after add failure")
            const retryTracker = await CheckpointTracker.create(retryTaskId, true, sandbox.workspacePath)
            if (!retryTracker) throw new Error("checkpoint_tracker_missing")
            retryTracker.setTaskFileTracker(new TaskFileTracker(retryTaskId))
            const retryHash = await retryTracker.commit()
            expectCheckpointHash(retryHash)
            expect(retryHash).not.toBe(firstHash)
            expect(await shadowGit.show([`${retryHash}:write_test.txt`])).toBe("retry after add failure")
        } finally {
            vi.restoreAllMocks()
            WorkspaceFileRegistry.getInstance().releaseTask(firstTaskId)
            WorkspaceFileRegistry.getInstance().releaseTask(failedTaskId)
            WorkspaceFileRegistry.getInstance().releaseTask(retryTaskId)
            await disposeSandbox(sandbox)
        }
    })

    it("clears a stale index after commit failure before retrying the baseline refresh", async () => {
        const sandbox = await createUnbornSandbox()
        const firstTaskId = "task-commit-rollback-first"
        const failedTaskId = "task-commit-rollback-failed"
        const retryTaskId = "task-commit-rollback-retry"
        const retryFile = path.join(sandbox.workspacePath, "retry-only.txt")
        try {
            const firstTracker = await CheckpointTracker.create(firstTaskId, true, sandbox.workspacePath)
            if (!firstTracker) throw new Error("checkpoint_tracker_missing")
            firstTracker.setTaskFileTracker(new TaskFileTracker(firstTaskId))
            const firstHash = await firstTracker.commit()
            expectCheckpointHash(firstHash)

            const shadowGitPath = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const shadowGit = simpleGit(path.dirname(shadowGitPath))
            await fs.writeFile(sandbox.staleFile, "staged residue from an earlier failure")
            await shadowGit.add(["stale_test.txt"])
            expect(await shadowGit.diff(["--cached", "--name-only"])).toContain("stale_test.txt")

            await fs.writeFile(sandbox.trackedFile, "refresh whose commit must fail")
            await shadowGit.addConfig("commit.gpgSign", "true")
            await shadowGit.addConfig("user.signingkey", "dline-checkpoint-test-missing-signing-key")
            await expect(CheckpointTracker.create(failedTaskId, true, sandbox.workspacePath)).rejects.toThrow()

            expect(await shadowGit.diff(["--cached", "--name-only"])).toBe("")
            expect((await shadowGit.revparse(["HEAD"])).trim()).toBe(firstHash)

            await shadowGit.addConfig("commit.gpgSign", "false")
            await fs.writeFile(sandbox.staleFile, "before deletion")
            await fs.writeFile(sandbox.trackedFile, "retry after commit failure")
            await fs.writeFile(retryFile, "retry-only content")
            const retryTracker = await CheckpointTracker.create(retryTaskId, true, sandbox.workspacePath)
            if (!retryTracker) throw new Error("checkpoint_tracker_missing")
            retryTracker.setTaskFileTracker(new TaskFileTracker(retryTaskId))
            const retryHash = await retryTracker.commit()
            expectCheckpointHash(retryHash)
            expect(retryHash).not.toBe(firstHash)
            expect(await shadowGit.show([`${retryHash}:write_test.txt`])).toBe("retry after commit failure")
            expect(await shadowGit.show([`${retryHash}:stale_test.txt`])).toBe("before deletion")
            expect(await shadowGit.show([`${retryHash}:retry-only.txt`])).toBe("retry-only content")
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(firstTaskId)
            WorkspaceFileRegistry.getInstance().releaseTask(failedTaskId)
            WorkspaceFileRegistry.getInstance().releaseTask(retryTaskId)
            await disposeSandbox(sandbox)
        }
    })

    it("restores edited, deleted, and literal paths without touching the unborn user index or unrelated files", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-unborn-tracked"
        const bracketFile = path.join(sandbox.workspacePath, "tracked[1].txt")
        const globNeighbor = path.join(sandbox.workspacePath, "tracked1.txt")
        const trackedPaths = [sandbox.trackedFile, sandbox.staleFile, bracketFile]
        try {
            await fs.writeFile(bracketFile, "bracket baseline")
            await fs.writeFile(globNeighbor, "neighbor baseline")
            await simpleGit(sandbox.workspacePath).add("write_test.txt")
            const userGitDir = path.join(sandbox.workspacePath, ".git")
            const readUserGitState = async () => ({
                head: await fs.readFile(path.join(userGitDir, "HEAD")),
                index: await fs.readFile(path.join(userGitDir, "index")),
                branches: await fs.readdir(path.join(userGitDir, "refs", "heads")),
                objects: (await fs.readdir(path.join(userGitDir, "objects"), { recursive: true })).sort(),
            })
            const originalGitState = await readUserGitState()
            expect(originalGitState.branches).toEqual([])

            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            expect(await readUserGitState()).toEqual(originalGitState)
            const taskFiles = new TaskFileTracker(taskId)
            for (const file of trackedPaths) taskFiles.trackModification(file)
            tracker.setTaskFileTracker(taskFiles)

            const shadowGitPath = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const shadowGit = simpleGit(path.dirname(shadowGitPath))
            expect(await shadowGit.show(["HEAD:stale_test.txt"])).toBe("before deletion")
            await fs.writeFile(sandbox.trackedFile, "checkpoint content")
            await fs.rm(sandbox.staleFile)
            await fs.writeFile(bracketFile, "bracket checkpoint")
            await fs.writeFile(globNeighbor, "neighbor must not be checkpointed")
            const checkpointHash = await tracker.commit()
            expectCheckpointHash(checkpointHash)
            expect(await readUserGitState()).toEqual(originalGitState)
            expect((await shadowGit.raw(["ls-tree", "-r", "--name-only", checkpointHash])).trim().split(/\r?\n/)).toEqual([
                "tracked1.txt",
                "tracked[1].txt",
                "write_test.txt",
            ])
            expect(await shadowGit.show([`${checkpointHash}:write_test.txt`])).toBe("checkpoint content")
            expect(await shadowGit.show([`${checkpointHash}:tracked[1].txt`])).toBe("bracket checkpoint")
            expect(await shadowGit.show([`${checkpointHash}:tracked1.txt`])).toBe("neighbor baseline")

            await fs.writeFile(sandbox.trackedFile, "after checkpoint")
            await fs.writeFile(sandbox.staleFile, "recreated after checkpoint")
            await fs.writeFile(bracketFile, "bracket after checkpoint")
            await fs.writeFile(globNeighbor, "neighbor after checkpoint")
            await tracker.restoreFiles(checkpointHash, trackedPaths)

            expect(await fs.readFile(sandbox.trackedFile, "utf8")).toBe("checkpoint content")
            await expect(fs.stat(sandbox.staleFile)).rejects.toMatchObject({ code: "ENOENT" })
            expect(await fs.readFile(bracketFile, "utf8")).toBe("bracket checkpoint")
            expect(await fs.readFile(globNeighbor, "utf8")).toBe("neighbor after checkpoint")
            expect(await readUserGitState()).toEqual(originalGitState)
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("checkpoints untracked command output and makes it task-owned for selective restore", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-command-scan-restore"
        const commandOutput = path.join(sandbox.workspacePath, "command-output.txt")
        const taskFiles = new TaskFileTracker(taskId)
        const messages: UiMessage[] = []
        try {
            const harness = createManagerHarness({
                taskId,
                workspacePath: sandbox.workspacePath,
                taskFileTracker: taskFiles,
                messages,
            })
            await harness.manager.saveCheckpoint()
            messages.push({ ts: 999, type: "say", say: "text" })
            taskFiles.trackModification(sandbox.trackedFile)
            taskFiles.markWorkspaceScanRequired()
            await fs.writeFile(sandbox.trackedFile, "tracked checkpoint content")
            await fs.writeFile(commandOutput, "command checkpoint content")

            await harness.manager.saveCheckpoint()

            const checkpointMessage = messages.filter((message) => message.say === "checkpoint_created").at(-1)
            const checkpointHash = checkpointMessage?.lastCheckpointHash?.[0]
            expectCheckpointHash(checkpointHash)
            expect(taskFiles.getAllModifiedFiles()).toEqual(expect.arrayContaining([sandbox.trackedFile, commandOutput]))
            const shadowGit = simpleGit(path.dirname(await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))))
            expect(await shadowGit.show([`${checkpointHash}:command-output.txt`])).toBe("command checkpoint content")
            const tracker = harness.setCheckpointTracker.mock.calls.at(-1)?.[0] as CheckpointTracker | undefined
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            await fs.writeFile(sandbox.trackedFile, "after checkpoint")
            await fs.writeFile(commandOutput, "after checkpoint")

            await tracker.restoreFiles(checkpointHash, taskFiles.getAllModifiedFiles())

            expect(await fs.readFile(sandbox.trackedFile, "utf8")).toBe("tracked checkpoint content")
            expect(await fs.readFile(commandOutput, "utf8")).toBe("command checkpoint content")
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("restores both paths of a rename from an earlier checkpoint", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-rename-restore"
        const moved = path.join(sandbox.workspacePath, "renamed file.txt")
        const taskFiles = new TaskFileTracker(taskId)
        const messages: UiMessage[] = []
        try {
            const harness = createManagerHarness({
                taskId,
                workspacePath: sandbox.workspacePath,
                taskFileTracker: taskFiles,
                messages,
            })
            const content = await fs.readFile(sandbox.trackedFile, "utf8")
            await harness.manager.saveCheckpoint()
            const baseline = messages.find((row) => row.say === "checkpoint_created")?.lastCheckpointHash?.[0]
            expectCheckpointHash(baseline)

            await fs.rename(sandbox.trackedFile, moved)
            taskFiles.trackModification(sandbox.trackedFile)
            taskFiles.trackModification(moved)
            await harness.manager.saveCheckpoint()
            const tracker = harness.setCheckpointTracker.mock.calls.at(-1)?.[0] as CheckpointTracker | undefined
            if (!tracker) throw new Error("checkpoint_tracker_missing")

            const delta = await tracker.getDiffSet(baseline)
            const affected = delta.map((change) => change.absolutePath)
            expect(new Set(affected)).toEqual(new Set([sandbox.trackedFile, moved]))
            await tracker.restoreFiles(baseline, affected)
            expect(await fs.readFile(sandbox.trackedFile, "utf8")).toBe(content)
            await expect(fs.stat(moved)).rejects.toMatchObject({ code: "ENOENT" })
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("binds and restores a valid file when stale and missing paths are tracked", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-unborn-manager"
        const addCheckpointFiles = vi.spyOn(GitOperations.prototype, "addCheckpointFiles")
        try {
            const taskFiles = new TaskFileTracker(taskId)
            taskFiles.trackModification(sandbox.trackedFile)
            taskFiles.trackModification(sandbox.staleFile)
            taskFiles.trackModification(sandbox.missingFile)
            await fs.writeFile(sandbox.trackedFile, "checkpoint content")
            await fs.rm(sandbox.staleFile)
            await expect(fs.stat(sandbox.staleFile)).rejects.toMatchObject({ code: "ENOENT" })
            await expect(fs.stat(sandbox.missingFile)).rejects.toMatchObject({ code: "ENOENT" })

            const messages: UiMessage[] = []
            const harness = createManagerHarness({
                taskId,
                workspacePath: sandbox.workspacePath,
                taskFileTracker: taskFiles,
                messages,
            })
            // A reopened task scans once; this case is about staging the paths it tracks.
            taskFiles.clearWorkspaceScanRequired()

            await harness.manager.saveCheckpoint()

            const trackedAddIndex = addCheckpointFiles.mock.calls.findIndex(([options]) => options.mode === "tracked")
            expect(trackedAddIndex).toBeGreaterThanOrEqual(0)
            const trackedAddResult = await addCheckpointFiles.mock.results[trackedAddIndex]?.value
            const checkpointMessage = messages.find((message) => message.say === "checkpoint_created")
            expect({
                staging: trackedAddResult,
                lastCheckpointHash: checkpointMessage?.lastCheckpointHash,
            }).toMatchObject({
                staging: { success: true },
                lastCheckpointHash: [expect.stringMatching(/^[0-9a-f]{40}$/)],
            })
            expectCheckpointHash(checkpointMessage?.lastCheckpointHash?.[0])
            const tracker = harness.manager.getCurrentState().checkpointTracker
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            expect(harness.setCheckpointTracker).toHaveBeenCalledWith(tracker)

            await fs.writeFile(sandbox.trackedFile, "after checkpoint")
            await tracker.restoreFiles(checkpointMessage.lastCheckpointHash[0], [sandbox.trackedFile])

            expect(await fs.readFile(sandbox.trackedFile, "utf8")).toBe("checkpoint content")
            expect((await simpleGit(sandbox.workspacePath).branchLocal()).current).toBe("")
        } finally {
            addCheckpointFiles.mockRestore()
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("restores an older checkpoint in the bound shadow repository without changing its HEAD or index", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-worktree-only-restore"
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const taskFiles = new TaskFileTracker(taskId)
            taskFiles.trackModification(sandbox.trackedFile)
            tracker.setTaskFileTracker(taskFiles)
            const shadowGitPath = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const shadowGit = simpleGit(path.dirname(shadowGitPath))
            const olderHash = (await shadowGit.revparse(["HEAD"])).trim()

            process.env.DLINE_DOCS_DIR = path.join(sandbox.sandbox, "alternate-documents")
            await fs.writeFile(sandbox.trackedFile, "newer checkpoint")
            const newerHash = await tracker.commit()
            expectCheckpointHash(newerHash)
            expect(newerHash).not.toBe(olderHash)

            await fs.writeFile(sandbox.trackedFile, "after newer checkpoint")
            await tracker.restoreFiles(olderHash, [sandbox.trackedFile])

            expect(await fs.readFile(sandbox.trackedFile, "utf8")).toBe("before checkpoint")
            expect((await shadowGit.revparse(["HEAD"])).trim()).toBe(newerHash)
            expect((await shadowGit.raw(["diff", "--cached", "--name-only"])).trim()).toBe("")
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("keeps HEAD for missing or external paths and still captures the next workspace edit", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-external-path-recovery"
        const outsideFile = path.join(sandbox.sandbox, "outside.txt")
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const taskFiles = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(taskFiles)
            const shadowGit = simpleGit(path.dirname(await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))))
            const initialHash = (await shadowGit.revparse(["HEAD"])).trim()

            taskFiles.trackModification(sandbox.missingFile)
            expect(await tracker.commit()).toBe(initialHash)
            expect(taskFiles.getModifiedFiles()).toEqual([])

            await fs.writeFile(outsideFile, "outside task edit")
            taskFiles.trackModification(outsideFile)
            const outsideOnlyHash = await tracker.commit()

            expect(outsideOnlyHash).toBe(initialHash)
            expect(taskFiles.hasPendingChanges()).toBe(false)
            expect(taskFiles.getAllModifiedFiles()).toEqual([sandbox.missingFile, outsideFile])

            await fs.writeFile(sandbox.trackedFile, "workspace checkpoint after outside edit")
            taskFiles.trackModification(sandbox.trackedFile)
            const workspaceHash = await tracker.commit()

            expectCheckpointHash(workspaceHash)
            expect(workspaceHash).not.toBe(initialHash)
            expect(await shadowGit.show([`${workspaceHash}:write_test.txt`])).toBe("workspace checkpoint after outside edit")
            expect(taskFiles.hasPendingChanges()).toBe(false)
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("limits completion diffs to checkpoint commits owned by the requesting task", async () => {
        const sandbox = await createUnbornSandbox()
        const taskAId = "task-completion-owner-a"
        const taskBId = "task-completion-owner-b"
        try {
            const taskATracker = await CheckpointTracker.create(taskAId, true, sandbox.workspacePath)
            const taskBTracker = await CheckpointTracker.create(taskBId, true, sandbox.workspacePath)
            if (!taskATracker || !taskBTracker) throw new Error("checkpoint_tracker_missing")
            const taskAFiles = new TaskFileTracker(taskAId)
            const taskBFiles = new TaskFileTracker(taskBId)
            taskATracker.setTaskFileTracker(taskAFiles)
            taskBTracker.setTaskFileTracker(taskBFiles)

            const shadowGitPath = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const shadowGit = simpleGit(path.dirname(shadowGitPath))
            const taskStartHash = (await shadowGit.revparse(["HEAD"])).trim()

            taskAFiles.trackModification(sandbox.trackedFile)
            await fs.writeFile(sandbox.trackedFile, "task A change")
            const taskAHash = await taskATracker.commit()
            expectCheckpointHash(taskAHash)
            expect(await taskBTracker.getTaskDiffCount(taskStartHash, taskAHash)).toBe(0)

            taskBFiles.trackModification(sandbox.staleFile)
            await fs.writeFile(sandbox.staleFile, "task B change")
            const taskBHash = await taskBTracker.commit()
            expectCheckpointHash(taskBHash)

            const taskADiff = await taskATracker.getTaskDiffSet(taskStartHash, taskBHash)
            expect(taskADiff).toEqual([
                expect.objectContaining({
                    relativePath: "write_test.txt",
                    before: "before checkpoint",
                    after: "task A change",
                }),
            ])
            expect(await taskATracker.getTaskDiffCount(taskStartHash, taskBHash)).toBe(1)
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskAId)
            WorkspaceFileRegistry.getInstance().releaseTask(taskBId)
            await disposeSandbox(sandbox)
        }
    })

    it("captures included watched paths without claiming ownership or adding excluded changes", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-observed-owner"
        const watched = path.join(sandbox.workspacePath, "watched.txt")
        const excluded = path.join(sandbox.workspacePath, "watched.log")
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const taskFiles = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(taskFiles)
            const shadowGit = simpleGit(path.dirname(await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))))
            const taskStartHash = (await shadowGit.revparse(["HEAD"])).trim()

            await fs.writeFile(sandbox.staleFile, "written by another task")
            await fs.writeFile(watched, "seen by the watcher")
            await fs.writeFile(excluded, "log output")
            taskFiles.notePendingChange(sandbox.staleFile)
            taskFiles.notePendingChange(watched)
            taskFiles.notePendingChange(excluded)
            const observedHash = await tracker.commit()

            expectCheckpointHash(observedHash)
            expect(await shadowGit.show([`${observedHash}:stale_test.txt`])).toBe("written by another task")
            expect(await shadowGit.show([`${observedHash}:watched.txt`])).toBe("seen by the watcher")
            await expect(shadowGit.show([`${observedHash}:watched.log`])).rejects.toThrow()
            expect(taskFiles.hasPendingChanges()).toBe(false)
            expect(await tracker.getTaskDiffSet(taskStartHash, observedHash)).toEqual([])

            await fs.writeFile(sandbox.staleFile, "written again by another task")
            taskFiles.notePendingChange(sandbox.staleFile)
            taskFiles.trackModification(sandbox.trackedFile)
            await fs.writeFile(sandbox.trackedFile, "task change")
            const mixedHash = await tracker.commit()

            expectCheckpointHash(mixedHash)
            expect(await shadowGit.show([`${mixedHash}:stale_test.txt`])).toBe("written again by another task")
            expect(await shadowGit.show([`${mixedHash}:write_test.txt`])).toBe("task change")
            expect(await tracker.getTaskDiffSet(taskStartHash, mixedHash)).toEqual([
                expect.objectContaining({ relativePath: "write_test.txt", after: "task change" }),
            ])
            expect(await tracker.getTaskDiffCount(taskStartHash, mixedHash)).toBe(1)
            expect(taskFiles.hasPendingChanges()).toBe(false)
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it.each(["add", "commit"])("waits for close after a Git %s timeout and retries the same pending edits", async (command) => {
        const sandbox = await createUnbornSandbox()
        const taskId = `task-timeout-${command}`
        const cwdHash = hashWorkingDir(sandbox.workspacePath)
        const events: string[] = []
        let waiter: Promise<void> | undefined
        const originalAdd = GitOperations.prototype.addCheckpointFiles
        const add = vi.spyOn(GitOperations.prototype, "addCheckpointFiles")
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const files = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(files)
            const shadow = await getShadowGitPath(cwdHash)
            const git = simpleGit(path.dirname(shadow))
            await fs.writeFile(sandbox.trackedFile, "first commit")
            files.trackModification(sandbox.trackedFile)
            const before = await tracker.commit()
            expectCheckpointHash(before)
            const index = await fs.readFile(path.join(shadow, "index"))
            await fs.writeFile(sandbox.trackedFile, "retry edit")
            await fs.rm(sandbox.staleFile)
            files.trackModification(sandbox.trackedFile)
            files.trackModification(sandbox.staleFile)
            if (command === "commit") files.markWorkspaceScanRequired()

            add.mockImplementationOnce(async function (this: GitOperations, options) {
                options.git.outputHandler((_binary, _stdout, _stderr, args) => {
                    if (!args.includes(command) || waiter) return
                    waiter = CheckpointMutexRegistry.getInstance().runExclusive(cwdHash, async () => {
                        events.push("next holder")
                    })
                    // The process has spawned. Advance only the real timeout plugin's clock, not the
                    // clock that drives the process's exit/close events or the next attempt.
                    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
                    queueMicrotask(() => {
                        const originalKill = ChildProcess.prototype.kill
                        const kill = vi.spyOn(ChildProcess.prototype, "kill").mockImplementationOnce(function (
                            this: ChildProcess,
                            signal,
                        ) {
                            events.push("interrupt")
                            this.once("close", () => events.push("close"))
                            return originalKill.call(this, signal)
                        })
                        try {
                            vi.advanceTimersByTime(120_000)
                        } finally {
                            kill.mockRestore()
                            vi.useRealTimers()
                        }
                    })
                })
                return originalAdd.call(this, options)
            })
            await expect(tracker.commit()).rejects.toThrow(/timeout/i)
            await waiter
            expect(events).toEqual(["interrupt", "close", "next holder"])
            expect((await git.revparse(["HEAD"])).trim()).toBe(before)
            expect(await fs.readFile(path.join(shadow, "index"))).toEqual(index)
            expect(files.getModifiedFiles()).toEqual([sandbox.trackedFile, sandbox.staleFile])
            expect(files.isWorkspaceScanRequired()).toBe(command === "commit")

            const retry = await tracker.commit()
            expectCheckpointHash(retry)
            expect((await git.revparse(["HEAD"])).trim()).toBe(retry)
            expect((await git.revparse(["HEAD^"])).trim()).toBe(before)
            expect(await git.show(["HEAD:write_test.txt"])).toBe("retry edit")
            expect(await git.raw(["ls-tree", "--name-only", "HEAD", "stale_test.txt"])).toBe("")
            expect(await git.raw(["diff", "--cached", "--name-only"])).toBe("")
            expect(files.hasPendingChanges()).toBe(false)
        } finally {
            add.mockRestore()
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("leaves a foreign shadow index lock alone and publishes only after it is released", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-foreign-lock"
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const files = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(files)
            const shadow = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const git = simpleGit(path.dirname(shadow))
            const lock = path.join(shadow, "index.lock")
            const before = await git.revparse(["HEAD"])
            await fs.writeFile(sandbox.trackedFile, "pending")
            files.trackModification(sandbox.trackedFile)
            await fs.writeFile(lock, "other owner", { flag: "wx" })
            await expect(tracker.commit()).rejects.toThrow(/EEXIST/)
            expect(await fs.readFile(lock, "utf8")).toBe("other owner")
            expect(await git.revparse(["HEAD"])).toBe(before)
            expect(files.hasPendingChanges()).toBe(true)
            await fs.rm(lock)
            expectCheckpointHash(await tracker.commit())
            expect(await git.show(["HEAD:write_test.txt"])).toBe("pending")
            expect(files.hasPendingChanges()).toBe(false)
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    // A workspace diff or an older interrupted attempt may have left paths in the shared index.
    it("leaves paths an earlier attempt staged out of the next commit", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-staged-residue"
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const taskFiles = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(taskFiles)
            const shadowGit = simpleGit(path.dirname(await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))))
            const taskStartHash = (await shadowGit.revparse(["HEAD"])).trim()
            await fs.writeFile(sandbox.staleFile, "staged by an interrupted attempt")
            await shadowGit.add(["stale_test.txt"])

            taskFiles.trackModification(sandbox.trackedFile)
            await fs.writeFile(sandbox.trackedFile, "task change")
            const checkpointHash = await tracker.commit()

            expectCheckpointHash(checkpointHash)
            expect(await shadowGit.show([`${checkpointHash}:stale_test.txt`])).toBe("before deletion")
            expect(await tracker.getTaskDiffSet(taskStartHash, checkpointHash)).toEqual([
                expect.objectContaining({ relativePath: "write_test.txt", after: "task change" }),
            ])
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    // A scan standing in for the watcher (the task was closed, or the watcher
    // failed) finds changes that may be anyone's.
    it("restores what a stand-in scan finds without reporting it as this task's change", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-unattributed-scan"
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const taskFiles = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(taskFiles)
            const shadowGit = simpleGit(path.dirname(await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))))
            const taskStartHash = (await shadowGit.revparse(["HEAD"])).trim()

            // Model a filesystem where Git sees identical metadata for both equal-size writes.
            await shadowGit.raw(["config", "--local", "core.trustctime", "false"])
            const timestamp = new Date("2020-01-01T00:00:00Z")
            await fs.writeFile(sandbox.staleFile, "written while nothing watched")
            await fs.utimes(sandbox.staleFile, timestamp, timestamp)
            taskFiles.markWorkspaceScanRequired({ attributeToTask: false })
            const scanHash = await tracker.commit()

            expectCheckpointHash(scanHash)
            expect(await shadowGit.show([`${scanHash}:stale_test.txt`])).toBe("written while nothing watched")
            expect(await tracker.getTaskDiffCount(taskStartHash, scanHash)).toBe(0)

            await fs.writeFile(sandbox.staleFile, "written again while unwatched")
            await fs.utimes(sandbox.staleFile, timestamp, timestamp)
            taskFiles.trackModification(sandbox.trackedFile)
            await fs.writeFile(sandbox.trackedFile, "task change")
            taskFiles.markWorkspaceScanRequired({ attributeToTask: false })
            const mixedHash = await tracker.commit()

            expectCheckpointHash(mixedHash)
            expect(await shadowGit.show([`${mixedHash}:stale_test.txt`])).toBe("written again while unwatched")
            expect(await shadowGit.show([`${mixedHash}:write_test.txt`])).toBe("task change")
            expect(await tracker.getTaskDiffSet(taskStartHash, mixedHash)).toEqual([
                expect.objectContaining({ relativePath: "write_test.txt", after: "task change" }),
            ])
            expect(taskFiles.hasPendingChanges()).toBe(false)
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("hides completion changes when a task restores its touched file to the segment baseline", async () => {
        const sandbox = await createUnbornSandbox()
        const taskId = "task-completion-net-zero"
        try {
            const tracker = await CheckpointTracker.create(taskId, true, sandbox.workspacePath)
            if (!tracker) throw new Error("checkpoint_tracker_missing")
            const taskFiles = new TaskFileTracker(taskId)
            tracker.setTaskFileTracker(taskFiles)
            const shadowGitPath = await getShadowGitPath(hashWorkingDir(sandbox.workspacePath))
            const shadowGit = simpleGit(path.dirname(shadowGitPath))
            const taskStartHash = (await shadowGit.revparse(["HEAD"])).trim()

            taskFiles.trackModification(sandbox.trackedFile)
            await fs.writeFile(sandbox.trackedFile, "temporary task change")
            expectCheckpointHash(await tracker.commit())

            taskFiles.trackModification(sandbox.trackedFile)
            await fs.writeFile(sandbox.trackedFile, "before checkpoint")
            const completionHash = await tracker.commit()
            expectCheckpointHash(completionHash)

            expect(await tracker.getTaskDiffCount(taskStartHash, completionHash)).toBe(0)
            expect(await tracker.getTaskDiffSet(taskStartHash, completionHash)).toEqual([])
        } finally {
            WorkspaceFileRegistry.getInstance().releaseTask(taskId)
            await disposeSandbox(sandbox)
        }
    })

    it("skips a tracked path outside the checkpoint worktree before invoking git add", async () => {
        const workspacePath = path.resolve("checkpoint-owned-worktree")
        const outsidePath = path.resolve("outside-worktree", "write_test.txt")
        const operations = new GitOperations(workspacePath)
        const add = vi.fn(async () => undefined)

        const result = await operations.addCheckpointFiles({
            git: { add } as never,
            mode: "tracked",
            fileList: [outsidePath],
            taskId: "task-path-mismatch",
        })

        expect(result).toEqual({ success: true, stagedCount: 0, unstageableFiles: [outsidePath] })
        expect(add).not.toHaveBeenCalled()
    })
})
