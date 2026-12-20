import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { StateManager } from "@core/storage/StateManager"
import { ActiveTaskSession, type ActiveTaskSessionOptions } from "@core/task/session/ActiveTaskSession"
import { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import { DEFAULT_FOCUS_CHAIN_SETTINGS } from "@shared/FocusChainSettings"
import { readChecklistTiming } from "@shared/focus-chain-utils"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { FocusChainManager } from ".."
import { getFocusChainFilePath, readChecklistDocument, readFocusChainHistoryFile } from "../file-utils"

const storage = vi.hoisted(() => ({ dir: "" }))
vi.mock("@core/storage/disk", () => ({
    ensureTaskDirectoryExists: async () => storage.dir,
    resolveTaskDirectory: async () => storage.dir,
}))
vi.mock("@core/storage/StateManager", () => ({
    StateManager: { get: () => ({ getGlobalSettingsKey: (key: string) => (key === "focusChainSettings" ? undefined : 3) }) },
}))
vi.mock("@/services/telemetry", () => ({
    telemetryService: { captureFocusChainProgressFirst: vi.fn(), captureFocusChainProgressUpdate: vi.fn() },
}))

beforeEach(async () => {
    await mkdir("tmp", { recursive: true })
    storage.dir = await mkdtemp(path.resolve("tmp", "todo-test-"))
})
afterEach(async () => {
    vi.restoreAllMocks()
    if (storage.dir) await rm(storage.dir, { recursive: true, force: true })
})

function open(settings = DEFAULT_FOCUS_CHAIN_SETTINGS, canWrite = () => true) {
    const taskState = new DefaultToolHandlerState()
    const manager = new FocusChainManager({
        taskId: "test",
        taskState,
        stateManager: StateManager.get(),
        getMode: () => "act",
        postStateToWebview: async () => {},
        say: async () => undefined,
        focusChainSettings: settings,
        canWrite,
    })
    return { manager, taskState }
}

it("keeps block times through incremental edits, reopen, delayed archival and approved replacement", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const first = open()
    await first.manager.updateFCListFromToolResponse("# A\n- [ ] One\n- [ ] Two")
    clock.mockReturnValue(2000)
    await first.manager.updateFCListFromToolResponse("- [x] One")
    expect(first.taskState.focusChainTiming).toEqual({ startedAt: 1000 })
    first.manager.dispose()
    const second = open()
    clock.mockReturnValue(3000)
    await second.manager.updateFCListFromToolResponse("- [x] Two")
    expect(second.taskState.currentFocusChainChecklist).toBe("# A\n- [x] One\n- [x] Two")
    expect(second.taskState.focusChainTiming).toEqual({ startedAt: 1000, endedAt: 3000 })
    second.manager.dispose()
    clock.mockReturnValue(6000)
    const third = open()
    await third.manager.ensureLoaded()
    expect(third.taskState.focusChainTiming).toEqual(second.taskState.focusChainTiming)
    await third.manager.updateFCListFromToolResponse("# B\n- [ ] Three")
    expect(third.taskState.focusChainTiming).toEqual({ startedAt: 6000 })
    clock.mockReturnValue(9000)
    await third.manager.forceReplaceFocusChain("# C\n- [ ] Four")
    third.manager.dispose()
    const history = await readFocusChainHistoryFile("test")
    expect(history?.split("## Completed — ").slice(1).map(readChecklistTiming)).toEqual([
        { startedAt: 1000, endedAt: 3000 },
        { startedAt: 6000, endedAt: 9000 },
    ])
    expect((await readChecklistDocument("test")).timing).toEqual({ startedAt: 9000 })
})

it("measures active work per item, excluding a wait and the time between openings", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const first = open()
    first.manager.setWorking(true)
    await first.manager.updateFCListFromToolResponse("# A\n## Setup\n- [ ] One\n## Verify\n- [ ] Two")
    clock.mockReturnValue(4000)
    await first.manager.updateFCListFromToolResponse("- [ ] Two")
    clock.mockReturnValue(6000)
    first.manager.setWorking(false)
    await first.manager.dispose()
    expect((await readChecklistDocument("test")).timing?.run).toEqual({
        elapsedMs: 5000,
        lastCompletionMs: 0,
        current: 1,
        itemMs: [3000, 2000],
    })
    clock.mockReturnValue(100000)
    const second = open()
    await second.manager.ready()
    expect(second.taskState.currentInProgressItemIndex).toBe(1)
    second.manager.setWorking(true)
    await second.manager.updateFCListFromToolResponse("- [ ] Two")
    clock.mockReturnValue(101000)
    await second.manager.updateFCListFromToolResponse("- [x] One\n- [ ] Two")
    clock.mockReturnValue(105000)
    await second.manager.updateFCListFromToolResponse("- [x] Two")
    await second.manager.dispose()
    const saved = await readChecklistDocument("test")
    expect(saved.timing?.run).toEqual({ elapsedMs: 10000, lastCompletionMs: 10000, current: null, itemMs: [3000, 7000] })
    expect(saved.checklist).toBe("# A\n## Setup\n- [x] One\n## Verify\n- [x] Two")
})

for (const writable of [true, false]) {
    it(
        writable ? "saves work up to detach, not teardown" : "leaves the last durable time intact after ownership loss",
        async () => {
            const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
            let owned = true
            const { manager } = open(DEFAULT_FOCUS_CHAIN_SETTINGS, () => owned)
            const session = new ActiveTaskSession({
                task: { taskId: "test", terminate: async () => {} },
                owners: { focusChain: manager, interactions: { anchorStagedCompletion: async () => {} } },
                assembly: { runtime: { beginClose: () => {} } },
                isWritable: () => owned,
                releases: [{ release: () => manager.dispose() }],
            } as unknown as ActiveTaskSessionOptions)
            manager.setWorking(true)
            await manager.updateFCListFromToolResponse("# Plan\n- [ ] A\n- [ ] B")
            clock.mockReturnValue(3000)
            await manager.updateFCListFromToolResponse("- [ ] B")
            clock.mockReturnValue(8000)
            session.beginClose()
            owned = writable
            // A late commit during a deferred drain must not restart the clock.
            manager.setWorking(true)
            clock.mockReturnValue(90000)
            await session.dispose("close")
            const saved = (await readChecklistDocument("test")).timing?.run
            expect(saved?.elapsedMs).toBe(writable ? 7000 : 2000)
            expect(saved?.itemMs).toEqual(writable ? [2000, 5000] : [2000, 0])
        },
    )
}

function preview(manager: FocusChainManager) {
    return manager.projectInstructions({ preview: true, nextRequest: true })
}

function send(manager: FocusChainManager, id: string) {
    const text = preview(manager)
    manager.beginRequest(id)
    if (text && manager.projectInstructions({ preview: true }) === text) manager.projectInstructions()
    return text
}

it("counts confirmed rounds only, not previews, retries or current-item switches", async () => {
    const { manager, taskState } = open({ ...DEFAULT_FOCUS_CHAIN_SETTINGS, remindClineInterval: 10 })
    await manager.updateFCListFromToolResponse("# Plan\n- [ ] A\n- [ ] B")
    expect(send(manager, "one")).toBe("")
    manager.beginRequest("one")
    expect(send(manager, "two")).toBe("")
    await manager.updateFCListFromToolResponse("- [ ] B")
    expect(send(manager, "three")).toBe("")
    const pending = preview(manager)
    expect(pending).toContain("task_progress")
    expect(send(manager, "four")).toBe(pending)
    expect(preview(manager)).toBe("")
    expect(taskState.blockNextToolCalls).toBe(false)
    await manager.updateFCListFromToolResponse("- [x] A")
    expect(send(manager, "five")).toBe("")
    expect(send(manager, "six")).toBe("")
    expect(preview(manager)).toBe("")
    await manager.dispose()
})

it("reminds after five active minutes or the configured regular interval, whichever arrives first", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const { manager } = open({ ...DEFAULT_FOCUS_CHAIN_SETTINGS, remindClineInterval: 2 })
    manager.setWorking(true)
    await manager.updateFCListFromToolResponse("# Plan\n- [ ] A\n- [ ] B")
    clock.mockReturnValue(300999)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(301000)
    expect(send(manager, "timer")).toContain("task_progress")
    expect(send(manager, "regular")).toContain("task_progress")
    expect(preview(manager)).toBe("")
    await manager.updateFCListFromToolResponse("- [x] A")
    expect(preview(manager)).toBe("")
    await manager.updateFCListFromToolResponse("- [x] B")
    expect(send(manager, "finished")).not.toContain('kind="progress"')
    await manager.dispose()
})

it.each([30, 2])("checks in at %i minutes of work on the same item without blocking tools", async (minutes) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const { manager, taskState } = open({
        ...DEFAULT_FOCUS_CHAIN_SETTINGS,
        progressRounds: 100,
        progressMinutes: 120,
        slowItemMinutes: minutes,
    })
    manager.setWorking(true)
    const list = "# Build\n- [ ] A\n- [ ] B"
    await manager.updateFCListFromToolResponse(list)
    const due = 1000 + minutes * 60000
    clock.mockReturnValue(due - 1)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(due)
    const reminder = preview(manager)
    expect(reminder).toContain("phase_report")
    expect(send(manager, "check")).toBe(reminder)
    expect(preview(manager)).toBe("")
    expect(taskState.currentFocusChainChecklist).toBe(list)
    expect(taskState.consecutiveMistakeCount).toBe(0)
    expect(manager.shouldBlockNextToolCalls()).toBe(false)
    await manager.updateFCListFromToolResponse("- [x] A\n- [ ] B")
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(due + minutes * 60000)
    expect(send(manager, "second")).toContain("phase_report")
    expect((await manager.updateFCListFromToolResponse("- [x] B")).kind).toBe("applied")
    expect(preview(manager)).not.toContain("phase_report")
    await manager.dispose()
})

it("never backfills a legacy start on load or rejection", async () => {
    await writeFile(getFocusChainFilePath(storage.dir, "test"), "# Legacy\n- [ ] Still open")
    const { manager, taskState } = open()
    expect((await manager.updateFCListFromToolResponse("# B\n- [ ] Wrong")).kind).toBe("rejected")
    expect(taskState.focusChainTiming).toBeUndefined()
    vi.spyOn(Date, "now").mockReturnValue(5000)
    await manager.updateFCListFromToolResponse("- [x] Still open")
    manager.dispose()
    expect((await readChecklistDocument("test")).timing).toEqual({ endedAt: 5000 })
})
