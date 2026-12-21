import type { Controller } from "@core/controller"
import { retryCheckpointInitialization } from "@core/controller/checkpoints/retryCheckpointInitialization"
import { HistoryDisplaySession } from "@core/controller/task/HistoryDisplaySession"
import { ensureInstanceLayout } from "@core/storage/instance"
import { openUiMessageRows, UI_MESSAGE_WRITER } from "@core/storage/messages/openUiMessageRows"
import { deferred } from "@core/task/runtime/deferred"
import { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import { CHECKPOINT_SLOW_START } from "@shared/ExtensionMessage"
import { CheckpointRetryRequest } from "@shared/proto/dline/checkpoints"
import { afterEach, expect, it, vi } from "vitest"
import { createTaskCheckpointManager } from ".."
import CheckpointTracker from "../CheckpointTracker"

vi.unmock("@integrations/checkpoints")

const previousError = "Checkpoints initialization timed out."

function opening() {
    const controller = {} as Controller
    const taskId = "history-checkpoint"
    const create = vi.fn<typeof CheckpointTracker.create>()
    const publish = vi.fn(async () => {})
    const manager = createTaskCheckpointManager(
        { taskId, controller },
        { enableCheckpoints: true, createCheckpointTracker: create },
        {
            taskState: new DefaultToolHandlerState(),
            messageStateHandler: { clineMessages: [], setCheckpointTracker: vi.fn() },
            workspaceManager: { getPrimaryRoot: () => ({ path: process.cwd() }) },
        } as never,
        { postStateToWebview: publish } as never,
        { checkpointManagerErrorMessage: previousError },
    )
    return { manager, taskId, create, publish, controller }
}

afterEach(() => vi.restoreAllMocks())

it("opens a previous failure without touching Git and initializes only when a restore point is needed", async () => {
    const tracker = vi.spyOn(CheckpointTracker, "create").mockRejectedValue(new Error("Unexpected Git initialization"))
    const { taskId, manager, create, publish } = opening()
    const layout = await ensureInstanceLayout({ taskId })
    const rows = await openUiMessageRows(layout.root, UI_MESSAGE_WRITER)
    await rows.insert([{ ordinal: 0, ts: 1, message: { ts: 1, type: "say", say: "task", text: "history" } }])
    await rows.close()
    const history = new HistoryDisplaySession({
        id: taskId,
        task: "history",
        ts: 1,
        tokensIn: 0,
        tokensOut: 0,
        totalCost: 0,
        checkpointManagerErrorMessage: previousError,
    })
    try {
        await history.load({ ownerless: Promise.resolve(false) })
        expect(history.getViewState().taskId).toBe(taskId)
        expect(manager.issue).toBeUndefined()
        expect(publish).not.toHaveBeenCalled()
        expect(tracker).not.toHaveBeenCalled()
        expect(create).not.toHaveBeenCalled()
        create.mockRejectedValue(new Error("Git must be installed to use checkpoints."))
        expect(await manager.commit()).toBeUndefined()
        expect(create).toHaveBeenCalledOnce()
        expect(manager.issue).toEqual({
            message: "Checkpoint shadow initialization failed after 1 attempt: Git must be installed to use checkpoints.",
            retry: "available",
        })
    } finally {
        await history.dispose()
        await manager.dispose()
    }
})

it("warns only after 30 seconds of pending initialization and keeps the original checkpoint request alive", async () => {
    const { manager, create, publish } = opening()
    const delayed = deferred<CheckpointTracker>()
    const tracker = {
        commit: async () => "b".repeat(40),
        getConsecutiveStagingFailures: () => 0,
    } as unknown as CheckpointTracker
    create.mockReturnValueOnce(delayed.promise)
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] })
    const pending = manager.commit()
    try {
        await vi.advanceTimersByTimeAsync(29_999)
        expect(manager.issue).toBeUndefined()
        expect(publish).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
        expect(manager.issue?.message).toBe(CHECKPOINT_SLOW_START)
        expect(manager.issue?.retry).toBeUndefined()
        expect(publish).toHaveBeenCalledOnce()
        delayed.resolve(tracker)
        expect((await pending)?.hashes).toEqual(["b".repeat(40)])
        expect(manager.issue).toBeUndefined()
        expect(create).toHaveBeenCalledOnce()
    } finally {
        delayed.resolve(tracker)
        vi.useRealTimers()
        await pending
        await manager.dispose()
    }
})

it("admits only one retry for the writable opening and publishes both another failure and recovery", async () => {
    const { taskId, manager, create, controller } = opening()
    const session = { taskId, taskInstanceId: "open", writable: true, owners: { checkpoints: manager } }
    Object.assign(controller, {
        task: session,
        currentOpening: () => session,
        stateManager: { getGlobalSettingsKey: () => true },
    })
    const retry = (taskInstanceId = "open") =>
        retryCheckpointInitialization(controller, CheckpointRetryRequest.create({ taskId, taskInstanceId }))
    try {
        create.mockRejectedValueOnce(new Error("No workspace detected"))
        await manager.commit()
        expect((await retry("old")).value).toBe(false)
        session.writable = false
        expect((await retry()).value).toBe(false)
        session.writable = true
        const delayed = deferred<CheckpointTracker>()
        create.mockReturnValueOnce(delayed.promise)
        expect((await retry()).value).toBe(true)
        expect(manager.issue?.retry).toBe("running")
        expect((await retry()).value).toBe(false)
        delayed.reject(new Error("Cannot access workspace directory: retry"))
        await vi.waitFor(() => expect(manager.issue?.retry).toBe("available"))
        expect(manager.issue?.message).toMatch(/directory: retry$/)
        const commit = vi.fn(async () => "a".repeat(40))
        create.mockResolvedValueOnce({ commit, getConsecutiveStagingFailures: () => 0 } as unknown as CheckpointTracker)
        expect((await retry()).value).toBe(true)
        await vi.waitFor(() => expect(manager.issue).toBeUndefined())
        expect((await retry()).value).toBe(false)
        expect(create).toHaveBeenCalledTimes(3)
        expect((await manager.commit())?.hashes).toEqual(["a".repeat(40)])
    } finally {
        await manager.dispose()
    }
})
