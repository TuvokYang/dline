import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import type { Controller } from "@core/controller"
import { getTodoPage } from "@core/controller/task/getTodoPage"
import { TodoRecords, type TodoSource } from "@core/storage/activities/TodoRecords"
import { closeInstanceStoragesUnder } from "@core/storage/instance"
import { StateManager } from "@core/storage/StateManager"
import { TaskActivityPersistence } from "@core/task/activity/TaskActivityPersistence"
import { ActiveTaskSession, type ActiveTaskSessionOptions } from "@core/task/session/ActiveTaskSession"
import { FocusChainHandler } from "@core/task/tools/handlers/FocusChainHandler"
import { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import { ToolCallProgress } from "@core/task/tools/ToolCallSideEffects"
import { toolSuccess } from "@core/task/tools/ToolExecutionResult"
import type { TaskConfig } from "@core/task/tools/types/TaskConfig"
import { DEFAULT_FOCUS_CHAIN_SETTINGS } from "@shared/FocusChainSettings"
import { readChecklistTiming } from "@shared/focus-chain-utils"
import { GetTodoPageRequest, GetTodoPageResponse } from "@shared/proto/dline/task"
import { DlineDefaultTool } from "@shared/tools"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { FocusChainManager } from ".."
import { getFocusChainFilePath, readChecklistDocument, readFocusChainHistoryFile } from "../file-utils"
import * as clockBoundary from "../ItemClock"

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
    vi.stubEnv("DLINE_DOCS_DIR", storage.dir)
})
afterEach(async () => {
    vi.restoreAllMocks()
    await closeInstanceStoragesUnder(storage.dir)
    vi.unstubAllEnvs()
    if (storage.dir) await rm(storage.dir, { recursive: true, force: true })
})

function open(settings = DEFAULT_FOCUS_CHAIN_SETTINGS, canWrite = () => true, db?: TaskActivityPersistence) {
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
        monotonic: () => Date.now(),
        checklistAccess: db && {
            open: (writable) => db.todos(writable),
            read: (before, signal) => TaskActivityPersistence.readTodos("test", before, signal),
        },
    })
    return { manager, taskState }
}

it.each(["initial", "next"])("requires a grouped list for the %s phase and accepts a corrected retry", async (phase) => {
    const db = new TaskActivityPersistence("test")
    const { manager, taskState } = open(undefined, undefined, db)
    const report = (text: string) => manager.updateFCListFromToolResponse(text)
    try {
        if (phase === "next") {
            await report("# Previous\n## Checks\n- [ ] Inspect")
            await report("- [x] Inspect")
        }
        const before = await manager.readPage()
        const saved = await readChecklistDocument("test")
        expect((await report("- [ ]")).kind).toBe("ignored")
        for (const invalid of [
            "- [ ] Verify",
            "## Checks\n- [ ] Verify",
            "# Work\n- [ ] Verify",
            "# Work\n##   \n- [ ] Verify",
            "# Work\n- [ ] Verify\n## Checks\n- [x] Inspect",
            "# Work\n## Setup\n## Checks\n- [ ] Verify",
            "# Work\n## Checks\n- [ ] Verify\n## Empty",
            "# Work\n## Checks\n- [x] Inspect",
            "# Work\n## Checks\n- [x] Inspect\n- [ ]",
        ]) {
            expect((await report(invalid)).kind, invalid).toBe("rejected")
        }
        expect(await manager.readPage()).toEqual(before)
        expect(await readChecklistDocument("test")).toEqual(saved)
        expect(manager.shouldBlockNextToolCalls()).toBe(false)

        const plan = "# Work\n## Setup\n- [x] Inspect\n## Checks\n- [ ] Verify"
        expect((await report(plan)).kind).toBe("applied")
        const page = await manager.readPage()
        expect(page.current).toMatchObject({ markdown: plan, current: 1 })
        const history = phase === "next" ? ["# Previous\n## Checks\n- [x] Inspect"] : []
        expect(page.history.map((list) => list.markdown)).toEqual(history)
        expect(taskState.focusChainRejectionMessage).toBeNull()
        expect(taskState.consecutiveMistakeCount).toBe(0)
        expect((await report("# Replacement\n## Checks\n- [ ] Other")).kind).toBe("rejected")
        expect((await report("- [x] Verify")).kind).toBe("applied")
        expect((await readChecklistDocument("test")).checklist).toBe("# Work\n## Setup\n- [x] Inspect\n## Checks\n- [x] Verify")
    } finally {
        await manager.dispose()
        await db.close()
    }
})

it("keeps block times through incremental edits, reopen and delayed archival of successive phases", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const first = open()
    await first.manager.updateFCListFromToolResponse("# A\n## Checks\n- [ ] One\n- [ ] Two")
    clock.mockReturnValue(2000)
    await first.manager.updateFCListFromToolResponse("- [x] One")
    expect(first.taskState.focusChainTiming).toEqual({ startedAt: 1000 })
    first.manager.dispose()
    const second = open()
    clock.mockReturnValue(3000)
    await second.manager.updateFCListFromToolResponse("- [x] Two")
    expect(second.taskState.currentFocusChainChecklist).toBe("# A\n## Checks\n- [x] One\n- [x] Two")
    expect(second.taskState.focusChainTiming).toEqual({ startedAt: 1000, endedAt: 3000 })
    second.manager.dispose()
    clock.mockReturnValue(6000)
    const third = open()
    await third.manager.ensureLoaded()
    expect(third.taskState.focusChainTiming).toEqual(second.taskState.focusChainTiming)
    await third.manager.updateFCListFromToolResponse("# B\n## Checks\n- [ ] Three")
    expect(third.taskState.focusChainTiming).toEqual({ startedAt: 6000 })
    clock.mockReturnValue(9000)
    await third.manager.updateFCListFromToolResponse("- [x] Three")
    await third.manager.updateFCListFromToolResponse("# C\n## Checks\n- [ ] Four")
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
            await manager.updateFCListFromToolResponse("# Plan\n## Checks\n- [ ] A\n- [ ] B")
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

const source: TodoSource = {
    turnId: "t7",
    blockId: "b2",
    functionId: "f9",
    attempt: "a1",
    index: 1,
    generation: 1,
    tool: "read_file",
}

it("does not check off work on failures, denials or unconfirmed results", async () => {
    const { manager, taskState } = open()
    const initial = "# Work\n## Checks\n- [ ] Build\n- [ ] Test"
    const config = {
        taskState,
        callbacks: { updateFCListFromToolResponse: manager.updateFCListFromToolResponse.bind(manager) },
    } as unknown as TaskConfig
    const block: ToolUse = {
        type: "tool_use",
        name: DlineDefaultTool.MCP_USE,
        params: { task_progress: "- [x] Build\n- [ ] Test" },
        partial: false,
        ts: 1,
        function_id: "call",
        dline_tid: "tool",
    }
    try {
        await manager.updateFCListFromToolResponse(initial)
        for (const result of [
            { response: "ok", failure: { stage: "remote" as const, code: "remote_tool_error" } },
            "The user denied this operation.",
            "ok",
        ]) {
            expect(await new ToolCallProgress(config, block, block.name).finish(result)).toBe(result)
            expect(taskState.currentFocusChainChecklist).toBe(initial)
        }
        const late = new ToolCallProgress(config, block, block.name)
        taskState.cancelOperations("cancelled")
        taskState.resetOperationCancellation()
        await late.finish(toolSuccess("ok"))
        expect(taskState.currentFocusChainChecklist).toBe(initial)
        await new ToolCallProgress(config, block, block.name).finish(toolSuccess("Error: this is file content"))
        expect(taskState.currentFocusChainChecklist).toBe("# Work\n## Checks\n- [x] Build\n- [ ] Test")
    } finally {
        await manager.dispose()
    }
})

it("accepts progress on execute_command but not on kill_command", async () => {
    const { manager, taskState } = open()
    const config = {
        taskState,
        callbacks: { updateFCListFromToolResponse: manager.updateFCListFromToolResponse.bind(manager) },
    } as unknown as TaskConfig
    const finish = (name: DlineDefaultTool, params: ToolUse["params"]) => {
        const block: ToolUse = {
            type: "tool_use",
            name,
            params: { ...params, task_progress: "- [x] Build" },
            partial: false,
            ts: 1,
            function_id: `call-${name}`,
            dline_tid: `tid-${name}`,
        }
        return new ToolCallProgress(config, block, name).finish(toolSuccess("ok"))
    }
    try {
        const initial = "# Work\n## Checks\n- [ ] Build\n- [ ] Test"
        await manager.updateFCListFromToolResponse(initial)
        await finish(DlineDefaultTool.KILL_COMMAND, { function_id: "running-command" })
        expect(taskState.currentFocusChainChecklist).toBe(initial)
        await finish(DlineDefaultTool.BASH, { command: "echo ok", requires_approval: "false" })
        expect(taskState.currentFocusChainChecklist).toBe("# Work\n## Checks\n- [x] Build\n- [ ] Test")
    } finally {
        await manager.dispose()
    }
})

it("restores item times and ordered tool evidence independently from the Markdown clock", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const db = new TaskActivityPersistence("test")
    const first = open(undefined, undefined, db)
    first.manager.setWorking(true)
    await first.manager.updateFCListFromToolResponse("# Work\n## Checks\n- [ ] A\n- [ ] B", source)
    clock.mockReturnValue(4000)
    await first.manager.updateFCListFromToolResponse("- [ ] B")
    clock.mockReturnValue(6000)
    first.manager.setWorking(false)
    await first.manager.dispose()
    await db.close()
    const frozen = (await TaskActivityPersistence.readTodos("test")).current!
    expect(frozen.items.map((item) => [item.startedAt, item.elapsedMs])).toEqual([
        [1000, 3000],
        [4000, 2000],
    ])
    const next = new TaskActivityPersistence("test")
    const second = open(undefined, undefined, next)
    clock.mockReturnValue(66000)
    await second.manager.ready()
    await second.manager.updateFCListFromToolResponse("- [ ] A")
    second.manager.setWorking(true)
    await second.manager.readPage()
    clock.mockReturnValue(70000)
    await second.manager.updateFCListFromToolResponse("- [x] A\n- [x] B", { ...source, turnId: "t8" })
    await second.manager.updateFCListFromToolResponse("# Next\n## Checks\n- [ ] C")
    const page = await second.manager.readPage()
    const archived = page.history[0]
    expect(archived.items.map((item) => item.id)).toEqual(frozen.items.map((item) => item.id))
    expect(archived.items.map((item) => [item.elapsedMs, item.completedAt, item.endedAt, item.lastReadAt])).toEqual([
        [7000, 70000, 70000, 66000],
        [2000, 70000, 70000, 66000],
    ])
    const records = await next.todos(() => true)
    const events = await records.events(archived.items[0].id)
    expect(events.find((event) => event.kind === "created")?.source).toEqual(source)
    expect(events.find((event) => event.kind === "completed")?.source?.turnId).toBe("t8")
    expect(page.current?.listId).not.toBe(archived.listId)
    expect(second.taskState.currentFocusChainChecklist).toBe("# Next\n## Checks\n- [ ] C")
    await second.manager.dispose()
    await next.close()
})

it("reconciles a committed file after lost storage acknowledgement and preserves editor identity", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const db = new TaskActivityPersistence("test")
    const first = open(undefined, undefined, db)
    await first.manager.updateFCListFromToolResponse("# Work\n## Checks\n- [ ] A\n- [ ] B")
    const original = (await first.manager.readPage()).current!
    const commit = vi.spyOn(TodoRecords.prototype, "commit")
    commit.mockRejectedValueOnce(new Error("storage interrupted"))
    clock.mockReturnValue(2000)
    expect((await first.manager.updateFCListFromToolResponse("- [x] A")).kind).toBe("failed")
    commit.mockRestore()
    await first.manager.dispose()
    await db.close()
    clock.mockReturnValue(9000)
    const next = new TaskActivityPersistence("test")
    const second = open(undefined, undefined, next)
    expect((await second.manager.readPage()).current?.items[0]).toMatchObject({ id: original.items[0].id, completedAt: 2000 })
    await second.manager.dispose()
    const file = getFocusChainFilePath(storage.dir, "test")
    const edited = (await readFile(file, "utf8")).replace("- [ ] B ", "- [ ] Renamed ")
    await writeFile(file, edited)
    const third = open(undefined, undefined, next)
    expect((await third.manager.readPage()).current?.items[1]).toMatchObject({ id: original.items[1].id, text: "Renamed" })
    await third.manager.dispose()
    await next.close()
})

it("keeps duplicate rows distinct on completion, replay, editor reorder and reopening a cycle", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const db = new TaskActivityPersistence("test")
    const { manager, taskState } = open(undefined, undefined, db)
    manager.setWorking(true)
    await manager.updateFCListFromToolResponse("# A\n## Checks\n- [ ] Same\n- [ ] Same")
    const initial = (await manager.readPage()).current!
    clock.mockReturnValue(4000)
    await manager.updateFCListFromToolResponse("- [x] Same", source)
    clock.mockReturnValue(5000)
    await manager.updateFCListFromToolResponse("- [x] Same", { ...source, attempt: "retry" })
    const after = (await manager.readPage()).current!
    expect(after.items.map((item) => [item.id, item.checked, item.elapsedMs])).toEqual([
        [initial.items[0].id, true, 3000],
        [initial.items[1].id, false, 0],
    ])
    expect(taskState.currentFocusChainChecklist).toBe("# A\n## Checks\n- [x] Same\n- [ ] Same")
    await manager.dispose()
    const { file, markdown } = await readChecklistDocument("test")
    const rows = markdown.split("\n").filter((line) => line.startsWith("- ["))
    await writeFile(file, `# Edited\n${rows[1]}\n${rows[0].replace("[x]", "[ ]")}`)
    const reopened = open(undefined, undefined, db)
    const reordered = (await reopened.manager.readPage()).current!
    expect(reordered.items.map((item) => item.id)).toEqual(initial.items.map((item) => item.id).reverse())
    expect(reordered.items[1].completedAt).toBeUndefined()
    expect(reordered.items[1].elapsedMs).toBe(3000)
    expect(reordered.current).toBe(0)
    const records = await db.todos(() => true)
    expect((await records.events(initial.items[0].id)).filter((event) => event.kind === "completed").map((e) => e.at)).toEqual([
        4000,
    ])
    await reopened.manager.dispose()
    await db.close()
})

it.each([
    "connected",
    "clock",
    "freeze",
    "save",
    "lost lock",
])("observes detach and persistence boundaries: %s", async (fault) => {
    const time = vi.spyOn(Date, "now").mockReturnValue(1000)
    let owned = true
    const db = new TaskActivityPersistence("test")
    const { manager } = open(undefined, () => owned, db)
    const session = new ActiveTaskSession({
        task: { taskId: "test", terminate: async () => {} },
        owners: { focusChain: manager, interactions: { anchorStagedCompletion: async () => {} } },
        assembly: { runtime: { beginClose: () => {} } },
        isWritable: () => owned,
        releases: [{ release: () => manager.dispose() }],
    } as unknown as ActiveTaskSessionOptions)
    manager.setWorking(true)
    await manager.updateFCListFromToolResponse("# Plan\n## Checks\n- [ ] A\n- [ ] B")
    time.mockReturnValue(4000)
    if (fault === "clock") vi.spyOn(clockBoundary, "advanceClock").mockImplementationOnce((list) => list)
    if (fault === "save") vi.spyOn(TodoRecords.prototype, "stage").mockRejectedValueOnce(new Error("offline"))
    const result = await manager.updateFCListFromToolResponse("- [ ] B", source)
    expect(result.kind).toBe(fault === "save" ? "failed" : "applied")
    time.mockReturnValue(6000)
    if (fault === "freeze") vi.spyOn(manager, "stopClock").mockImplementationOnce(() => {})
    session.beginClose()
    owned = fault !== "lost lock"
    time.mockReturnValue(66000)
    await session.dispose("close")
    await db.close()
    const list = (await TaskActivityPersistence.readTodos("test")).current!
    const observed = list.items.map((item) => item.elapsedMs)
    const expected = {
        connected: [3000, 2000],
        clock: [0, 2000],
        freeze: [3000, 62000],
        save: [5000, undefined],
        "lost lock": [3000, 0],
    }
    expect(observed).toEqual(expected[fault as keyof typeof expected])
})

async function propose(
    manager: FocusChainManager,
    revision: number,
    turnId: string,
    plan: string,
    selection?: string[],
    blockId = "change",
) {
    const handler = new FocusChainHandler()
    const say = vi.fn()
    const config = {
        todoSource: { ...source, tool: handler.name, turnId, blockId },
        todoRevision: revision,
        admissionOutcome: selection && { source: "manual", actionId: "approve", selection: { values: selection } },
        callbacks: { updateTodos: manager.updateTodos.bind(manager), say },
    } as unknown as TaskConfig
    const result = await handler.execute(config, { name: handler.name, params: { new_plan: plan }, ts: 10 } as ToolUse)
    return { result, published: say.mock.calls.length }
}

it("keeps unstarted items untimed across an approved reorder of a legacy checklist", async () => {
    const legacy = [
        "# Plan",
        "- [x] Done",
        "- [ ] Working",
        "- [ ] Later",
        "<!-- dline-todo-time: 1000 - -->",
        "<!-- dline-todo-run: 9000 5000 1 5000,4000,0 -->",
    ].join("\n")
    await writeFile(getFocusChainFilePath(storage.dir, "test"), legacy)
    const db = new TaskActivityPersistence("test")
    const { manager } = open(undefined, undefined, db)
    try {
        const original = (await manager.readPage()).current!
        const plan = "# Revised\n- [x] Done\n- [ ] Later\n- [ ] Working\n- [ ] New"
        const applied = await propose(manager, original.revision, "reorder", plan, ["0", "1", "2"])
        expect(applied.published).toBe(1)
        const revised = (await manager.readPage()).current!
        expect(revised.current).toBe(2)
        expect(revised.items[1].id).toBe(original.items[2].id)
        expect(revised.items.map((item) => item.elapsedMs)).toEqual([5000, undefined, 4000, undefined])
        expect(revised.elapsedMs).toBe(9000)
    } finally {
        await manager.dispose()
        await db.close()
    }
})

it("keeps approved changes in place, preserves prior evidence and requires a fresh submission after a warning", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const db = new TaskActivityPersistence("test")
    const first = open(undefined, undefined, db).manager
    first.setWorking(true)
    await first.updateFCListFromToolResponse("# Plan\n## Checks\n- [ ] A\n- [ ] B\n- [ ] C")
    clock.mockReturnValue(2000)
    await first.updateFCListFromToolResponse("- [x] A", source)
    const original = (await first.readPage()).current!
    const rev = original.revision
    const proposal = "# New\n- [x] A\n- [X] B\n- [ ] C"
    clock.mockReturnValue(3000)
    const warning = await propose(first, rev, "first", proposal)
    expect(warning.published).toBe(0)
    expect(warning.result).toMatch(/actually be complete.*verify.*call change_todo_list again.*complete list/i)
    expect(warning.result).not.toMatch(/second|bypass|skip|automatic|revision|receipt|next call/i)
    expect(await propose(first, rev, "first", proposal, undefined, "sibling")).toEqual(warning)
    expect((await first.readPage()).current).toEqual(original)
    await first.dispose()
    await db.close()
    const next = new TaskActivityPersistence("test")
    const second = open(undefined, undefined, next).manager
    clock.mockReturnValue(10000)
    await second.ready()
    second.setWorking(true)
    await second.readPage(undefined, true)
    expect(await propose(second, rev, "first", proposal)).toEqual(warning)
    for (const invalid of ["- [x] D", "- [ ] A", "- [X] B", "[+] - [x] A", "-  [x] A", "[-] - [x] A"]) {
        expect((await propose(second, rev, `bad:${invalid}`, `# Test\n${invalid}\n- [ ] B`)).published).toBe(0)
    }
    expect((await propose(second, rev, "none", proposal, [])).published).toBe(0)
    const corrected = "# New\n- [ ] D\n- [ ] C\n- [X] A\n- [x] Added\n- [ ] B"
    clock.mockReturnValue(12000)
    const applied = await propose(second, rev, "new", corrected, ["0", "2"])
    expect(applied.published).toBe(1)
    expect(await propose(second, rev, "new", corrected, ["0", "2"])).toEqual({ result: applied.result, published: 0 })
    const page = await second.readPage()
    expect(page.history).toEqual([])
    const current = page.current!
    expect(current.listId).toBe(original.listId)
    expect(current.revision).toBe(rev + 1)
    expect(current.items.map((item) => item.text)).toEqual(["D", "A", "Added", "B"])
    expect(current.items[1]).toMatchObject({ id: original.items[0].id, completedAt: 2000, elapsedMs: 1000 })
    expect(current.items[2]).toMatchObject({ completedAt: 12000, endedAt: 12000 })
    expect(current.items[2].startedAt).toBeUndefined()
    expect(current.items[current.current!]).toMatchObject({ id: original.items[1].id, startedAt: 2000, elapsedMs: 3000 })
    const records = await next.todos(() => true)
    expect((await records.events(original.items[0].id)).find((event) => event.kind === "completed")?.source).toEqual(source)
    const removed = await records.removedItem(current.listId, original.items[2].id)
    expect(removed).toMatchObject({ checked: false, endedAt: 12000 })
    expect(removed?.completedAt).toBeUndefined()
    expect((await propose(second, rev, "old", corrected)).published).toBe(0)
    const complete = current.markdown.replace("[ ] B", "[x] B")
    expect(await propose(second, rev + 1, "third", complete)).toEqual(warning)
    expect((await propose(second, rev + 1, "fourth", complete)).published).toBe(1)
    expect((await second.readPage()).current?.items[3].completedAt).toBe(12000)
    await second.dispose()
    await next.close()
})

it("invalidates a pending proposal on intervening progress and protects duplicate completions", async () => {
    const db = new TaskActivityPersistence("test")
    const { manager } = open(undefined, undefined, db)
    await manager.updateFCListFromToolResponse("# P\n## Checks\n- [x] A\n- [x] A\n- [ ] B\n- [ ] C")
    const proposal = "# P\n## Checks\n- [x] A\n- [x] A\n- [x] B\n- [x] C"
    const warning = await propose(manager, 1, "first", proposal)
    await manager.updateFCListFromToolResponse("- [x] B")
    expect((await propose(manager, 1, "old", proposal)).published).toBe(0)
    expect(await propose(manager, 2, "fresh", proposal)).toEqual(warning)
    expect((await propose(manager, 2, "fewer", proposal.replace("- [x] A", "- [x] D"))).published).toBe(0)
    expect((await propose(manager, 2, "pending", proposal.replace("[x] C", "[ ] C"))).published).toBe(1)
    expect(await propose(manager, 3, "again", proposal)).toEqual(warning)
    const before = (await manager.readPage()).current!
    // Negative control: bypass the approval-aware callback with a raw overwrite.
    vi.spyOn(manager, "updateTodos").mockImplementationOnce(async () => {
        const records = await db.todos(() => true)
        await records.commit({
            expected: 3,
            archive: before,
            list: { ...before, revision: 4, listId: "replacement" },
            events: [],
        })
        return { kind: "applied" }
    })
    await propose(manager, 3, "replacement", proposal)
    const broken = await manager.readPage()
    expect(broken.current?.listId).not.toBe(before.listId)
    expect(broken.history).toEqual([before])
    await manager.dispose()
    await db.close()
})

it("binds paged reads to one opening, preserves optional fields and fences stale and read-only requests", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const db = new TaskActivityPersistence("test")
    const { manager } = open(undefined, undefined, db)
    for (let index = 0; index < 22; index++) {
        await manager.updateFCListFromToolResponse(`# Plan ${index}\n## Checks\n- [ ] Same`)
        if (index < 21) await manager.updateFCListFromToolResponse("- [x] Same")
    }
    const live = { taskId: "test", taskInstanceId: "live", writable: true, owners: { focusChain: manager } }
    const history = { taskId: "test", taskInstanceId: "history" }
    const abort = new AbortController()
    const host = (task?: typeof live) =>
        ({ task, currentOpening: () => task ?? history, previewSignal: () => abort.signal }) as unknown as Controller
    const request = GetTodoPageRequest.create({
        taskId: "test",
        taskInstanceId: "live",
        revision: 43,
        readId: "read",
        active: true,
    })
    const current = host(live)
    const readOnly = host()
    clock.mockReturnValue(2000)
    const first = GetTodoPageResponse.fromJSON(GetTodoPageResponse.toJSON(await getTodoPage(current, request)))
    expect(first.history).toHaveLength(20)
    expect(first.history.map((list) => list.revision)).toEqual(Array.from({ length: 20 }, (_, i) => 42 - i * 2))
    expect(first.current?.items[0].startedAt).toBeUndefined()
    expect(first.current?.items[0].lastReadAt).toBe(2000)
    clock.mockReturnValue(3000)
    expect((await getTodoPage(current, request)).readAt).toBe(2000)
    await expect(getTodoPage(current, { ...request, revision: 42, readId: "old" })).rejects.toThrow()
    await expect(getTodoPage(readOnly, request)).rejects.toThrow()
    const tail = await getTodoPage(readOnly, { ...request, taskInstanceId: "history", before: first.next })
    expect(tail.readOnly).toBe(true)
    expect(tail.readAt).toBe(3000)
    expect(tail.history.map((list) => list.revision)).toEqual([2])
    expect(tail.history[0].items[0].lastReadAt).toBeUndefined()
    const passive = await getTodoPage(current, { ...request, readId: "refresh", active: false })
    expect(passive.current?.items[0].lastReadAt).toBe(2000)
    // Fault control: route the same historical cursor to a writable opening.
    await getTodoPage(current, { ...request, readId: "live-tail", before: first.next })
    const saved = await TaskActivityPersistence.readTodos("test", first.next)
    expect(saved.history[0].items[0].lastReadAt).toBe(3000)
    clock.mockReturnValue(4000)
    abort.abort()
    await expect(getTodoPage(current, { ...request, readId: "cancel" })).rejects.toMatchObject({ name: "AbortError" })
    expect((await manager.readPage()).current?.items[0].lastReadAt).toBe(3000)
    await manager.dispose()
    await db.close()
})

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
    await manager.updateFCListFromToolResponse("# Plan\n## Checks\n- [ ] A\n- [ ] B")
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
    await manager.updateFCListFromToolResponse("# Plan\n## Checks\n- [ ] A\n- [ ] B")
    clock.mockReturnValue(300999)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(301000)
    expect(send(manager, "timer")).toContain("task_progress")
    expect(send(manager, "regular")).toContain("task_progress")
    expect(preview(manager)).toBe("")
    await manager.updateFCListFromToolResponse("- [x] A")
    expect(preview(manager)).toBe("")
    await manager.updateFCListFromToolResponse("- [x] B")
    const completed = send(manager, "finished")
    expect(completed).toContain("attempt_completion")
    expect(completed).not.toMatch(/focus_chain_reminder|kind=|task_progress/)
    await manager.dispose()
})

it.each([
    { minutes: 30, sample: 0, interval: 1_800_000 },
    { minutes: 30, sample: 0.5, interval: 1_980_000 },
    { minutes: 30, sample: 0.99999999, interval: 2_160_000 },
    { minutes: 2, sample: 0.5, interval: 132_000 },
])("checks in after $interval ms of active work for a $minutes-minute minimum", async ({ minutes, sample, interval }) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1000)
    const { manager, taskState } = open({
        ...DEFAULT_FOCUS_CHAIN_SETTINGS,
        progressRounds: 100,
        progressMinutes: 120,
        slowItemMinutes: minutes,
    })
    manager.setWorking(true)
    const list = "# Build\n## Checks\n- [ ] A\n- [ ] B"
    await manager.updateFCListFromToolResponse(list)
    const random = vi.spyOn(Math, "random").mockReturnValue(sample)
    const due = 1000 + interval
    clock.mockReturnValue(due - 1)
    expect(preview(manager)).toBe("")
    random.mockReturnValue(sample === 0 ? 0.5 : 0)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(due)
    const reminder = preview(manager)
    expect(reminder).toContain("phase_report")
    expect(send(manager, "check")).toBe(reminder)
    expect(preview(manager)).toBe("")
    expect(taskState.currentFocusChainChecklist).toBe(list)
    expect(taskState.consecutiveMistakeCount).toBe(0)
    expect(manager.shouldBlockNextToolCalls()).toBe(false)
    const next = due + minutes * (sample === 0 ? 66_000 : 60_000)
    clock.mockReturnValue(next - 1)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(next)
    expect(send(manager, "again")).toContain("phase_report")
    random.mockReturnValue(0)
    await manager.updateFCListFromToolResponse("- [x] A\n- [ ] B")
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(next + minutes * 60_000)
    expect(send(manager, "second")).toContain("phase_report")
    expect((await manager.updateFCListFromToolResponse("- [x] B")).kind).toBe("applied")
    expect(preview(manager)).not.toContain("phase_report")
    await manager.dispose()
})

it("keeps each item's sampled interval across switches and discards it for a new list", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(0)
    const { manager } = open({ ...DEFAULT_FOCUS_CHAIN_SETTINGS, progressMinutes: 120 })
    manager.setWorking(true)
    await manager.updateFCListFromToolResponse("# First\n## Checks\n- [ ] A\n- [ ] B")
    const random = vi.spyOn(Math, "random").mockReturnValue(0.5)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(20 * 60_000)
    await manager.updateFCListFromToolResponse("- [ ] B")
    random.mockReturnValue(0)
    clock.mockReturnValue(50 * 60_000)
    expect(send(manager, "B")).toContain("phase_report")
    await manager.updateFCListFromToolResponse("- [ ] A")
    clock.mockReturnValue(63 * 60_000 - 1)
    expect(preview(manager)).toBe("")
    clock.mockReturnValue(63 * 60_000)
    expect(send(manager, "A")).toContain("phase_report")
    await manager.updateFCListFromToolResponse("- [x] A\n- [x] B")
    await manager.updateFCListFromToolResponse("# Next\n## Checks\n- [ ] C")
    clock.mockReturnValue(93 * 60_000)
    expect(send(manager, "C")).toContain("phase_report")
    await manager.dispose()
})

it("imports legacy items without inventing time and keeps their identity on the first rename and file recreation", async () => {
    const file = getFocusChainFilePath(storage.dir, "test")
    const content = "# Legacy\r\n- [x] Done\r\n- [ ] Open\r\n"
    await writeFile(file, content)
    const db = new TaskActivityPersistence("test")
    const viewer = open(undefined, () => false, db)
    await viewer.manager.ready()
    expect(await readFile(file, "utf8")).toBe(content)
    expect((await TaskActivityPersistence.readTodos("test")).current).toBeUndefined()
    await viewer.manager.dispose()
    const first = open(undefined, undefined, db)
    const saved = (await first.manager.readPage()).current!
    expect(saved.items[0].completedAt).toBeUndefined()
    expect(saved.items[0].elapsedMs).toBeUndefined()
    expect(saved.items[1].startedAt).toBeUndefined()
    expect(saved.items[1].createdAt).toBeUndefined()
    await first.manager.dispose()
    const local = await readFile(file, "utf8")
    await writeFile(file, local.replace("Open", "Revised"))
    const second = open(undefined, undefined, db)
    const renamed = (await second.manager.readPage()).current!
    expect(renamed.items[1]).toMatchObject({ id: saved.items[1].id, text: "Revised" })
    expect(second.taskState.currentFocusChainChecklist).toBe("# Legacy\n- [x] Done\n- [ ] Revised")
    await second.manager.dispose()
    await rm(file)
    const third = open(undefined, undefined, db)
    await third.manager.setupFocusChainFileWatcher()
    try {
        expect((await third.manager.updateFCListFromToolResponse("- [x] Revised")).kind).toBe("applied")
        expect((await third.manager.readPage()).current?.items[1]).toMatchObject({ id: saved.items[1].id, checked: true })
    } finally {
        await third.manager.dispose()
        await db.close()
    }
})

it("never backfills a legacy start on load or rejection", async () => {
    await writeFile(getFocusChainFilePath(storage.dir, "test"), "# Legacy\n- [ ] Still open")
    const { manager, taskState } = open()
    expect((await manager.updateFCListFromToolResponse("# B\n## Checks\n- [ ] Wrong")).kind).toBe("rejected")
    expect(taskState.focusChainTiming).toBeUndefined()
    vi.spyOn(Date, "now").mockReturnValue(5000)
    await manager.updateFCListFromToolResponse("- [x] Still open")
    manager.dispose()
    expect((await readChecklistDocument("test")).timing).toEqual({ endedAt: 5000 })
})
