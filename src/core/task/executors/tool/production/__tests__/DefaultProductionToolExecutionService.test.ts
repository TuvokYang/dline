import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ContextBudgetLedger } from "@core/context/context-management/context-budget-ledger"
import * as hookExecutor from "@core/hooks/hook-executor"
import { PreviewService } from "@core/preview/PreviewService"
import { InstanceLayout } from "@core/storage/instance"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { MAX_TOOL_RESULT_TEXT_BYTES } from "@shared/content-limits"
import { ShowMessageType } from "@shared/proto/dline/host/window"
import { WebToolsMode } from "@shared/proto/dline/provider/common"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, vi } from "vitest"
import { HostProvider } from "@/hosts/host-provider"
import { replayDurableToolResult } from "../../../../DurableToolResult"
import type { ToolInvocationEnvelope } from "../../../../stores/payload/TaskPayloadEnvelopes"
import { FilesystemOperationToolHandler } from "../../../../tools/handlers/FilesystemOperationToolHandler"
import { GenerateExplanationToolHandler } from "../../../../tools/handlers/GenerateExplanationToolHandler"
import { ReadPreviewToolHandler } from "../../../../tools/handlers/PreviewRead"
import { PreviewToolHandler } from "../../../../tools/handlers/PreviewToolHandler"
import { ToolExecutorCoordinator } from "../../../../tools/ToolExecutorCoordinator"
import type { TaskConfig } from "../../../../tools/types/TaskConfig"
import { createDeniedSurface } from "../../ToolDomainSurface"
import {
    applyRepeatedCallGuard,
    DefaultProductionToolExecutionService,
    type ProductionToolConfigFactory,
} from "../DefaultProductionToolExecutionService"
import type { ProductionToolHandlerRuntime } from "../ProductionToolHandlerRuntime"

const REFUSAL = "Unexpected handler result"

const INVOCATION: ToolInvocationEnvelope = {
    kind: "tool_invocation",
    toolName: DlineDefaultTool.WEB_SEARCH,
    input: { query: "test" },
    functionId: "dline_function_01",
    dlineTid: "dline_tid_01",
    presentationId: 1,
    isNativeToolCall: false,
}

const SUMMARY: ToolInvocationEnvelope = {
    ...INVOCATION,
    toolName: DlineDefaultTool.SUMMARIZE_TASK,
    input: { context: "SECRET_SUMMARY" },
}

/** The task facts the handler service reads around every call. */
function toolConfig(extra: Partial<TaskConfig> = {}): TaskConfig {
    return {
        taskState: { consecutiveMistakeCount: 0, consecutiveIdenticalToolCount: 0, lastToolName: "", lastToolParams: "" },
        services: { stateManager: { getGlobalSettingsKey: () => 4 } },
        ...extra,
    } as unknown as TaskConfig
}

function configFactory(extra: Partial<TaskConfig> = {}, cwd = process.cwd()): ProductionToolConfigFactory {
    return {
        create: () => toolConfig(extra),
        readAdmissionSnapshot: () => ({
            taskId: "task-1",
            cwd,
            workspaceRoots: [cwd],
            settings: DEFAULT_AUTO_APPROVAL_SETTINGS,
            blanket: {},
        }),
    }
}

/** Real value-only admission for service tests; their handler effects remain isolated. */
function admittedCoordinator(): ToolExecutorCoordinator {
    const coordinator = new ToolExecutorCoordinator()
    for (const name of [
        DlineDefaultTool.SUMMARIZE_TASK,
        DlineDefaultTool.QNA_RESPOND,
        DlineDefaultTool.FILE_NEW,
        DlineDefaultTool.WEB_SEARCH,
        DlineDefaultTool.USE_SUBAGENT,
        DlineDefaultTool.USE_SUBAGENTS,
    ]) {
        coordinator.register({ name, getDescription: (block) => `[${block.name}]`, execute: async () => REFUSAL })
    }
    return coordinator
}

function budgetInvocationInput(toolName: string): ToolInvocationEnvelope["input"] {
    if (toolName === DlineDefaultTool.QNA_RESPOND) return { response: "Continue with the task" }
    if (toolName === DlineDefaultTool.USE_SUBAGENT) return { task: "Inspect the source" }
    if (toolName === DlineDefaultTool.USE_SUBAGENTS) return { subagents: [{ task: "Inspect the source" }] }
    return INVOCATION.input
}

/** A distinct sentinel makes it observable if a refused call ever reaches the handler. */
function refusingRuntime(): ProductionToolHandlerRuntime {
    return {
        coordinator: admittedCoordinator(),
        execute: async () => REFUSAL,
        restoreSubagentRetry: async () => false,
    } as unknown as ProductionToolHandlerRuntime
}

async function execute(invocation: ToolInvocationEnvelope): Promise<string> {
    const service = new DefaultProductionToolExecutionService({
        taskId: "task-1",
        config: configFactory(),
        runtime: refusingRuntime(),
    })
    const result = await service.execute({
        command: { commandId: "command-1", turnId: "turn-1", dlineTid: invocation.dlineTid, invocationRef: "ref-1" },
        invocation,
        surface: createDeniedSurface("detached_domain"),
    })
    expect(result).toMatchObject({ failed: true, failure: { stage: "authorization", code: "explicit_instruction_missing" } })
    expect(result.content).not.toContain("SECRET_SUMMARY")
    return result.content
}

describe("DefaultProductionToolExecutionService", () => {
    // The provider boundary kept this call in history as the markup the model
    // wrote, so the refusal must reach the model as prose rather than as a result
    // paired with a call id the provider never issued.
    it("persists the result of a call that was never recorded so it replays as prose", async () => {
        const content = await execute({ ...SUMMARY, resultReplay: "text" })

        expect(replayDurableToolResult(content)).toEqual([
            { type: "text", text: expect.stringMatching(/^\[summarize_task\] Result:\n.*explicit_instruction_missing/s) },
        ])
    })

    it("persists the result of a recorded call as a result paired with that call", async () => {
        const content = await execute(SUMMARY)

        // A string result opens with the call it answers, as main sends it.
        expect(replayDurableToolResult(content)).toEqual([
            {
                type: "tool_result",
                function_id: "dline_function_01",
                dline_tid: "dline_tid_01",
                is_error: true,
                content: expect.stringMatching(/^\[summarize_task\] Result:\n.*explicit_instruction_missing/s),
            },
        ])
    })

    // A conversational reply is the user's text returned as the tool's result,
    // so nothing upstream bounds it; an unbounded reply rides along in every
    // later request and alone can push the conversation past its window.
    it("bounds an oversized handler result to the canonical tool result limit", async () => {
        const reply = `<feedback>\n${"x".repeat(MAX_TOOL_RESULT_TEXT_BYTES * 2)}\n</feedback>`
        const service = new DefaultProductionToolExecutionService({
            taskId: "task-1",
            config: configFactory(),
            runtime: {
                coordinator: admittedCoordinator(),
                execute: async () => reply,
                restoreSubagentRetry: async () => false,
            } as unknown as ProductionToolHandlerRuntime,
        })

        const { content } = await service.execute({
            command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
            invocation: { ...INVOCATION, toolName: "qna_respond", input: budgetInvocationInput("qna_respond") },
            surface: createDeniedSurface("detached_domain"),
        })

        const [result] = replayDurableToolResult(content) ?? []
        const text = result?.type === "tool_result" && typeof result.content === "string" ? result.content : ""
        expect(text.startsWith("[qna_respond] Result:\n<feedback>\n")).toBe(true)
        expect(text.includes("[OUTPUT TRUNCATED:")).toBe(true)
        expect(Buffer.byteLength(text, "utf8")).toBeLessThanOrEqual(MAX_TOOL_RESULT_TEXT_BYTES)
    })

    it("reuses the manual approval anchor timestamp for the handler lifecycle row", async () => {
        let receivedPresentationTs: number | undefined
        const runtime = {
            coordinator: admittedCoordinator(),
            execute: async (_config: TaskConfig, block: { ts?: number }) => {
                receivedPresentationTs = block.ts
                return REFUSAL
            },
            restoreSubagentRetry: async () => false,
        } as unknown as ProductionToolHandlerRuntime
        const service = new DefaultProductionToolExecutionService({
            taskId: "task-1",
            config: {
                ...configFactory(),
                create: () =>
                    toolConfig({
                        messageState: {
                            clineMessages: [
                                {
                                    ts: 99,
                                    type: "ask",
                                    ask: "tool",
                                    interactionId: "approval:dline_tid_01",
                                },
                            ],
                        },
                    } as unknown as Partial<TaskConfig>),
            },
            runtime,
        })

        await service.execute({
            command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
            invocation: INVOCATION,
            surface: createDeniedSurface("detached_domain"),
        })

        expect(receivedPresentationTs).toBe(99)
    })

    /** The row a manual approval drew for INVOCATION, which every terminal write of the call must reuse. */
    const approvalRow = { ts: 99, type: "ask", ask: "tool", interactionId: "approval:dline_tid_01" }

    it("fails closed before the handler when a workspace junction widens to an external target", async () => {
        const temporaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dline-tool-boundary-"))
        try {
            const workspace = path.join(temporaryRoot, "workspace")
            const external = path.join(temporaryRoot, "external")
            const linked = path.join(workspace, "linked-outside")
            await fs.mkdir(workspace)
            await fs.mkdir(external)
            await fs.symlink(external, linked, process.platform === "win32" ? "junction" : "dir")
            const executeHandler = vi.fn(async () => "must not execute")
            const say = vi.fn(async () => 99)
            const service = new DefaultProductionToolExecutionService({
                taskId: "task-1",
                config: configFactory(
                    { callbacks: { say }, messageState: { clineMessages: [approvalRow] } } as unknown as Partial<TaskConfig>,
                    workspace,
                ),
                runtime: {
                    coordinator: admittedCoordinator(),
                    execute: executeHandler,
                    restoreSubagentRetry: async () => false,
                } as unknown as ProductionToolHandlerRuntime,
            })
            const invocation: ToolInvocationEnvelope = {
                ...INVOCATION,
                toolName: DlineDefaultTool.FILE_NEW,
                input: { path: path.relative(workspace, path.join(linked, "proof.txt")), content: "proof" },
            }

            const result = await service.execute({
                command: { commandId: "command-1", turnId: "turn-1", dlineTid: invocation.dlineTid, invocationRef: "ref-1" },
                invocation,
                surface: createDeniedSurface("detached_domain"),
            })

            expect(executeHandler).not.toHaveBeenCalled()
            expect(result).toMatchObject({ failed: true, failure: { stage: "authorization", code: "scope_widened" } })
            expect(JSON.stringify(replayDurableToolResult(result.content))).toContain("[scope_widened]")
            await expect(fs.stat(path.join(external, "proof.txt"))).rejects.toMatchObject({ code: "ENOENT" })
            // The approved row shows the refusal itself instead of staying an answered approval.
            expect(say).toHaveBeenCalledOnce()
            expect(say).toHaveBeenCalledWith(
                "error",
                expect.stringContaining("[scope_widened]"),
                undefined,
                undefined,
                false,
                approvalRow.ts,
            )
        } finally {
            await fs.rm(temporaryRoot, { recursive: true, force: true })
        }
    })

    it.each([true, false])("records the filesystem result once when PreToolUse cancels: %s", async (cancel) => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "dline-fs-hook-"))
        const entry = path.join(cwd, "fixture.txt")
        const retained = path.join(cwd, "retained.txt")
        const states: string[] = []
        const hook = vi.spyOn(hookExecutor, "executeHook").mockResolvedValue({ cancel, wasCancelled: false })
        try {
            await fs.writeFile(entry, "to be deleted")
            await fs.writeFile(retained, "leave alone")
            const state = {
                ...toolConfig().taskState,
                didEditFile: false,
                operationSignal: new AbortController().signal,
                fileReadCache: new Map([
                    [entry.toLowerCase(), {}],
                    [retained.toLowerCase(), {}],
                ]),
            }
            const trackModification = vi.fn()
            const trackFileContext = vi.fn()
            const say = vi.fn(async (_type: string, text?: string) => {
                states.push(JSON.parse(text ?? "{}").filesystemOperation.status)
                return approvalRow.ts
            })
            const coordinator = admittedCoordinator()
            const handler = new FilesystemOperationToolHandler()
            coordinator.register(handler)
            const service = new DefaultProductionToolExecutionService({
                taskId: "task-1",
                config: configFactory(
                    {
                        api: { getModel: () => ({ id: "fixture" }) },
                        taskState: state,
                        services: {
                            stateManager: {
                                getGlobalSettingsKey: (key: string) => (key === "hooksEnabled" ? true : 4),
                                getSettingsKeyForTask: () => "act",
                                resolveApiConfiguration: () => ({ configuration: {} }),
                            },
                            taskFileTracker: { trackModification },
                            fileContextTracker: { trackFileContext },
                        },
                        callbacks: {
                            say,
                            holdToolRow: async (
                                row: { filesystemOperation: { status: string; isSafe?: boolean } },
                                ts: number,
                            ) => {
                                states.push(`${row.filesystemOperation.status}:${ts}:${row.filesystemOperation.isSafe}`)
                                return ts
                            },
                            moveToTrash: (file: string) => fs.rename(file, path.join(cwd, "recycled")),
                            clearActiveHookExecution: async () => {},
                            cancelTask: async () => states.push("teardown"),
                        },
                        messageState: { clineMessages: [approvalRow] },
                    } as unknown as Partial<TaskConfig>,
                    cwd,
                ),
                runtime: {
                    coordinator,
                    execute: (...args: Parameters<typeof handler.execute>) => handler.execute(...args),
                } as unknown as ProductionToolHandlerRuntime,
            })
            const result = await service.execute({
                command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
                invocation: {
                    ...INVOCATION,
                    toolName: DlineDefaultTool.FILESYSTEM_OPERATION,
                    input: {
                        operation: "delete",
                        path: "fixture.txt",
                        access: "write",
                        scope: "workspace",
                        is_safe: false,
                        requires_approval: true,
                    },
                },
                surface: createDeniedSurface("detached_domain"),
            })

            expect(states).toEqual([`running:${approvalRow.ts}:false`, ...(cancel ? ["cancelled", "teardown"] : ["completed"])])
            expect(say).toHaveBeenCalledWith("tool", expect.any(String), undefined, undefined, false, approvalRow.ts)
            expect(say.mock.calls).toHaveLength(1)
            expect(JSON.parse(say.mock.calls[0][1] ?? "{}").filesystemOperation).toMatchObject({
                entryKind: "file",
                isSafe: false,
                counts: { removed: cancel ? 0 : 1 },
            })
            expect(state.didEditFile).toBe(!cancel)
            expect(state.fileReadCache.has(entry.toLowerCase())).toBe(cancel)
            expect(state.fileReadCache.has(retained.toLowerCase())).toBe(true)
            expect(trackFileContext).not.toHaveBeenCalled()
            if (cancel) {
                expect(result).toMatchObject({ failed: true, failure: { code: "hook_cancelled" } })
                await expect(fs.readFile(entry, "utf8")).resolves.toBe("to be deleted")
                expect(trackModification).not.toHaveBeenCalled()
            } else {
                expect(result.failed).toBeUndefined()
                expect(replayDurableToolResult(result.content)).toMatchObject([
                    { type: "tool_result", content: expect.stringContaining('"status":"completed"') },
                ])
                await expect(fs.stat(entry)).rejects.toMatchObject({ code: "ENOENT" })
                await expect(fs.readFile(path.join(cwd, "recycled"), "utf8")).resolves.toBe("to be deleted")
                expect(trackModification).toHaveBeenCalledWith(entry)
            }
        } finally {
            hook.mockRestore()
            await fs.rm(cwd, { recursive: true, force: true })
        }
    })

    it("reports the reviewed root and actual replacement even when deletion starts with a child file", async () => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "dline-fs-display-"))
        const directory = path.join(cwd, "bundle.js")
        const target = path.join(cwd, "target")
        const source = path.join(cwd, "LICENSE")
        const say = vi.fn(async (_type: string, _text: string) => approvalRow.ts)
        const handler = new FilesystemOperationToolHandler()
        const coordinator = admittedCoordinator()
        coordinator.register(handler)
        const service = new DefaultProductionToolExecutionService({
            taskId: "task-1",
            config: configFactory(
                {
                    taskState: {
                        ...toolConfig().taskState,
                        operationSignal: new AbortController().signal,
                        fileReadCache: new Map(),
                    },
                    services: {
                        stateManager: { getGlobalSettingsKey: (key: string) => (key === "hooksEnabled" ? false : 4) },
                        taskFileTracker: { trackModification: vi.fn(), markWorkspaceScanRequired: vi.fn() },
                        fileContextTracker: { trackFileContext: vi.fn() },
                    },
                    callbacks: { say, moveToTrash: (file: string) => fs.rename(file, path.join(cwd, "recycled")) },
                    messageState: { clineMessages: [approvalRow] },
                } as unknown as Partial<TaskConfig>,
                cwd,
            ),
            runtime: {
                coordinator,
                execute: (...args: Parameters<typeof handler.execute>) => handler.execute(...args),
            } as unknown as ProductionToolHandlerRuntime,
        })
        async function run(input: ToolInvocationEnvelope["input"]) {
            say.mockClear()
            await service.execute({
                command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
                invocation: {
                    ...INVOCATION,
                    toolName: DlineDefaultTool.FILESYSTEM_OPERATION,
                    input: { access: "write", scope: "workspace", is_safe: false, requires_approval: true, ...input },
                },
                surface: createDeniedSurface("detached_domain"),
            })
            return JSON.parse(say.mock.calls[0][1]).filesystemOperation
        }
        try {
            await fs.mkdir(directory)
            await fs.writeFile(path.join(directory, "child"), "content")
            await fs.writeFile(source, "keep")
            await fs.symlink(directory, target, process.platform === "win32" ? "junction" : "dir")
            const copy = { operation: "copy", path: "LICENSE", destination_path: "target", overwrite: true }
            expect(await run(copy)).toMatchObject({ status: "completed", entryKind: "file", removedDestination: "link" })
            expect(await fs.readFile(target, "utf8")).toBe("keep")
            expect(await run({ ...copy, destination_path: "new" })).not.toHaveProperty("removedDestination")
            const remove = { operation: "delete", path: "bundle.js" }
            expect(await run(remove)).toMatchObject({ status: "failed", failureCode: "not_empty", entryKind: "directory" })
            expect(await run({ ...remove, recursive: true })).toMatchObject({
                status: "completed",
                entryKind: "directory",
                counts: { removed: 2 },
            })
            await expect(fs.stat(directory)).rejects.toMatchObject({ code: "ENOENT" })
        } finally {
            await fs.rm(cwd, { recursive: true, force: true })
        }
    })

    it("notifies once for an invalid explanation without creating a chat row or notifying on cancellation", async () => {
        const showMessage = vi.fn(async () => undefined)
        const host = vi
            .spyOn(HostProvider, "window", "get")
            .mockReturnValue({ showMessage } as unknown as typeof HostProvider.window)
        const say = vi.fn()
        const controller = new AbortController()
        const runtime = refusingRuntime()
        runtime.coordinator.register(new GenerateExplanationToolHandler())
        const config = configFactory({
            taskState: { ...toolConfig().taskState, operationSignal: controller.signal },
            services: { stateManager: { getUiLanguagePreference: () => "en" } },
            callbacks: { say },
        } as unknown as Partial<TaskConfig>)
        const service = new DefaultProductionToolExecutionService({ taskId: "task-1", config, runtime })
        const run = (dlineTid: string) =>
            service.execute({
                command: { commandId: dlineTid, turnId: "turn-1", dlineTid, invocationRef: dlineTid },
                invocation: { ...INVOCATION, toolName: DlineDefaultTool.GENERATE_EXPLANATION, dlineTid, input: {} },
                surface: createDeniedSurface("detached_domain"),
            })
        try {
            const result = await run("missing-title")
            expect(result.failure).toMatchObject({ stage: "validation", code: "invalid_parameters" })
            expect(result.content).toContain("title")
            expect(showMessage).toHaveBeenCalledExactlyOnceWith({
                type: ShowMessageType.ERROR,
                message: expect.stringContaining("title"),
            })
            controller.abort()
            await run("cancelled")
            expect(showMessage).toHaveBeenCalledOnce()
            expect(say).not.toHaveBeenCalled()
        } finally {
            host.mockRestore()
        }
    })

    it("renders direct SVG and an approved workspace file but not an ignored file", async () => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "preview-input-"))
        const previews = new PreviewService(new InstanceLayout(path.join(cwd, "task")), "task", { canWrite: () => true })
        const render = new PreviewToolHandler()
        const coordinator = admittedCoordinator()
        coordinator.register(render)
        const say = vi.fn(async (_kind: string, _text: string) => 99)
        const config = configFactory(
            {
                cwd,
                previews,
                services: {
                    ignoreController: { validateAccess: (name: string) => !name.endsWith("hidden.html") },
                    stateManager: { getGlobalSettingsKey: () => false },
                },
                taskState: { ...toolConfig().taskState, operationSignal: new AbortController().signal },
                callbacks: { say },
                messageState: { clineMessages: [] },
            } as unknown as Partial<TaskConfig>,
            cwd,
        )
        const runtime = {
            coordinator,
            execute: (task: TaskConfig, block: Parameters<typeof render.execute>[1]) => render.execute(task, block),
        } as unknown as ProductionToolHandlerRuntime
        const service = new DefaultProductionToolExecutionService({ taskId: "task", config, runtime })
        const run = (dlineTid: string, input: ToolInvocationEnvelope["input"]) =>
            service.execute({
                command: { commandId: dlineTid, turnId: "turn-1", dlineTid, invocationRef: dlineTid },
                invocation: { ...INVOCATION, dlineTid, toolName: render.name, input },
                surface: createDeniedSurface("detached_domain"),
            })
        try {
            const html = "<h1>Workspace file</h1>"
            await fs.writeFile(path.join(cwd, "page.html"), html)
            await fs.writeFile(path.join(cwd, "hidden.html"), "<p>private</p>")
            await run("direct", { content: '<svg viewBox="0 0 10 10"><circle r="4"/></svg>' })
            const svg = JSON.parse(say.mock.calls[0][1]).preview
            expect(svg.mediaFormat).toBe("svg")
            expect(decodeURIComponent(svg.inline.src.split(",")[1])).toContain('<circle r="4"/>')
            const result = await run("file", { path: "page.html" })
            expect(result.failed).toBeUndefined()
            expect(JSON.parse(say.mock.calls[1][1]).preview.inline).toMatchObject({ kind: "html", html })
            expect(JSON.stringify(result.content)).not.toContain(html)
            const denied = await run("ignored", { path: "hidden.html" })
            expect(denied.failed).toBe(true)
            expect(JSON.stringify(say.mock.calls)).not.toContain("private")
            say.mockClear()
            const missing = await run("missing", { path: "media/lost.webm" })
            expect(missing.failed).toBe(true)
            expect(JSON.parse(say.mock.calls[0][1]).preview).toEqual({ videoError: "path_missing", path: "media/lost.webm" })

            const video = Buffer.alloc(300_000, 0x6a)
            await fs.writeFile(path.join(cwd, "clip.mp4"), video)
            const linked = await run("video", { path: "clip.mp4" })
            expect(linked.failed).toBeUndefined()
            const card = JSON.parse(say.mock.calls[1][1]).preview
            expect(card).toMatchObject({ mediaFormat: "mp4", inline: { kind: "linked_video", path: "clip.mp4" } })
            expect(say.mock.calls[1][1].length).toBeLessThan(1024)
            expect(linked.content.length).toBeLessThan(2048)
            const ref = { previewId: card.previewId, versionId: card.versionId }
            const reopened = new PreviewService(new InstanceLayout(path.join(cwd, "task")), "task")
            await expect(reopened.read(ref)).resolves.toMatchObject({ files: [], videoPath: "clip.mp4" })
            await expect(reopened.readFile(ref, "clip.mp4")).rejects.toMatchObject({ code: "version_missing" })
            const saved = await fs.readFile(path.join(cwd, "task", "artifacts", "previews", "versions.json"), "utf8")
            expect(saved.length).toBeLessThan(4096)
            expect(saved).not.toContain(JSON.stringify(cwd).slice(1, -1))
        } finally {
            previews.stopWriting()
            await previews.drain()
            await fs.rm(cwd, { recursive: true, force: true })
        }
    })

    it("publishes and reads an exact preview revision through approved tool execution", async () => {
        const cwd = await fs.mkdtemp(path.join(os.tmpdir(), "dline-preview-tools-"))
        const layout = new InstanceLayout(path.join(cwd, "task-1"))
        const previews = new PreviewService(layout, "task-1", { canWrite: () => true })
        const render = new PreviewToolHandler()
        const read = new ReadPreviewToolHandler()
        const coordinator = admittedCoordinator()
        coordinator.register(render)
        coordinator.register(read)
        const say = vi.fn(async (_kind: string, _text: string) => 99)
        const runtime = {
            coordinator,
            execute: (config: TaskConfig, block: Parameters<typeof render.execute>[1]) =>
                coordinator.getHandler(block.name)?.execute(config, block),
        } as unknown as ProductionToolHandlerRuntime
        const config = configFactory(
            {
                previews,
                taskState: { ...toolConfig().taskState, operationSignal: new AbortController().signal },
                callbacks: { say },
                messageState: { clineMessages: [approvalRow] },
            } as unknown as Partial<TaskConfig>,
            cwd,
        )
        const execution = new DefaultProductionToolExecutionService({ taskId: "task-1", config, runtime })
        const run = (toolName: DlineDefaultTool, input: ToolInvocationEnvelope["input"]) =>
            execution.execute({
                command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
                invocation: { ...INVOCATION, toolName, input },
                surface: createDeniedSurface("detached_domain"),
            })
        try {
            const change = {
                kind: "create",
                title: "Fixture",
                framework: "html",
                files: [{ path: "index.html", content: "before\n<p>Read only this line</p>\nafter" }],
            }
            const renderInput = { change: JSON.stringify(change), run: true }
            const saved = await run(render.name, renderInput)
            expect(saved.failed).toBeUndefined()
            expect(say).toHaveBeenCalledOnce()
            const { preview } = JSON.parse(say.mock.calls[0][1])
            const [publication] = replayDurableToolResult(saved.content) ?? []
            if (publication?.type !== "tool_result" || typeof publication.content !== "string")
                throw new Error("Missing preview publication")
            expect(JSON.parse(publication.content.slice(publication.content.indexOf("{")))).toMatchObject({
                status: "saved",
                versionId: preview.versionId,
                run: "not_started",
            })
            expect(preview).toMatchObject({
                title: "Fixture",
                framework: "html",
                inline: { kind: "html", html: change.files[0].content, styles: [] },
            })
            expect(JSON.stringify(saved.content)).not.toContain("Read only this line")
            const ref = { preview_id: preview.previewId, version_id: preview.versionId }
            const result = await run(render.name, { ...ref, path: "index.html", start_line: 2, end_line: 2 })
            expect((await run(read.name, ref)).failed).toBeUndefined()
            const [toolResult] = replayDurableToolResult(result.content) ?? []
            expect(toolResult).toMatchObject({ type: "tool_result", content: expect.any(String) })
            if (toolResult?.type !== "tool_result" || typeof toolResult.content !== "string")
                throw new Error("Missing preview result")
            expect(JSON.parse(toolResult.content.slice(toolResult.content.indexOf("{")))).toMatchObject({
                previewId: preview.previewId,
                versionId: preview.versionId,
                path: "index.html",
                start: 2,
                end: 2,
                totalLines: 3,
                text: "<p>Read only this line</p>",
            })
            await expect(run(read.name, { ...ref, path: "../notes.txt" })).resolves.toMatchObject({
                failed: true,
                failure: { stage: "validation" },
            })
            say.mockClear()
            const replay = await run(DlineDefaultTool.LEGACY_RENDER_UI, renderInput)
            expect(replay.failed).toBeUndefined()
            expect(say).toHaveBeenCalledOnce()
            expect(JSON.parse(say.mock.calls[0][1]).preview).toEqual(preview)
            const [replayed] = replayDurableToolResult(replay.content) ?? []
            if (replayed?.type !== "tool_result" || typeof replayed.content !== "string")
                throw new Error("Missing replayed preview result")
            expect(JSON.parse(replayed.content.slice(replayed.content.indexOf("{")))).toMatchObject({
                versionId: preview.versionId,
                run: "not_started",
            })
            await expect(fs.stat(path.join(cwd, "index.html"))).rejects.toMatchObject({ code: "ENOENT" })
        } finally {
            previews.stopWriting()
            await previews.drain()
            await fs.rm(cwd, { recursive: true, force: true })
        }
    })

    it("ends a hosted Web Search call it cannot route on the call's own approval row", async () => {
        const say = vi.fn(async () => 99)
        const executeHandler = vi.fn(async () => "must not execute")
        const service = new DefaultProductionToolExecutionService({
            taskId: "task-1",
            config: configFactory({
                api: { getProviderId: () => "openai" },
                callbacks: { say },
                messageState: { clineMessages: [approvalRow] },
                webSearchRoutingPlan: { route: "hosted", mode: WebToolsMode.WEB_TOOLS_MODE_FORCE_REMOTE },
            } as unknown as Partial<TaskConfig>),
            runtime: {
                coordinator: admittedCoordinator(),
                execute: executeHandler,
                restoreSubagentRetry: async () => false,
            } as unknown as ProductionToolHandlerRuntime,
        })

        const result = await service.execute({
            command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
            invocation: {
                ...INVOCATION,
                toolName: DlineDefaultTool.WEB_SEARCH,
                input: { query: "dline" },
                isNativeToolCall: true,
            },
            surface: createDeniedSurface("detached_domain"),
        })

        expect(executeHandler).not.toHaveBeenCalled()
        expect(result).toMatchObject({ failed: true, failure: { stage: "routing", code: "hosted_fallback_unavailable" } })
        expect(say).toHaveBeenCalledOnce()
        expect(say).toHaveBeenCalledWith("tool", expect.stringContaining('"status":"failed"'), undefined, undefined, false, 99)
    })

    it("lets the local search that takes over a hosted call explain the fallback on the call's row", async () => {
        const say = vi.fn(async () => 99)
        let handedOver: TaskConfig | undefined
        const service = new DefaultProductionToolExecutionService({
            taskId: "task-1",
            config: configFactory({
                api: { getProviderId: () => "openai" },
                callbacks: { say },
                coordinator: { has: () => true },
                messageState: { clineMessages: [approvalRow] },
                webToolsEnabled: true,
                webSearchRoutingPlan: { route: "hosted", mode: WebToolsMode.WEB_TOOLS_MODE_AUTO, localFallbackAvailable: true },
            } as unknown as Partial<TaskConfig>),
            runtime: {
                coordinator: admittedCoordinator(),
                execute: async (config: TaskConfig) => {
                    handedOver = config
                    return "local results"
                },
                restoreSubagentRetry: async () => false,
            } as unknown as ProductionToolHandlerRuntime,
        })

        await service.execute({
            command: { commandId: "command-1", turnId: "turn-1", dlineTid: INVOCATION.dlineTid, invocationRef: "ref-1" },
            invocation: {
                ...INVOCATION,
                toolName: DlineDefaultTool.WEB_SEARCH,
                input: { query: "dline" },
                isNativeToolCall: true,
            },
            surface: createDeniedSurface("detached_domain"),
        })

        // No card of its own: the local search writes the call's row and carries the notice.
        expect(say).not.toHaveBeenCalled()
        expect(handedOver?.webSearchRoutingPlan?.route).toBe("local")
        expect(handedOver?.webSearchFallbackNotice).toContain("falling back to Dline local Web Search")
    })
})

describe("DefaultProductionToolExecutionService context budget", () => {
    function replayedText(content: string): string {
        const [block] = replayDurableToolResult(content) ?? []
        return String((block as { content?: unknown } | undefined)?.content ?? "")
    }

    function budgetedService(
        occupied: number,
        contextWindow: number,
        results: Promise<string>[],
        options: { readonly toolName?: string; readonly config?: Partial<TaskConfig> } = {},
    ) {
        const ledger = new ContextBudgetLedger({
            contextWindow: () => contextWindow,
            occupiedTokens: () => occupied,
            tokenPerByte: () => 0.25,
        })
        const leases: unknown[] = []
        let call = 0
        const service = new DefaultProductionToolExecutionService({
            taskId: "task-1",
            config: configFactory(options.config),
            runtime: {
                coordinator: admittedCoordinator(),
                execute: async (config: TaskConfig) => {
                    leases.push(config.contextBudget)
                    return results[call++]
                },
                restoreSubagentRetry: async () => false,
            } as unknown as ProductionToolHandlerRuntime,
            contextBudget: ledger,
        })
        const run = (dlineTid: string) =>
            service.execute({
                command: { commandId: dlineTid, turnId: "turn-1", dlineTid, invocationRef: dlineTid },
                invocation: {
                    ...INVOCATION,
                    toolName: options.toolName ?? INVOCATION.toolName,
                    input: budgetInvocationInput(options.toolName ?? INVOCATION.toolName),
                    dlineTid,
                    functionId: `function-${dlineTid}`,
                },
                surface: createDeniedSurface("detached_domain"),
            })
        return { ledger, leases, run }
    }

    function deferred() {
        let resolve!: (value: string) => void
        const promise = new Promise<string>((done) => {
            resolve = done
        })
        return { promise, resolve }
    }

    it("gives parallel calls only the round's budget and counts each result as it is produced", async () => {
        // 100K window, 87.5K occupied: the round may take 80% of the 12.5K left, 10K tokens (40 KB).
        const first = deferred()
        const second = deferred()
        const { ledger, leases, run } = budgetedService(87_500, 100_000, [first.promise, second.promise])

        const firstRun = run("tid-a")
        const secondRun = run("tid-b")
        await vi.waitFor(() => expect(leases).toHaveLength(2))
        expect(leases.every(Boolean)).toBe(true)
        expect(ledger.snapshot().activeConsumers).toBe(2)

        first.resolve("a".repeat(100_000))
        const firstText = replayedText((await firstRun).content)
        const stagedAfterFirst = ledger.snapshot().stagedTokens
        second.resolve("b".repeat(100_000))
        const secondText = replayedText((await secondRun).content)

        expect(Buffer.byteLength(firstText) <= 20 * 1024).toBe(true)
        expect(stagedAfterFirst).toBe(Math.ceil(Buffer.byteLength(firstText) * 0.25))
        expect(firstText.includes("near its budget")).toBe(true)
        expect(secondText.includes("[OUTPUT TRUNCATED:")).toBe(true)
        expect(ledger.snapshot().stagedTokens <= 10_000).toBe(true)
        expect(ledger.snapshot().activeConsumers).toBe(0)
    })

    it("leaves a result whole while the window has room", async () => {
        const { ledger, run } = budgetedService(0, 1_000_000, [Promise.resolve("c".repeat(10_000))])

        const text = replayedText((await run("tid-c")).content)

        expect(text).toBe(`[web_search] Result:\n${"c".repeat(10_000)}`)
        expect(ledger.snapshot().stagedTokens).toBe(Math.ceil(Buffer.byteLength(text) * 0.25))
    })

    it("keeps the user's reply to a conversational call whole after the round's budget is spent", async () => {
        // 100K window, 125K occupied: the round has nothing left to share out.
        const reply = "<feedback>\nWORK_CONTEXT_AUTO_COMPACT_CONTINUE\n</feedback>"
        const { ledger, run } = budgetedService(125_000, 100_000, [Promise.resolve(reply)], { toolName: "qna_respond" })

        const text = replayedText((await run("tid-reply")).content)

        expect(text).toContain(reply)
        expect(ledger.snapshot().stagedTokens).toBe(Math.ceil(Buffer.byteLength(text) * 0.25))
    })

    it("holds a subagent result for after compaction once less than the yield margin is left", async () => {
        const publish = vi.fn(async () => undefined)
        // 100K window, 98K occupied: 2K left, below the 3K yield margin.
        const { ledger, run } = budgetedService(98_000, 100_000, [Promise.resolve("subagent final result")], {
            toolName: "use_subagents",
            config: { backgroundResults: { publish } } as unknown as Partial<TaskConfig>,
        })

        const text = replayedText((await run("tid-d")).content)

        expect(text.includes("[DEFERRED]")).toBe(true)
        expect(text.includes("subagent final result")).toBe(false)
        expect(publish).toHaveBeenCalledOnce()
        const [delivery] = publish.mock.calls[0] as unknown as [{ entryId: string; producerKind: string; text: string }]
        expect(delivery.entryId).toBe("background:subagent-deferred:tid-d:attempt:1")
        expect(delivery.producerKind).toBe("subagent_batch")
        expect(delivery.text.startsWith("# Background Results\n## Deferred Subagent Results\n")).toBe(true)
        expect(delivery.text.includes("(function_id function-tid-d) Result:")).toBe(true)
        expect(delivery.text.endsWith("subagent final result")).toBe(true)
        // Only the notice entered the conversation, so only the notice is staged.
        expect(ledger.snapshot().stagedTokens).toBe(Math.ceil(Buffer.byteLength(text) * 0.25))
    })

    it("returns a subagent result directly while the conversation has room", async () => {
        const publish = vi.fn(async () => undefined)
        const { run } = budgetedService(0, 1_000_000, [Promise.resolve("subagent final result")], {
            toolName: "use_subagent",
            config: { backgroundResults: { publish } } as unknown as Partial<TaskConfig>,
        })

        const text = replayedText((await run("tid-e")).content)

        expect(text.endsWith("subagent final result")).toBe(true)
        expect(publish).not.toHaveBeenCalled()
    })

    it("never holds the result of a tool other than a subagent", async () => {
        const publish = vi.fn(async () => undefined)
        const { run } = budgetedService(98_000, 100_000, [Promise.resolve("short")], {
            config: { backgroundResults: { publish } } as unknown as Partial<TaskConfig>,
        })

        const text = replayedText((await run("tid-f")).content)

        expect(text.includes("[DEFERRED]")).toBe(false)
        expect(publish).not.toHaveBeenCalled()
    })
})

describe("applyRepeatedCallGuard", () => {
    const read = { name: "read_file", params: { path: "README.md" } } as Parameters<typeof applyRepeatedCallGuard>[1]

    it("latches the mistake limit on the fifth identical call after the handler reset it", () => {
        const config = toolConfig()
        const results: unknown[] = []
        for (let call = 1; call <= 5; call++) {
            config.taskState.consecutiveMistakeCount = 0
            results.push(applyRepeatedCallGuard(config, read, "contents"))
            expect(config.taskState.consecutiveMistakeCount).toBe(call === 5 ? 4 : 0)
        }

        expect(results[2]).toContain("3 times consecutively with identical arguments")
        expect(results[3]).toBe("contents")
    })

    it("restarts the run when the arguments change", () => {
        const config = toolConfig()
        for (let call = 1; call <= 4; call++) applyRepeatedCallGuard(config, read, "contents")
        applyRepeatedCallGuard(config, { ...read, params: { path: "other.md" } }, "contents")

        expect(config.taskState.consecutiveMistakeCount).toBe(0)
        expect(config.taskState.consecutiveIdenticalToolCount).toBe(1)
    })

    it("appends the soft warning as a text block to structured results", () => {
        const config = toolConfig()
        let response: unknown
        for (let call = 1; call <= 3; call++) {
            response = applyRepeatedCallGuard(config, read, [{ type: "text", text: "contents" }])
        }

        expect(response).toEqual([
            { type: "text", text: "contents" },
            { type: "text", text: expect.stringContaining("identical arguments") },
        ])
    })
})
