import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import { StateManager } from "@core/storage/StateManager"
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
vi.mock("@core/storage/StateManager", () => ({ StateManager: { get: () => ({ getGlobalSettingsKey: () => 3 }) } }))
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

function open() {
    const taskState = new DefaultToolHandlerState()
    const manager = new FocusChainManager({
        taskId: "test",
        taskState,
        stateManager: StateManager.get(),
        getMode: () => "act",
        postStateToWebview: async () => {},
        say: async () => undefined,
        focusChainSettings: DEFAULT_FOCUS_CHAIN_SETTINGS,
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
