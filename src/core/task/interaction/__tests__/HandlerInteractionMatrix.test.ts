import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import { showSystemNotification } from "@integrations/notifications"
import { ShowMessageType } from "@shared/proto/dline/host/window"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, vi } from "vitest"
import { taskApiResolver } from "@/test/task-api-resolver"
import { resolveToolInteractionPolicy } from "../../executors/tool/production/ToolInteractionPolicy"
import { AskFollowupQuestionToolHandler } from "../../tools/handlers/AskFollowupQuestionToolHandler"
import { ExecuteCommandToolHandler } from "../../tools/handlers/ExecuteCommandToolHandler"
import { FocusChainHandler } from "../../tools/handlers/FocusChainHandler"
import { GenerateExplanationToolHandler } from "../../tools/handlers/GenerateExplanationToolHandler"
import { PhaseReportHandler } from "../../tools/handlers/PhaseReportHandler"
import { QnaRespondHandler } from "../../tools/handlers/QnaRespondHandler"
import { SpawnTaskHandler } from "../../tools/handlers/SpawnTaskHandler"
import { WorkingRespondHandler } from "../../tools/handlers/WorkingRespondHandler"
import { DefaultToolHandlerState } from "../../tools/state/ToolHandlerState"
import type { TaskConfig } from "../../tools/types/TaskConfig"

const notices = vi.hoisted(() => vi.fn(async () => undefined))
vi.mock("@/hosts/host-provider", () => ({ HostProvider: { window: { showMessage: notices } } }))
vi.mock("@core/controller/task/explainChangesShared", () => ({}))

vi.mock("@core/prompts/i18n", () => ({
    getPrompt: vi.fn(() => "prompt"),
    renderPrompt: vi.fn(() => "prompt"),
}))

vi.mock("@core/prompts/responses", async (importOriginal) => ({
    formatResponse: {
        ...(await importOriginal<typeof import("@core/prompts/responses")>()).formatResponse,
        toolResult: vi.fn((text: string) => text),
        toolDenied: vi.fn(() => "denied"),
        invalidFollowup: () => "invalid follow-up",
        toolError: vi.fn((text: string) => text),
    },
}))

vi.mock("@integrations/notifications", () => ({
    showApprovalNotification: vi.fn(async () => undefined),
    showSystemNotification: vi.fn(),
}))

vi.mock("../../tools/utils/ToolHookUtils", () => ({
    ToolHookUtils: { runPreToolUseIfEnabled: vi.fn(async () => undefined) },
}))

/** Create one stable tool-use block. */
function block(name: DlineDefaultTool, params: Record<string, string>): ToolUse {
    return {
        type: "tool_use",
        name,
        params,
        partial: false,
        ts: 100,
        function_id: `function-${name}`,
        dline_tid: `tid-${name}`,
    } as ToolUse
}

/** Create a focused handler configuration with typed interaction ports. */
function config(
    outcome: { actionId: string; text?: string; selection?: string[] } = { actionId: "reply", text: "feedback" },
): TaskConfig {
    const open = vi.fn(async () => ({
        actionId: outcome.actionId,
        draft: { text: outcome.text ?? "", images: [], files: [] },
        selection: outcome.selection ? { values: outcome.selection } : undefined,
    }))
    return {
        taskId: "task-1",
        ulid: "ulid-1",
        cwd: process.cwd(),
        mode: "act",
        isSubagentExecution: false,
        taskState: Object.assign(new DefaultToolHandlerState(), { lastToolName: "read_file" }),
        interactions: { open, complete: open, say: vi.fn(async () => undefined) },
        admissionOutcome: {
            source: "manual",
            actionId: outcome.actionId,
            draft: { text: outcome.text ?? "", images: [], files: [] },
            selection: outcome.selection ? { values: outcome.selection } : undefined,
        },
        callbacks: {
            askAsk: vi.fn(async () => {
                throw new Error("legacy ask must not be called")
            }),
            say: vi.fn(async () => 100),
            sayAndCreateMissingParamError: vi.fn(async () => "missing"),
            updateTodos: vi.fn(async () => ({ kind: "applied" })),
            updateClineMessage: vi.fn(async () => undefined),
        } as unknown as TaskConfig["callbacks"],
        messageState: { clineMessages: [], updateTaskHistory: vi.fn(async () => []) } as unknown as TaskConfig["messageState"],
        autoApprovalSettings: { actions: { focusChain: false } } as TaskConfig["autoApprovalSettings"],
    } as unknown as TaskConfig
}

describe("handler interaction matrix", () => {
    it("reports an explanation failure once outside chat and preserves its model response", async () => {
        const task = config()
        const detail = "Explanation configuration unavailable"
        Object.assign(task, {
            services: {
                stateManager: {
                    getUiLanguagePreference: () => "zh-CN",
                    resolveApiConfiguration: () => {
                        throw new Error(detail)
                    },
                },
            },
        })
        const call = block(DlineDefaultTool.GENERATE_EXPLANATION, { title: "Example", from_ref: "HEAD" })
        const response = await new GenerateExplanationToolHandler().execute(task, call)
        expect(response).toContain(detail)
        expect(notices).toHaveBeenCalledExactlyOnceWith({ type: ShowMessageType.ERROR, message: expect.stringContaining(detail) })
        expect(task.callbacks.say).not.toHaveBeenCalled()
        expect(task.interactions.open).not.toHaveBeenCalled()
    })

    it("rejects an unfinished options list before automatic presentation, notification or a live dialog", async () => {
        const task = config()
        const present = vi.fn()
        Object.assign(task.interactions, { present })
        Object.assign(task, { yoloModeToggled: true })
        task.autoApprovalSettings.enableNotifications = true
        vi.mocked(showSystemNotification).mockClear()
        const call = block(DlineDefaultTool.ASK, { question: "Which?", options: '["One", "Two"' })
        const result = await resolveToolInteractionPolicy(task, call)
        expect(result).toBeUndefined()
        await new AskFollowupQuestionToolHandler().execute(task, call)
        expect(task.taskState.consecutiveMistakeCount).toBe(1)
        expect(present).not.toHaveBeenCalled()
        expect(task.interactions.open).not.toHaveBeenCalled()
        expect(showSystemNotification).not.toHaveBeenCalled()
    })

    it("preserves choices verbatim and accepts a different typed reply", async () => {
        const task = config({ actionId: "reply", text: "Only docs" })
        task.autoApprovalSettings.enableNotifications = true
        vi.mocked(showSystemNotification).mockClear()
        const question = "Which workspace?"
        const options = ["All workspaces", "I will provide a path"]
        const call = block(DlineDefaultTool.ASK, { question, options: JSON.stringify(options) })
        const result = await new AskFollowupQuestionToolHandler().execute(task, call)
        expect(task.interactions.open).toHaveBeenCalledWith(
            expect.objectContaining({ kind: "followup", presentation: JSON.stringify({ question, options }) }),
        )
        expect(showSystemNotification).toHaveBeenCalledWith(
            expect.objectContaining({ message: question, target: { taskId: "task-1", messageTs: 100 } }),
        )
        expect(result).toBe("<feedback>\nOnly docs\n</feedback>")
        expect(task.callbacks.updateClineMessage).not.toHaveBeenCalled()
    })

    it("resumes a legacy question without choices or another notification", async () => {
        const task = config()
        task.autoApprovalSettings.enableNotifications = true
        vi.mocked(showSystemNotification).mockClear()
        const call = block(DlineDefaultTool.ASK, { question: "Path?" })
        const result = await new AskFollowupQuestionToolHandler().continueInteraction(task, call, {
            actionId: "reply",
            draft: { text: "docs/guide", images: [], files: [] },
        })
        expect(result).toBe("<feedback>\ndocs/guide\n</feedback>")
        expect(task.interactions.open).not.toHaveBeenCalled()
        expect(showSystemNotification).not.toHaveBeenCalled()
    })

    it("opens Q&A as qna_response", async () => {
        const taskConfig = config()
        await new QnaRespondHandler().execute(taskConfig, block(DlineDefaultTool.QNA_RESPOND, { response: "Answer" }))
        expect(taskConfig.interactions.open).toHaveBeenCalledWith(
            expect.objectContaining({ kind: "qna_response", presentation: JSON.stringify({ response: "Answer" }) }),
        )
    })

    it("leaves working_respond task_progress updates to the central executor", async () => {
        const taskConfig = config()
        taskConfig.callbacks.updateFCListFromToolResponse = vi.fn(async () => ({ kind: "ignored" as const }))

        await new WorkingRespondHandler().execute(
            taskConfig,
            block(DlineDefaultTool.WORKING_RESPOND, {
                response: "Starting implementation",
                task_progress: "# Plan\n- [ ] Implement",
            }),
        )

        expect(taskConfig.callbacks.updateFCListFromToolResponse).not.toHaveBeenCalled()
    })

    it.each<{ label: string; params: Record<string, string> }>([
        { label: "a report", params: { response: "Working" } },
        { label: "a recorded request for acknowledgment", params: { response: "Working", requires_acknowledgment: "true" } },
    ])("presents $label as say only, never as an interaction", async ({ params }) => {
        const taskConfig = config()
        await new PhaseReportHandler().execute(taskConfig, block(DlineDefaultTool.PHASE_REPORT, params))
        // The report finalizes the row it streamed (same timestamp) instead of appending another.
        expect(taskConfig.callbacks.say).toHaveBeenCalledWith(
            "tool",
            JSON.stringify({ tool: "statusUpdate", content: "Working" }),
            undefined,
            undefined,
            false,
            100,
        )
        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
    })

    it("does not open spawn approval inside the admitted handler", async () => {
        const taskConfig = config({ actionId: "reject" })
        await new SpawnTaskHandler().execute(
            taskConfig,
            block(DlineDefaultTool.SPAWN_TASK, { task: "Child", mode: "plan", context: "Context" }),
        )
        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
    })

    it("executes an admitted command without opening another approval", async () => {
        const taskConfig = config({ actionId: "approve" })
        Object.assign(taskConfig, {
            api: { getModel: vi.fn(() => ({ id: "test-model" })) },
            services: {
                stateManager: {
                    resolveApiConfiguration: taskApiResolver(taskConfig.taskId),
                    getGlobalSettingsKey: vi.fn(() => "act"),
                },
                commandPermissionController: { validateCommand: vi.fn(() => ({ allowed: true })) },
                ignoreController: { validateDirectoryAccess: vi.fn(() => true), validateCommand: vi.fn(() => undefined) },
            },
            autoApprover: { shouldAutoApproveTool: vi.fn(() => [false, false]) },
            autoApprovalSettings: { enableNotifications: false },
            isMultiRootEnabled: false,
        })
        taskConfig.callbacks.ask = vi.fn(async () => ({ response: "yesButtonClicked" as const }))
        taskConfig.callbacks.executeCommandTool = vi.fn(async () => ({
            userRejected: false,
            result: "ok",
            completed: true,
            exitCode: 0,
            signal: null,
        }))

        await new ExecuteCommandToolHandler().execute(
            taskConfig,
            block(DlineDefaultTool.BASH, { command: "echo ok", requires_approval: "true" }),
        )

        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
        expect(taskConfig.callbacks.executeCommandTool).toHaveBeenCalled()
    })

    it("forces external workdirectories through approval and executes without a cd prefix", async () => {
        const boundaryRoot = await fs.mkdtemp(path.join(os.tmpdir(), "dline-command-boundary-"))
        const workspaceDirectory = path.join(boundaryRoot, "workspace")
        const externalDirectory = path.join(boundaryRoot, "external")
        await Promise.all([fs.mkdir(workspaceDirectory), fs.mkdir(externalDirectory)])
        try {
            const taskConfig = config({ actionId: "approve" })
            Object.assign(taskConfig, {
                cwd: workspaceDirectory,
                api: { getModel: vi.fn(() => ({ id: "test-model" })) },
                services: {
                    stateManager: {
                        resolveApiConfiguration: taskApiResolver(taskConfig.taskId),
                        getGlobalSettingsKey: vi.fn(() => "act"),
                    },
                    commandPermissionController: { validateCommand: vi.fn(() => ({ allowed: true })) },
                    ignoreController: {
                        validateDirectoryAccess: vi.fn(() => true),
                        validateCommand: vi.fn(() => undefined),
                    },
                },
                autoApprover: { shouldAutoApproveTool: vi.fn(() => [true, true]) },
                autoApprovalSettings: { enableNotifications: false },
                isMultiRootEnabled: false,
            })
            taskConfig.callbacks.executeCommandTool = vi.fn(async () => ({
                userRejected: false,
                result: "ok",
                completed: true,
                exitCode: 0,
                signal: null,
            }))

            await new ExecuteCommandToolHandler().execute(
                taskConfig,
                block(DlineDefaultTool.BASH, {
                    command: "echo ok",
                    requires_approval: "false",
                    workdirectory: externalDirectory,
                }),
            )

            const canonicalDirectory = await fs.realpath(externalDirectory)
            expect(taskConfig.interactions.open).not.toHaveBeenCalled()
            expect(taskConfig.callbacks.executeCommandTool).toHaveBeenCalledWith(
                "echo ok",
                expect.any(Number),
                expect.objectContaining({ workdirectory: canonicalDirectory }),
            )
        } finally {
            await fs.rm(boundaryRoot, { recursive: true, force: true })
        }
    })

    it("keeps long auto-approved commands silent and reads the latest timeout on each launch", async () => {
        let configuredTimeout = 1800
        const taskConfig = config({ actionId: "approve" })
        Object.assign(taskConfig, {
            api: { getModel: vi.fn(() => ({ id: "test-model" })) },
            services: {
                stateManager: {
                    resolveApiConfiguration: taskApiResolver(taskConfig.taskId),
                    getGlobalSettingsKey: vi.fn((key: string) =>
                        key === "mode" ? "act" : key === "terminalCommandTimeoutSeconds" ? configuredTimeout : undefined,
                    ),
                },
                commandPermissionController: { validateCommand: vi.fn(() => ({ allowed: true })) },
                ignoreController: { validateDirectoryAccess: vi.fn(() => true), validateCommand: vi.fn(() => undefined) },
            },
            autoApprover: { shouldAutoApproveTool: vi.fn(() => [true, true]) },
            admissionOutcome: undefined,
            autoApprovalSettings: { enableNotifications: true },
            isMultiRootEnabled: false,
        })
        taskConfig.callbacks.executeCommandTool = vi.fn(async () => {
            await vi.advanceTimersByTimeAsync(60_000)
            return { userRejected: false, result: "ok", completed: true, exitCode: 0, signal: null }
        })
        vi.mocked(showSystemNotification).mockClear()
        vi.useFakeTimers()
        try {
            await new ExecuteCommandToolHandler().execute(
                taskConfig,
                block(DlineDefaultTool.BASH, { command: "echo first", requires_approval: "false" }),
            )
            configuredTimeout = 3600
            await new ExecuteCommandToolHandler().execute(
                taskConfig,
                block(DlineDefaultTool.BASH, { command: "echo second", requires_approval: "false", synchronous: "true" }),
            )
            expect(showSystemNotification).not.toHaveBeenCalled()
        } finally {
            vi.useRealTimers()
        }

        expect(taskConfig.callbacks.executeCommandTool).toHaveBeenNthCalledWith(
            1,
            "echo first",
            1800,
            expect.objectContaining({ synchronous: false }),
        )
        expect(taskConfig.callbacks.executeCommandTool).toHaveBeenNthCalledWith(
            2,
            "echo second",
            3600,
            expect.objectContaining({ synchronous: true }),
        )
    })

    it("terminates only the execute_command identified by function_id", async () => {
        const taskConfig = config()
        taskConfig.callbacks.killCommandTool = vi.fn(async () => ({
            activityId: "command-activity",
            cancelled: true,
            command: "npm install",
        }))

        await new ExecuteCommandToolHandler(DlineDefaultTool.KILL_COMMAND).execute(
            taskConfig,
            block(DlineDefaultTool.KILL_COMMAND, { function_id: "function-execute-command" }),
        )

        expect(taskConfig.callbacks.killCommandTool).toHaveBeenCalledWith("function-execute-command")
        expect(taskConfig.callbacks.say).toHaveBeenCalledWith(
            "tool",
            JSON.stringify({
                tool: "killCommand",
                path: "npm install",
                content: "prompt",
                activityId: "command-activity",
            }),
            undefined,
            undefined,
            false,
            100,
        )
    })

    it("rejects interaction opening without canonical dline identity", async () => {
        const taskConfig = config()
        const missingIdentity = block(DlineDefaultTool.QNA_RESPOND, { response: "Answer" })
        delete (missingIdentity as Partial<typeof missingIdentity>).dline_tid

        await expect(new QnaRespondHandler().execute(taskConfig, missingIdentity)).rejects.toThrow(
            "Canonical tool interaction is missing dlineTid",
        )
        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
    })

    it("rejects a TODO list replacement without any valid items", async () => {
        const taskConfig = config()
        const result = await new FocusChainHandler().execute(
            taskConfig,
            block(DlineDefaultTool.CHANGE_TODO_LIST, { new_plan: "# Empty plan\n## Phase", reason: "Change" }),
        )

        expect(result).toBe("prompt")
        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
        expect(taskConfig.callbacks.updateTodos).not.toHaveBeenCalled()
    })

    it("rejects a TODO list replacement without the required Title", async () => {
        const taskConfig = config()
        const result = await new FocusChainHandler().execute(
            taskConfig,
            block(DlineDefaultTool.CHANGE_TODO_LIST, { new_plan: "## Phase\n- [ ] First", reason: "Change" }),
        )

        expect(result).toBe("prompt")
        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
        expect(taskConfig.callbacks.updateTodos).not.toHaveBeenCalled()
    })

    it("keeps the current TODO list when no proposed items are approved", async () => {
        const taskConfig = config({ actionId: "approve", selection: [] })
        const result = await new FocusChainHandler().execute(
            taskConfig,
            block(DlineDefaultTool.CHANGE_TODO_LIST, { new_plan: "# Plan\n- [ ] First", reason: "Change" }),
        )

        expect(result).toBe("prompt")
        expect(taskConfig.callbacks.updateTodos).not.toHaveBeenCalled()
    })

    it("applies TODO-list selection with canonical block identity", async () => {
        const taskConfig = config({ actionId: "approve", selection: ["1"] })
        taskConfig.todoSource = {
            turnId: "t",
            blockId: "tid-change_todo_list",
            functionId: "function-change_todo_list",
            generation: 2,
            index: 3,
            attempt: "a",
            tool: DlineDefaultTool.CHANGE_TODO_LIST,
        }
        taskConfig.todoRevision = 7
        await new FocusChainHandler().execute(
            taskConfig,
            block(DlineDefaultTool.CHANGE_TODO_LIST, { new_plan: "# Plan\n- [ ] First\n- [ ] Second", reason: "Change" }),
        )
        expect(taskConfig.interactions.open).not.toHaveBeenCalled()
        expect(taskConfig.callbacks.updateTodos).toHaveBeenCalledWith("# Plan\n- [ ] Second", taskConfig.todoSource, 7)
    })
})
