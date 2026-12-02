import path from "node:path"
import { disposeAllAntigravityAcpProcesses } from "@integrations/antigravity-acp"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { ApiProfile } from "@shared/proto/dline/profile"
import { AntigravityExecutionMode, AntigravityProviderConfig } from "@shared/proto/dline/provider/antigravity"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TaskConfig } from "../../types/TaskConfig"
import { AntigravityAcpSubagentRunner } from "../AntigravityAcpSubagentRunner"
import { createSubagentRunner } from "../createSubagentRunner"
import type { SubagentProgressUpdate } from "../SubagentExecutor"

const FAKE_SERVER_PATH = path.resolve(process.cwd(), "src/integrations/antigravity-acp/__tests__/fixtures/fake-acp-server.mjs")

const readApiProfilesMock = vi.hoisted(() => vi.fn<() => ApiProfile[]>(() => []))

vi.mock(import("@core/controller/file/getApiProfiles"), async (importOriginal) => {
    const actual = await importOriginal()
    return {
        ...actual,
        readApiProfiles: readApiProfilesMock,
    }
})

function makeProfile(mode: AntigravityExecutionMode): ApiProfile {
    return ApiProfile.create({
        id: "ag-sub-1",
        name: "ag-delegated",
        provider: "antigravity",
        modelId: "gemini-2.5-pro",
        usedFor:
            mode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT
                ? ["subagents"]
                : ["act", "plan", "subagents"],
        enabled: true,
        antigravity: AntigravityProviderConfig.create({
            executionMode: mode,
            binaryPath: FAKE_SERVER_PATH,
        }),
    })
}

function makeTaskConfig(askImpl?: (...args: unknown[]) => Promise<{ response: string }>): TaskConfig {
    return {
        taskId: "task-1",
        ulid: "ulid-1",
        cwd: process.cwd(),
        mode: "act",
        strictPlanModeEnabled: false,
        yoloModeToggled: false,
        doubleCheckCompletionEnabled: false,
        vscodeTerminalExecutionMode: "vscodeTerminal",
        enableParallelToolCalling: false,
        isSubagentExecution: false,
        autoApprovalSettings: {
            ...DEFAULT_AUTO_APPROVAL_SETTINGS,
            actions: {
                ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions,
                readFiles: true,
                editFiles: false,
            },
        },
        taskState: { operationSignal: new AbortController().signal } as never,
        callbacks: {
            ask: askImpl ?? vi.fn(async () => ({ response: "noButtonClicked" })),
        } as never,
        services: {
            stateManager: {
                getApiConfigurationForTask: () => ({
                    actModeProfileId: "parent-prof",
                    actModeProfile: "parent-prof",
                }),
            },
            ignoreController: {
                validateAccess: () => true,
                validateCommand: () => undefined,
            },
            commandPermissionController: {
                validateCommand: () => ({ allowed: true, reason: "no_config" }),
            },
        } as never,
    } as unknown as TaskConfig
}

describe("AntigravityAcpSubagentRunner (Mode B) and factory routing", () => {
    const savedEnv = { ...process.env }

    afterEach(async () => {
        process.env = { ...savedEnv }
        readApiProfilesMock.mockReset()
        await disposeAllAntigravityAcpProcesses()
    })

    it("routes Mode B profile to AntigravityAcpSubagentRunner and Mode A profile to standard SubagentRunner", () => {
        const delegatedProfile = makeProfile(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT)
        readApiProfilesMock.mockReturnValue([delegatedProfile])
        const delegatedRunner = createSubagentRunner(makeTaskConfig(), "reviewer", {
            name: "reviewer",
            description: "test reviewer",
            tools: [],
            systemPrompt: "",
            profile: "ag-delegated",
        })
        expect(delegatedRunner).toBeInstanceOf(AntigravityAcpSubagentRunner)

        const modeAProfile = makeProfile(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER)
        readApiProfilesMock.mockReturnValue([modeAProfile])
        const modeARunner = createSubagentRunner(makeTaskConfig(), "reviewer", {
            name: "reviewer",
            description: "test reviewer",
            tools: [],
            systemPrompt: "",
            profile: "ag-delegated",
        })
        expect(modeARunner).not.toBeInstanceOf(AntigravityAcpSubagentRunner)
    })

    it("executes Mode B ACP subagent and bridges auto-allowed read permission with allow_once", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "permission_probe"
        process.env.FAKE_PERMISSION_TOOL_CALL = JSON.stringify({
            toolCallId: "tc-read",
            kind: "read",
            title: "Read package.json",
            rawInput: { path: "package.json" },
        })

        const askMock = vi.fn(async () => ({ response: "yesButtonClicked" }))
        const profile = makeProfile(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT)
        const runner = new AntigravityAcpSubagentRunner(makeTaskConfig(askMock), profile, "reader", undefined, {
            allowExplicitApproval: true,
        })

        const progressEvents: SubagentProgressUpdate[] = []
        const result = await runner.run("Inspect package.json", (update) => progressEvents.push(update))

        expect(result.status).toBe("completed")
        expect(result.result).toContain('"optionId":"allow_once"')
        expect(result.stats.toolCalls).toBe(1)
        expect(result.stats.inputTokens).toBe(90)
        expect(result.stats.outputTokens).toBe(30)
        expect(result.stats.cacheReadTokens).toBe(60)
        expect(result.stats.cacheWriteTokens).toBe(10)
        expect(result.stats.contextTokens).toBeGreaterThan(0)
        expect(askMock).not.toHaveBeenCalled()
        expect(progressEvents.some((u) => u.event?.kind === "tool_call")).toBe(true)
        expect(progressEvents.some((u) => u.event?.kind === "tool_result")).toBe(true)
    })

    it("prompts user only in single foreground Mode B run and fails closed in background", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "permission_probe"
        process.env.FAKE_PERMISSION_TOOL_CALL = JSON.stringify({
            toolCallId: "tc-edit",
            kind: "edit",
            title: "Edit src/file.ts",
            rawInput: { path: "src/file.ts" },
        })

        const profile = makeProfile(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT)

        // Foreground approved -> allow_once
        const fgAsk = vi.fn(async () => ({ response: "yesButtonClicked" }))
        const fgRunner = new AntigravityAcpSubagentRunner(makeTaskConfig(fgAsk), profile, "editor", undefined, {
            allowExplicitApproval: true,
        })
        const fgRes = await fgRunner.run("Edit src/file.ts", () => {})
        expect(fgAsk).toHaveBeenCalledTimes(1)
        expect(fgRes.result).toContain('"optionId":"allow_once"')

        await disposeAllAntigravityAcpProcesses()

        // Background fail-closed -> reject_once without prompting
        const bgAsk = vi.fn(async () => ({ response: "yesButtonClicked" }))
        const bgRunner = new AntigravityAcpSubagentRunner(makeTaskConfig(bgAsk), profile, "editor", undefined, {
            allowExplicitApproval: false,
        })
        const bgRes = await bgRunner.run("Edit src/file.ts", () => {})
        expect(bgAsk).not.toHaveBeenCalled()
        expect(bgRes.result).toContain('"optionId":"reject_once"')
    })
})
