import * as profileStore from "@core/controller/file/getApiProfiles"
import * as modelRegistry from "@core/model-registry/profile-models"
import { createCanonicalAskRow } from "@core/task/ask-row"
import { materializeToolInvocation } from "@core/task/executors/tool/production/DefaultProductionToolExecutionService"
import { InMemoryToolApprovalFeedbackLedger } from "@core/task/executors/tool/ToolApprovalFeedbackLedger"
import { ToolCommandExecutor } from "@core/task/executors/tool/ToolCommandExecutor"
import { createDeniedSurface } from "@core/task/executors/tool/ToolDomainSurface"
import { TurnToolScheduler } from "@core/task/executors/tool/TurnToolScheduler"
import { type Command, createInitialTaskState, hydrate, type TaskEvent, type TaskState, transition } from "@core/task/kernel"
import type { MessageStateHandler } from "@core/task/message-state"
import type { ActiveTaskSession } from "@core/task/session/ActiveTaskSession"
import { TaskInteractionOwner } from "@core/task/session/TaskInteractionOwner"
import { TaskToolExecutionOwner, type TaskToolExecutionOwnerOptions } from "@core/task/session/TaskToolExecutionOwner"
import { TaskShell } from "@core/task/shell/TaskShell"
import { InMemoryTaskPayloadStore } from "@core/task/stores/InMemoryRuntimeStores"
import { decodeTaskPayload, encodeTaskPayload } from "@core/task/stores/payload/TaskPayloadCodec"
import type { ToolInvocationEnvelope } from "@core/task/stores/payload/TaskPayloadEnvelopes"
import { SpawnTaskHandler } from "@core/task/tools/handlers/SpawnTaskHandler"
import { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import type { UiMessage } from "@shared/ExtensionMessage"
import { ModelInfo } from "@shared/proto/dline/models"
import { ApiProfile } from "@shared/proto/dline/profile"
import { DispatchInteractionRequest, type SpawnTaskChoice } from "@shared/proto/dline/task"
import type { Settings } from "@shared/storage/state-keys"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { dispatchInteraction } from "../dispatchInteraction"
import { ControllerTaskSpawnLauncher } from "../host/ControllerTaskSpawnLauncher"

const host = vi.hoisted(() => ({
    init: vi.fn<Controller["initTask"]>(),
    flush: vi.fn(async () => {}),
    split: vi.fn(() => false),
    parent: vi.fn(() => ({ configuration: { actModeProfileId: "act-only", actModeProfile: "Act" } })),
    record: vi.fn(),
    dispose: vi.fn(async () => {}),
}))
vi.mock("@/hosts/vscode/VscodeWebviewPanelProvider", () => ({
    VscodeWebviewPanelProvider: class {
        controller = {
            initTask: host.init,
            stateManager: {
                flushTaskSettings: host.flush,
                getWorkspaceSettingsKey: host.split,
                resolveApiConfiguration: host.parent,
            },
        }
        createPanel = async () => {}
        dispose = host.dispose
    },
}))
vi.mock("@core/orchestrator/OrchestratorController", () => ({
    OrchestratorController: { getInstance: () => ({ recordSpawn: host.record }) },
}))

const privateModel = ModelInfo.create({
    id: "privateModel",
    capabilities: { supportsReasoning: true, thinking: { supported: true, mode: "effort", effortLevels: ["high", "xhigh"] } },
})
const budget = ModelInfo.create({
    id: "budget",
    capabilities: { supportsReasoning: true, thinking: { supported: true, mode: "budget", canDisable: true, maxBudget: 8192 } },
})
const profiles = [
    ApiProfile.create({
        id: "chosen-id",
        name: "private-name",
        modelId: "base",
        provider: "openai",
        openai: { serviceTierEnabled: true },
        apiKey: "never-copy-this",
        enabled: true,
        usedFor: ["act", "plan"],
    }),
    ApiProfile.create({ id: "act-only", enabled: true, usedFor: ["act"] }),
    ApiProfile.create({
        id: "plan-only",
        provider: "gemini",
        apiKey: "never-copy-this",
        name: "Plan",
        modelId: "budget",
        enabled: true,
        usedFor: ["plan"],
    }),
    ApiProfile.create({
        id: "disabled-reasoning",
        provider: "openai",
        apiKey: "never-copy-this",
        name: "Disabled reasoning",
        modelId: "budget",
        openai: { reasoning: { enableThinking: false } },
        enabled: true,
        usedFor: ["act"],
    }),
    ApiProfile.create({ id: "disabled", enabled: false, usedFor: ["plan"] }),
]
const choice = { profileId: "chosen-id", modelId: "privateModel", effort: "xhigh", serviceTier: "priority" }

afterEach(() => vi.restoreAllMocks())

beforeEach(() => {
    vi.clearAllMocks()
    vi.spyOn(profileStore, "readApiProfiles").mockReturnValue(profiles)
    vi.spyOn(modelRegistry, "runtimeCatalog").mockReturnValue({ defaultModelId: "base", models: { privateModel, budget } })
    host.init.mockImplementation(async (_task, _images, _files, _history, _settings, options) => {
        await options?.beforeStart?.("child")
        return "child"
    })
})

async function opening(mode: "act" | "plan", restored = false) {
    const payloads = new InMemoryTaskPayloadStore()
    const input = { task: "Review", mode, context: "Offline", profileId: "forged", effort: "forged" }
    const invocation: ToolInvocationEnvelope = {
        kind: "tool_invocation",
        toolName: "spawn_task",
        functionId: "call",
        dlineTid: "peer",
        presentationId: 10,
        isNativeToolCall: true,
        input,
    }
    const invocationRef = await payloads.put(encodeTaskPayload(invocation))
    const initial = createInitialTaskState("parent")
    const interactionId = "approval:peer"
    const presentationRef = JSON.stringify({ task: input.task, mode, context: input.context })
    let state: TaskState = {
        ...initial,
        revision: 4,
        flow: { phase: "waiting" },
        dialog: {
            approvalsByBlock: {
                peer: {
                    interactionId,
                    turnId: "turn",
                    blockId: "peer",
                    kind: "tool_approval",
                    status: "awaiting",
                    presentationAsk: "spawn_task",
                    presentationRef,
                    receiverGeneration: 0,
                    createdRevision: 2,
                    actionRules: ["approve", "reject"].map((actionId) => ({ actionId, payloadPolicy: "draft" })),
                },
            },
        },
        turn: {
            ...initial.turn,
            turnId: "turn",
            manualApprovalBlockIds: ["peer"],
            blocks: [
                {
                    blockId: "peer",
                    index: 0,
                    phase: "awaiting_approval",
                    lanes: [],
                    attempt: "one",
                    turnEnding: false,
                    invocationRef,
                },
            ],
        },
    }
    if (restored) state = hydrate({ taskId: "parent", snapshot: state, journalTail: { seq: 0 }, openReason: "resume" }).state
    const commands: Command[] = []
    const runtime = {
        getState: () => state,
        waitForDurable: async () => {},
        async submit(event: TaskEvent) {
            const result = transition(state, event)
            if (result.kind === "rejected") return result
            state = result.state
            commands.push(...result.commands)
            return { ...result, receipt: { durable: Promise.resolve() } }
        },
    }
    const rows = [createCanonicalAskRow("spawn_task", presentationRef, 52, interactionId)]
    const messages = {
        clineMessages: rows,
        finalizeClineMessage: async (row: UiMessage) => {
            rows[rows.findIndex((entry) => entry.ts === row.ts)] = row
            return row
        },
        flushUiMessages: async () => {},
    } as unknown as MessageStateHandler
    const interactions = new TaskInteractionOwner(messages, payloads)
    const approvalFeedback = new InMemoryToolApprovalFeedbackLedger()
    const session = {
        taskId: "parent",
        taskInstanceId: "opening",
        writable: true,
        state: runtime.getState,
        task: new TaskShell(runtime as never, {} as never),
        inputs: { reviewReply: async () => undefined },
        owners: { interactions, toolExecution: { presentDenial: async () => {} } },
        messages,
        approvalFeedback,
        payloads,
    } as unknown as ActiveTaskSession
    interactions.bind(session)
    const parent = { planModeProfileId: "parent-id", planModeProfile: "parent-name" }
    const stateManager = {
        getGlobalSettingsKey: () => undefined,
        getGlobalStateKey: () => undefined,
        getCanonicalSettingsKey: () => false,
        resolveApiConfiguration: vi.fn(() => ({ configuration: parent })),
    }
    const owner = new TaskToolExecutionOwner({
        taskId: "parent",
        taskIncarnationId: "opening",
        cwd: process.cwd(),
        stateManager,
        settings: { mode: "act" },
        api: { current: () => ({ getProviderId: () => "mock", getModel: () => ({ id: "model", info: {} }) }) },
        readState: runtime.getState,
        readCapabilityToggles: () => ({}),
        readTurnAuthority: () => undefined,
        services: { stateManager },
        toolState: new DefaultToolHandlerState(),
        peerTaskSpawner: new ControllerTaskSpawnLauncher({ parentTaskId: "parent", context: {} as never }),
        interactions,
        messages,
        payloads,
        approvalFeedback,
    } as unknown as TaskToolExecutionOwnerOptions)
    const results: string[] = []
    const tools = new ToolCommandExecutor(
        {
            surface: createDeniedSurface("detached_domain"),
            scheduler: new TurnToolScheduler({ readConfiguredLimit: () => undefined }),
            runner: {
                release: async () => {},
                async runBlock(command) {
                    const call = decodeTaskPayload<ToolInvocationEnvelope>(await payloads.read(command.invocationRef))
                    const config = owner.create({ coordinator: {} as never, command, invocation: call })
                    results.push(JSON.stringify(await new SpawnTaskHandler().execute(config, materializeToolInvocation(call))))
                    return undefined
                },
            },
        },
        runtime as never,
    )
    async function answer(
        spawnChoice?: SpawnTaskChoice,
        actionId = "approve",
        taskInstanceId = "opening",
        selection?: { values: string[] },
    ) {
        const request = DispatchInteractionRequest.create({
            taskId: "parent",
            taskInstanceId,
            interactionId,
            turnId: "turn",
            stateRevision: state.revision,
            actionId,
            draft: { text: "" },
            spawnChoice,
            ...(selection ? { selection } : {}),
        })
        const wire = DispatchInteractionRequest.encode(request).finish()
        return dispatchInteraction({ task: session } as Controller, DispatchInteractionRequest.decode(wire))
    }
    async function run(): Promise<Partial<Settings> | undefined> {
        for (const command of commands.splice(0)) if (command.type === "tool.run") await tools.execute(command)
        return host.init.mock.calls[0]?.[4]
    }
    return { answer, run, rows, results, parent, approvalFeedback, state: runtime.getState, stateManager }
}

it("binds a restored PLAN approval to one child only and keeps launch choices out of feedback", async () => {
    const h = await opening("plan", true)
    expect((await h.answer(choice, "approve", "old-opening")).accepted).toBe(false)
    expect((await h.answer(choice)).accepted).toBe(true)
    const decided = h.state()
    const selectionRef = decided.turn.blocks.find((block) => block.blockId === "peer")?.approvalSelectionRef
    expect(selectionRef).toBeDefined()
    const restoredState = hydrate({
        taskId: "parent",
        snapshot: decided,
        journalTail: { seq: 0 },
        openReason: "resume",
    }).state
    expect(restoredState.turn.blocks.find((block) => block.blockId === "peer")?.approvalSelectionRef).toBe(selectionRef)
    expect((await h.answer({ profileId: "act-only" })).accepted).toBe(false)
    expect(await h.run()).toEqual({
        mode: "plan",
        planModeProfileId: "chosen-id",
        actModeProfileId: "chosen-id",
        planModeProfile: "private-name",
        actModeProfile: "private-name",
        planModeModelOverride: "privateModel",
        planModeReasoningOverrideKind: "effort",
        planModeReasoningOverrideEffort: "xhigh",
        planModeServiceTierOverrideKind: "tier",
        planModeServiceTierOverrideTier: "priority",
    })
    expect(host.init).toHaveBeenCalledOnce()
    expect(host.flush).toHaveBeenCalledWith("child")
    expect(host.record).toHaveBeenCalledWith("parent", "child")
    expect(h.parent).toEqual({ planModeProfileId: "parent-id", planModeProfile: "parent-name" })
    expect(h.stateManager.resolveApiConfiguration).not.toHaveBeenCalled()
    expect(h.rows).toMatchObject([{ ts: 52, interactionId: "approval:peer" }])
    expect(JSON.parse(h.rows[0].text ?? "{}")).toEqual({
        task: "Review",
        mode: "plan",
        context: "Offline",
        approved: { name: "private-name", model: "privateModel", level: "xhigh", tier: "priority" },
    })
    expect(h.approvalFeedback.take("peer")).toBeUndefined()
    expect(h.results[0]).toContain("child")
    expect(h.results[0]).not.toMatch(/private|chosen-id|xhigh|priority|never-copy-this/)
})

it("reports disabled reasoning without inventing a default effort or budget", async () => {
    const h = await opening("act")
    expect((await h.answer({ profileId: "disabled-reasoning" })).accepted).toBe(true)
    await h.run()
    expect(JSON.parse(h.rows[0].text ?? "{}").approved).toEqual({
        name: "Disabled reasoning",
        model: "budget",
        budget: 0,
    })
})

it("rejects an ordinary dialog selection on a spawn approval without consuming it", async () => {
    const h = await opening("act")
    expect(await h.answer(undefined, "approve", "opening", { values: ["forged"] })).toMatchObject({
        accepted: false,
        result: "invalid_payload",
    })
    expect(h.state().dialog.approvalsByBlock.peer.status).toBe("awaiting")
})

it("rejects invalid settings without consuming the approval and preserves an explicit zero budget", async () => {
    const h = await opening("act")
    for (const bad of [
        { profileId: "private-name" },
        { profileId: "deleted" },
        { profileId: "disabled" },
        { ...choice, modelId: "bad\nid" },
        { ...choice, effort: "unsupported" },
        { ...choice, budgetTokens: 1 },
        { ...choice, serviceTier: "unexpected" },
        { profileId: choice.profileId, modelId: "budget", budgetTokens: 8193 },
    ]) {
        expect(await h.answer(bad)).toMatchObject({ accepted: false, result: "invalid_spawn_choice" })
    }
    expect(h.state().dialog.approvalsByBlock.peer.status).toBe("awaiting")
    expect((await h.answer({ profileId: choice.profileId, modelId: "budget", budgetTokens: 0 })).accepted).toBe(true)
    const settings = await h.run()
    expect(settings).toMatchObject({ mode: "act", actModeReasoningOverrideKind: "budget", actModeThinkingBudgetTokens: 0 })
    expect(settings).not.toHaveProperty("planModeThinkingBudgetTokens")
    expect(JSON.parse(h.rows[0].text ?? "{}").approved.budget).toBe(0)
})

it("preserves the other parent binding when the child starts with a Plan-only Profile in split mode", async () => {
    host.split.mockReturnValueOnce(true)
    const h = await opening("plan")
    expect((await h.answer({ profileId: "plan-only", budgetTokens: 1024 })).accepted).toBe(true)
    expect(await h.run()).toMatchObject({
        planModeProfileId: "plan-only",
        planModeThinkingBudgetTokens: 1024,
        actModeProfileId: "act-only",
        actModeProfile: "Act",
    })
    expect(host.parent).toHaveBeenCalledWith("parent")
})

it("never launches on rejection or accepts a Profile that excludes the requested mode", async () => {
    const h = await opening("plan")
    expect((await h.answer({ profileId: "act-only" })).accepted).toBe(false)
    expect((await h.answer(choice, "reject")).accepted).toBe(false)
    expect((await h.answer(undefined, "reject")).accepted).toBe(true)
    await h.run()
    expect(host.init).not.toHaveBeenCalled()
    expect(JSON.parse(h.rows[0].text ?? "{}")).not.toHaveProperty("approved")
})

it("preserves inheritance without a UI choice and never returns a raw launch error to the model", async () => {
    const h = await opening("plan")
    host.init.mockRejectedValueOnce(new Error("private-name privateModel secret"))
    expect((await h.answer()).accepted).toBe(true)
    expect(await h.run()).toMatchObject({ planModeProfileId: "parent-id", actModeProfile: "parent-name" })
    expect(h.stateManager.resolveApiConfiguration).toHaveBeenCalledWith("parent")
    expect(host.dispose).toHaveBeenCalledOnce()
    expect(host.record).not.toHaveBeenCalled()
    expect(h.results).toHaveLength(1)
    expect(h.results[0]).not.toMatch(/private|secret|forged/)
})
