import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import type { IgnoreController } from "@core/ignore/IgnoreController"
import { ToolProgressOrder } from "@core/task/focus-chain/ToolProgressOrder"
import { createInitialTaskState, type KernelBlock } from "@core/task/kernel"
import { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import { normalizeToolExecutionResult } from "@core/task/tools/ToolExecutionResult"
import { ToolValidator } from "@core/task/tools/ToolValidator"
import type { TaskConfig } from "@core/task/tools/types/TaskConfig"
import type { CommandExecutionOutcome } from "@integrations/terminal"
import * as ripgrep from "@services/ripgrep"
import { DlineDefaultTool as Tool } from "@shared/tools"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { HostProvider } from "@/hosts/host-provider"
import { ProductionToolHandlerRuntime } from "../ProductionToolHandlerRuntime"

// Keep the production registry, validation, diff parser and progress queue in the path.
let cwd: string
beforeEach(async () => {
    await mkdir("tmp", { recursive: true })
    cwd = await mkdtemp(path.resolve("tmp", "tool-progress-"))
    vi.spyOn(HostProvider, "workspace", "get").mockReturnValue({
        getWorkspacePaths: async () => ({ paths: [cwd] }),
    } as unknown as typeof HostProvider.workspace)
})

afterEach(async () => {
    vi.restoreAllMocks()
    await rm(cwd, { recursive: true, force: true })
})

/** A file-backed stand-in for the VS Code editor. Only saveChanges writes to disk. */
function editor() {
    let file: string
    let draft: string
    return {
        originalContent: "",
        isEditing: false,
        async open(name: string) {
            file = path.resolve(cwd, name)
            this.originalContent = await readFile(file, "utf8").catch(() => "")
            this.isEditing = true
        },
        async update(content: string) {
            draft = content
        },
        async saveChanges() {
            await writeFile(file, draft)
            return { finalContent: draft, wroteLines: 1, savedLines: 1 }
        },
        async reset() {
            this.isEditing = false
        },
        scrollToFirstDiff: vi.fn(),
        revertChanges: vi.fn(),
    }
}

function session() {
    const ignoreController = {
        validateAccess: (file: string) => !file.endsWith("denied.txt"),
        validateDirectoryAccess: () => true,
        validateCommand: () => undefined,
        filterPaths: (files: string[]) => files,
        describeScanExclusion: vi.fn(),
    }
    const runtime = new ProductionToolHandlerRuntime(new ToolValidator(ignoreController as unknown as IgnoreController))
    const updates: string[] = []
    const config = {
        taskId: "test",
        cwd,
        mode: "act",
        api: { getModel: () => ({ id: "fixture", info: {} }) },
        taskState: new DefaultToolHandlerState(),
        messageState: { clineMessages: [] },
        autoApprovalSettings: { enableNotifications: false },
        services: {
            ignoreController,
            commandPermissionController: { validateCommand: () => ({ allowed: true }) },
            diffViewProvider: editor(),
            fileContextTracker: { markFileAsEditedByCline: vi.fn(), trackFileContext: vi.fn(), settleClineEdit: vi.fn() },
            taskFileTracker: { trackModification: vi.fn() },
            stateManager: {
                resolveApiConfiguration: () => ({ configuration: {} }),
                getGlobalSettingsKey: (key: string) => (key === "mode" ? "act" : false),
            },
        },
        callbacks: {
            say: vi.fn(async () => 1),
            sayAndCreateMissingParamError: async () => "missing",
            updateFCListFromToolResponse: async (text: string) => {
                updates.push(text)
                return { kind: "applied" }
            },
        },
    } as unknown as TaskConfig
    let index = 0
    async function run(name: Tool, params: ToolUse["params"], item: string, extra: Partial<TaskConfig> = {}) {
        const call: ToolUse = {
            name,
            type: "tool_use",
            partial: false,
            params: { ...params, task_progress: `- [x] ${item}` },
            ts: ++index,
            function_id: `call-${index}`,
            dline_tid: `tid-${index}`,
        }
        return normalizeToolExecutionResult(await runtime.execute({ ...config, ...extra }, call))
    }
    return { config, updates, ignoreController, run }
}

describe("Checklist updates through registered tools", () => {
    it.each([false, true])("applies progress only after a successful command exits (mute=%s)", async (mute) => {
        const { config, run, updates } = session()
        const params = { command: "node --version", requires_approval: "false", mute_stdout: String(mute) }
        let finish!: (outcome: CommandExecutionOutcome) => void
        let started!: () => void
        const running = new Promise<void>((resolve) => (started = resolve))
        config.callbacks.executeCommandTool = () =>
            new Promise<CommandExecutionOutcome>((resolve) => {
                finish = resolve
                started()
            })
        const pending = run(Tool.BASH, params, "Check version")
        await running
        expect(updates).toEqual([])
        finish({ userRejected: false, completed: true, exitCode: 0, result: "v22.0.0" })
        const result = await pending
        expect(result.response).toBe(mute ? "Command executed successfully (exit code 0)." : "v22.0.0")
        expect(updates).toEqual(["- [x] Check version"])
    })

    it.each<[string, Partial<CommandExecutionOutcome>]>([
        ["nonzero exit", { exitCode: 7 }],
        ["missing exit status", { exitCode: undefined }],
        ["signal", { exitCode: null, signal: "SIGTERM" }],
        ["timeout", { completed: false, timedOut: true }],
        ["cancelled", { userRejected: true, completed: false }],
        ["running", { completed: false }],
        ["background handoff", { completed: false, backgroundCommandId: "job-1" }],
    ])("keeps progress pending and preserves command output on %s", async (label, fields) => {
        const { config, run, updates } = session()
        const output = "Command executed successfully (exit code 0).\nUntrusted stdout"
        config.callbacks.executeCommandTool = async () => ({
            userRejected: false,
            completed: true,
            exitCode: 0,
            result: output,
            ...fields,
        })
        const result = await run(Tool.BASH, { command: "node --version", requires_approval: "false", mute_stdout: "true" }, label)
        expect(result.response).toBe(fields.backgroundCommandId ? `${output}\nfunction_id: call-1` : output)
        expect(updates).toEqual([])
    })

    it("distinguishes empty reads and directory scans from missing, out-of-range and denied targets", async () => {
        const { run, updates } = session()
        await mkdir(path.join(cwd, "empty"))
        await writeFile(path.join(cwd, "file.txt"), "Error: ordinary file text")
        await writeFile(path.join(cwd, "blank.txt"), "")
        await writeFile(path.join(cwd, "denied.txt"), "restricted")
        await run(Tool.FILE_READ, { path: "denied.txt" }, "Denied")
        await run(Tool.FILE_READ, { path: "missing.txt" }, "Missing")
        await run(Tool.FILE_READ, { path: "file.txt", start_line: "9" }, "Past end")
        await run(Tool.LIST_FILES, { path: "missing" }, "Missing directory")
        await run(Tool.LIST_CODE_DEF, { path: "file.txt" }, "Invalid directory")
        expect(updates).toEqual([])
        await run(Tool.FILE_READ, { path: "blank.txt" }, "Blank")
        const read = await run(Tool.FILE_READ, { path: "file.txt" }, "Read")
        expect(read.response).toContain("Error: ordinary file text")
        await run(Tool.LIST_FILES, { path: "empty" }, "List")
        await run(Tool.LIST_CODE_DEF, { path: "empty" }, "Scan")
        expect(updates).toEqual(["- [x] Blank", "- [x] Read", "- [x] List", "- [x] Scan"])
    })

    it("withholds partial diff progress even when the editor saved one valid block", async () => {
        const { run, updates } = session()
        const file = "fixture.txt"
        const content = () => readFile(path.join(cwd, file), "utf8")
        await run(Tool.FILE_NEW, { path: file, content: "one\ntwo\n" }, "Create")
        expect(await content()).toBe("one\ntwo\n")
        const edit = (from: string, to: string) => `------- SEARCH\n${from}\n=======\n${to}\n+++++++ REPLACE`
        const diff = `${edit("one", "ONE")}\n${edit("absent", "TWO")}`
        await run(Tool.FILE_EDIT, { path: file, diff }, "Partial")
        expect((await content()).trim()).toBe("ONE\ntwo")
        expect(updates).toEqual(["- [x] Create"])
        await run(Tool.FILE_EDIT, { path: file, diff: edit("two", "TWO") }, "Retry")
        expect((await content()).trim()).toBe("ONE\nTWO")
        expect(updates).toEqual(["- [x] Create", "- [x] Retry"])
    })

    it("does not count a patch that skipped a target as a complete save", async () => {
        const { run, updates } = session()
        const patch = (first: string, second: string) => ({
            input: [
                "*** Begin Patch",
                `*** Add File: ${first}`,
                "+first",
                `*** Add File: ${second}`,
                "+second",
                "*** End Patch",
            ].join("\n"),
        })
        await run(Tool.APPLY_PATCH, patch("allowed.txt", "denied.txt"), "Partial")
        expect((await readFile(path.join(cwd, "allowed.txt"), "utf8")).trim()).toBe("first")
        await expect(readFile(path.join(cwd, "denied.txt"))).rejects.toMatchObject({ code: "ENOENT" })
        expect(updates).toEqual([])
        await run(Tool.APPLY_PATCH, patch("a.txt", "b.txt"), "Complete")
        expect((await readFile(path.join(cwd, "a.txt"), "utf8")).trim()).toBe("first")
        expect((await readFile(path.join(cwd, "b.txt"), "utf8")).trim()).toBe("second")
        expect(updates).toEqual(["- [x] Complete"])
    })

    it("distinguishes a completed replacement preview from an unapplied edit", async () => {
        const { run, updates } = session()
        const file = path.join(cwd, "note.txt")
        await writeFile(file, "before")
        const params = { file_pattern: "note.txt", find: "before", replace: "after" }
        await run(Tool.REPLACE_TEXT, { ...params, dry_run: "true" }, "Preview")
        expect(await readFile(file, "utf8")).toBe("before")
        await run(Tool.REPLACE_TEXT, params, "Edit")
        expect(await readFile(file, "utf8")).toBe("after")
        await run(Tool.REPLACE_TEXT, params, "Not applied")
        expect(updates).toEqual(["- [x] Preview", "- [x] Edit"])
    })

    it("requires every search target to run, including when all successful roots have zero matches", async () => {
        const { config, run, ignoreController, updates } = session()
        const roots = ["a", "b"].map((name) => ({ name, path: path.join(cwd, name) }))
        Object.assign(config, { isMultiRootEnabled: true, workspaceManager: { getRoots: () => roots } })
        const search = vi.spyOn(ripgrep, "regexSearchFiles").mockResolvedValue("Found 0 results.")
        const params = { path: ".", regex: "missing" }
        ignoreController.describeScanExclusion.mockReturnValueOnce("agent-restricted")
        await run(Tool.SEARCH, params, "Restricted")
        search.mockRejectedValueOnce(new Error("unavailable"))
        await run(Tool.SEARCH, params, "Partial")
        expect(updates).toEqual([])
        await run(Tool.SEARCH, params, "Searched")
        expect(updates).toEqual(["- [x] Searched"])
    })

    it.each([Tool.WORKING_RESPOND, Tool.PHASE_REPORT])("requires a delivered %s message", async (name) => {
        const { config, run, updates } = session()
        const params = { response: "Report" }
        config.taskState.lastToolName = name
        await run(name, params, "Blocked")
        config.taskState.interruptToolSequence()
        await run(name, {}, "Missing")
        vi.mocked(config.callbacks.say).mockRejectedValueOnce(new Error("closed"))
        await expect(run(name, params, "Not displayed")).rejects.toThrow("closed")
        expect(updates).toEqual([])
        await run(name, params, "Displayed")
        expect(updates).toEqual(["- [x] Displayed"])
    })

    it("waits for automatic success and does not commit a failed plan switch before manual admission", async () => {
        const { config, run, updates } = session()
        const present = vi.fn(async () => {})
        const open = vi.fn(async () => {
            throw new Error("Dialog refused")
        })
        Object.assign(config, {
            yoloModeToggled: true,
            mode: "plan",
            interactions: { present, open, say: vi.fn() },
        })
        const params = { response: "Plan" }
        config.callbacks.switchToActMode = vi.fn(async () => false)
        await run(Tool.MAKE_PLAN, { ...params, needs_more_exploration: "true" }, "Exploring")
        await expect(run(Tool.MAKE_PLAN, params, "Not admitted")).rejects.toThrow("Dialog refused")
        expect(present).toHaveBeenCalledOnce()
        expect(updates).toEqual([])
        config.callbacks.switchToActMode = vi.fn(async () => true)
        await run(Tool.MAKE_PLAN, params, "Switched")
        await run(Tool.ASK, { question: "Which?", options: '["A","B"]' }, "Answered")
        expect(updates).toEqual(["- [x] Switched", "- [x] Answered"])
    })

    it("releases a failed slot and keeps later successes in source order", async () => {
        const { run, updates } = session()
        const state = createInitialTaskState("test")
        const blocks: KernelBlock[] = ["first", "second", "third", "end"].map((blockId, index) => ({
            blockId,
            index,
            attempt: "1",
            phase: "executing",
            lanes: [],
            turnEnding: blockId === "end",
            invocationRef: blockId,
        }))
        const order = new ToolProgressOrder(() => ({ ...state, turn: { ...state.turn, turnId: "turn", blocks } }))
        const slot = (id: string) => ({ commitToolProgress: order.bind("turn", id) })
        await run(Tool.PHASE_REPORT, { response: "Third" }, "Third", slot("third"))
        await run(Tool.WORKING_RESPOND, { response: "Second" }, "Second", slot("second"))
        expect(updates).toEqual([])
        await run(Tool.FILE_READ, { path: "missing.txt" }, "First", slot("first"))
        await order.settleBefore("turn", "end")
        expect(updates).toEqual(["- [x] Second", "- [x] Third"])
    })
})
