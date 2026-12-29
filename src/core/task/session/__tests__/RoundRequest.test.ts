import type { ApiHandler } from "@core/api"
import { collectContextWindowRequestPressures, readContextTokens } from "@core/context/context-management/context-pressure"
import { resolveCompatibleHistoryAction } from "@core/controller/task/awaitDispatchableDialog"
import { cancelPreparation } from "@core/IdlePreparation"
import type { IgnoreController } from "@core/ignore/IgnoreController"
import { LOCAL_WEB_SEARCH_ROUTING_PLAN } from "@core/prompts/__tests__/web-search-routing-fixtures"
import { newTaskToolResponse } from "@core/prompts/commands"
import { PromptProfile } from "@core/prompts/profiles/types"
import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import { getContextWindowIndicatorTotalTokens } from "@shared/context-window-indicator"
import type { UiMessage } from "@shared/ExtensionMessage"
import { getLastApiReqTotalTokens } from "@shared/getApiMetrics"
import type { ClineStorageMessage } from "@shared/messages/content"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, onTestFinished, vi } from "vitest"
import { FinalContextWindowGuard } from "../../compaction/FinalContextWindowGuard"
import { parseDurableToolResult, replayDurableToolResult } from "../../DurableToolResult"
import { RoundMaterialComposer } from "../../executors/compose/RoundMaterialComposer"
import { ProductionProviderAdapter } from "../../executors/provider/ProductionProviderAdapter"
import { ProviderCommandExecutor } from "../../executors/provider/ProviderCommandExecutor"
import { DefaultProductionProviderService } from "../../executors/provider/service/DefaultProductionProviderService"
import { JournalConversationView } from "../../executors/provider/service/JournalConversationView"
import { ProviderJournalMessageMaterializer } from "../../executors/provider/service/ProviderJournalMessageMaterializer"
import { DefaultProductionToolExecutionService } from "../../executors/tool/production/DefaultProductionToolExecutionService"
import { ProductionToolHandlerRuntime } from "../../executors/tool/production/ProductionToolHandlerRuntime"
import { createDeniedSurface } from "../../executors/tool/ToolDomainSurface"
import { TurnToolScheduler } from "../../executors/tool/TurnToolScheduler"
import { TaskTurnAuthority } from "../../explicit-instructions/TurnAuthority"
import type { ExplicitInstructionDeclaration } from "../../explicit-instructions/types"
import { createInitialTaskState, hydrate, type TaskState, type TransitionResult, transition } from "../../kernel"
import type { MessageStateHandler } from "../../message-state"
import { deriveNewTaskFeedbackContinuation } from "../../new-task/new-task-continuation"
import { restoreExplicitApprovals } from "../../new-task/restored-new-task-approval"
import { PromptCacheHealthTracker } from "../../prompt-cache/PromptCacheHealthTracker"
import { InMemoryConversationJournal, InMemoryTaskPayloadStore, InMemoryTaskViewPort } from "../../stores"
import { decodeTaskPayload, encodeTaskPayload } from "../../stores/payload/TaskPayloadCodec"
import type { ProviderDraftEnvelope, ToolInvocationEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import { ToolValidator } from "../../tools/ToolValidator"
import type { TaskConfig } from "../../tools/types/TaskConfig"
import { projectHistoryDisplayState } from "../../view/canonical/projectHistoryDisplayState"
import { type ContextUsageTarget, TaskContextUsageProjection } from "../TaskContextUsageProjection"
import { TaskProviderRequestFactory, type TaskProviderRequestFactoryOptions } from "../TaskProviderRequestFactory"
import { TaskProviderRequestReporter } from "../TaskProviderRequestReporter"

function session({
    window = 128_000,
    history = [{ role: "user", content: "question" }],
    historyAfterRecovery = history,
    createMessage,
    admission,
}: {
    window?: number
    history?: ClineStorageMessage[]
    historyAfterRecovery?: ClineStorageMessage[]
    createMessage?: ApiHandler["createMessage"]
    admission?: Pick<
        TaskProviderRequestFactoryOptions,
        "authority" | "messages" | "conversation" | "tools" | "readAdmissionSnapshot"
    >
} = {}) {
    const config = { window, generation: 1, revoked: false, version: 0 }
    const requestRows: UiMessage[] = []
    function handler(window: number) {
        return {
            getProviderId: () => "openai",
            getModel: () => ({ id: "model", info: { capabilities: { contextWindow: window } } }),
            createMessage,
        }
    }
    let api = handler(config.window)
    const signal = new AbortController().signal
    const frozen = {
        get text() {
            return `v${config.version}`
        },
        tools: null,
        promptBuilder: { profile: "standard" },
    }
    const build = vi.fn(async () => ({
        promptProfile: PromptProfile.Standard,
        webSearchRoutingPlan: LOCAL_WEB_SEARCH_ROUTING_PLAN,
    }))
    const rebuild = vi.fn(async (input: { validateCredentials: boolean }) => {
        if (input.validateCredentials && config.revoked) throw new Error("revoked")
        api = handler(config.window)
    })
    const factoryOptions = {
        taskId: "one",
        taskIncarnationId: "opening",
        generation: () => config.generation,
        settings: { mode: "act" },
        stateManager: { getGlobalSettingsKey: () => false, getCanonicalSettingsKey: () => false },
        api: { current: () => api, rebuild, profileId: "stable" },
        promptContext: { build },
        usesNativeToolCalls: () => false,
        prompt: {
            get version() {
                return config.version
            },
            getPendingRefreshReason: () => undefined,
            getLastTools: () => undefined,
            frozen,
            resolvePrompt: async () => frozen,
        },
        authority: new TaskTurnAuthority(),
        messages: { collectAuthority: async () => [] },
        conversation: {
            providerMessages: async (through?: { seq: number }) => (through?.seq === 2 ? historyAfterRecovery : history),
            entries: async () => [],
        },
        tools: { coordinator: {} },
        readAdmissionSnapshot: vi.fn(),
        ...admission,
        recheck: (...args: Parameters<FinalContextWindowGuard["recheck"]>) => guard.recheck(...args),
    } as unknown as TaskProviderRequestFactoryOptions
    const factory = new TaskProviderRequestFactory(factoryOptions)
    onTestFinished(() => cancelPreparation(factoryOptions.prompt))
    const guard = new FinalContextWindowGuard({
        taskId: "one",
        frames: factory,
        conversation: { messages: async () => history },
        requestPressures: () => collectContextWindowRequestPressures(requestRows),
        triggerOptions: () => ({}),
    })
    async function preview(seq: number) {
        const id = `round-material:c${seq}`
        const draft: ProviderDraftEnvelope = {
            kind: "provider_draft",
            admittedEntryIds: [],
            inputPayloadRefs: [],
            journalThrough: { seq },
            materialPlan: { id, frozenRevision: seq, notices: [], inputs: [] },
        }
        const admission = await guard.admit({
            signal,
            round: { generation: config.generation, commandId: `c${seq}`, planId: id },
        })
        if (admission.kind !== "ready") throw new Error("Unexpected refusal")
        admission.bindDraft?.(draft)
        return draft
    }
    return { build, rebuild, config, preview, factory, guard, requestRows, signal, current: () => api }
}

it.each([
    { windowTokens: 320, retry: false },
    { windowTokens: null, retry: false },
    { windowTokens: undefined, retry: false },
    { windowTokens: 800, retry: true },
])("separates billing from window $windowTokens through replay (retry: $retry)", async ({ windowTokens, retry }) => {
    const billing = { inputTokens: 21, cacheReadTokens: 140_000, outputTokens: 500 }
    let discarded = false
    const s = session({
        createMessage: async function* () {
            if (retry && !discarded) {
                discarded = true
                yield { type: "usage", inputTokens: 7, outputTokens: 0, windowTokens: 700 }
                throw Object.assign(new Error("Interrupted stream"), { status: 503 })
            }
            yield { type: "text", text: "abcd" }
            yield { type: "text", text: "efgh" }
            yield { type: "usage", ...billing, windowTokens }
        },
    })
    const payloads = new InMemoryTaskPayloadStore()
    const draftRef = await payloads.put(encodeTaskPayload({ ...(await s.preview(1)), turnId: "round" }))
    const opening = s.guard.admittedRequest()!
    const target: ContextUsageTarget = {}
    const displayed: number[] = []
    const usage = new TaskContextUsageProjection({
        taskId: "one",
        target,
        scope: () => ({ mode: "act", contextWindow: 128_000 }),
        publish: async () => {
            displayed.push(getContextWindowIndicatorTotalTokens(target.contextWindowIndicator!))
        },
    })
    const rows = s.requestRows
    const pressure = vi.fn()
    const telemetry = vi.fn()
    let ts = 0
    const reporter = new TaskProviderRequestReporter({
        api: () => s.current() as unknown as ApiHandler,
        nextPresentationId: () => ++ts,
        admittedRequest: () => opening,
        messages: {
            clineMessages: rows,
            addToClineMessages: async (row: UiMessage) => rows.push(row),
            updateClineMessage: async (index: number, patch: Partial<UiMessage>) => Object.assign(rows[index], patch),
            flushMessageUpdate: async () => undefined,
            removeMessagesByTs: async (ids: number[]) => {
                rows.splice(0, rows.length, ...rows.filter((row) => !ids.includes(row.ts)))
            },
        } as unknown as MessageStateHandler,
        usage,
        pressure: { observe: pressure },
        promptCache: new PromptCacheHealthTracker("one", { debug: vi.fn(), warn: vi.fn() }),
        usageTelemetry: { record: telemetry },
    })
    const adapter = new ProductionProviderAdapter({
        payloads,
        service: new DefaultProductionProviderService({
            requests: s.factory,
            retry: { maxAttempts: 1, delayMs: () => 0, wait: async () => "send" },
        }),
    })
    const executor = new ProviderCommandExecutor(
        "one",
        adapter,
        new InMemoryConversationJournal(),
        new InMemoryTaskViewPort(),
        { submit: async () => ({ kind: "accepted" }) },
        undefined,
        reporter,
    )
    await executor.execute({
        type: "provider.start",
        commandId: "send",
        originRevision: 1,
        generation: 1,
        turnId: "round",
        draftRef,
    })
    usage.committed(createInitialTaskState("one"))
    const tokensIn = retry ? 28 : 21
    expect(telemetry).toHaveBeenCalledWith(expect.objectContaining({ inputTokens: tokensIn, cacheReadTokens: 140_000 }))
    expect(JSON.parse(rows[0].text!)).toMatchObject({ tokensIn, cacheReads: 140_000, tokensOut: 500 })
    const measured = windowTokens === undefined ? 140_521 : windowTokens
    const expected = measured ?? opening.projectedUsageTokens + 2
    expect(getContextWindowIndicatorTotalTokens(target.contextWindowIndicator!)).toBe(expected)
    expect(displayed.length).toBeGreaterThan(0)
    if (windowTokens !== undefined) expect(Math.max(...displayed)).toBeLessThan(128_000)
    expect(pressure).toHaveBeenCalledWith(expect.objectContaining({ contextTokens: measured ?? 0 }))
    const restored = collectContextWindowRequestPressures(rows)[0]
    expect(restored.contextTokensSource).toBe(measured === null ? "estimate" : "provider")
    expect(restored.actualInputTokens).toBe(windowTokens === undefined ? 140_021 : undefined)
    expect(readContextTokens(rows[0].text)).toBe(measured ?? 0)
    expect(getLastApiReqTotalTokens(rows)).toBe(measured ?? 0)
})

it("replays the same draft after the provider exhausts its output budget without charging its failed output to the replay", async () => {
    const text = "x".repeat(2_788_000)
    const s = session({ window: 600_000, history: [{ role: "user", content: text }] })
    const draft = await s.preview(1)
    await s.factory.prepare(draft, s.signal)
    const opening = s.guard.admittedRequest()
    if (!opening) throw new Error("Missing request estimate")
    const usage = {
        estimatedContextTokens: opening.estimatedTokens,
        estimatedTextBytes: opening.estimatedTextBytes,
        estimatedMediaTokens: 0,
        contextTokensSource: "provider",
        contextTokens: 620_755,
        contextInputTokens: 556_755,
        providerId: "openai",
        modelId: "model",
        tokensIn: 1_235,
        cacheReads: 555_520,
        tokensOut: 64_000,
    }
    const failed = JSON.stringify({ ...usage, cancelReason: "streaming_failed" })
    s.requestRows.push({ ts: 1, type: "say", say: "api_req_started", text: failed })

    const replay = await s.factory.prepare(draft, s.signal)
    expect(replay.messages).toEqual([{ role: "user", content: text }])
    expect(s.guard.admittedRequest()?.projectedUsageTokens).toBe(556_755)
    expect(readContextTokens(failed)).toBe(556_755)
    expect(readContextTokens(JSON.stringify(usage))).toBe(620_755)
    const legacyFailure = JSON.stringify({ ...usage, cancelReason: "streaming_failed", contextInputTokens: undefined })
    expect(readContextTokens(legacyFailure)).toBe(0)
})

it("shares each admitted prefix exactly once while replacing the transport and validating credentials", async () => {
    const s = session()
    for (let i = 1; i <= 5; i++) {
        const old = s.current()
        const prepared = await s.factory.prepare(await s.preview(i), s.signal)
        expect(prepared.api).not.toBe(old)
        expect(prepared.api).toBe(s.current())
        expect(prepared.messages).toEqual([{ role: "user", content: "question" }])
        expect(prepared.systemPrompt).toBe("v0")
    }
    expect(s.build).toHaveBeenCalledTimes(5)
    expect(s.rebuild).toHaveBeenCalledTimes(5)
    const draft = await s.preview(6)
    s.config.revoked = true
    await expect(s.factory.prepare(draft, s.signal)).rejects.toThrow()
    s.config.revoked = false
    s.config.version++
    expect((await s.factory.prepare(draft, s.signal)).systemPrompt).toBe("v1")
})

it("offers only finished, live idle work and discards cancelled or superseded preparation", async () => {
    const s = session()
    const first = await s.factory.prepare(await s.preview(1), s.signal)
    const abort = new AbortController()
    first.onTransport?.(abort.signal)
    abort.abort()
    await new Promise<void>((resolve) => setImmediate(resolve))
    const second = await s.factory.prepare(await s.preview(2), s.signal)
    expect(s.build).toHaveBeenCalledTimes(2)
    second.onTransport?.(s.signal)
    await new Promise<void>((resolve) => setImmediate(resolve))
    const third = await s.factory.prepare(await s.preview(3), s.signal)
    expect(third.systemPrompt).toBe(first.systemPrompt)
    expect(s.build).toHaveBeenCalledTimes(2)
    third.onTransport?.(s.signal)
    s.config.version++
    await new Promise<void>((resolve) => setImmediate(resolve))
    const fourth = await s.factory.prepare(await s.preview(4), s.signal)
    expect(fourth.systemPrompt).toBe("v1")
    expect(s.build).toHaveBeenCalledTimes(3)
})

it.each([
    "accepted",
    "recovered",
    "unrecoverable",
] as const)("lets the provider settle an estimated overflow: %s", async (outcome) => {
    const active: ClineStorageMessage = { role: "user", content: "active user input" }
    const history: ClineStorageMessage[] = [
        { role: "user", content: "old input" },
        { role: "assistant", content: "old answer ".repeat(1_200) },
        active,
    ]
    const sends: ClineStorageMessage[][] = []
    const refusal = Object.assign(new Error("Maximum context length exceeded"), { status: 400 })
    const s = session({
        history,
        historyAfterRecovery: [active],
        createMessage: async function* (_system, messages) {
            sends.push(messages)
            if (outcome !== "accepted" && messages.length > 1) throw refusal
            yield { type: "text", text: "Provider reply" }
        },
    })
    const draft = await s.preview(1)
    s.config.window = 2_000
    const truncate = vi.fn(async () => (outcome === "recovered" ? { seq: 2 } : undefined))
    const retryWait = vi.fn(async () => "send" as const)
    const provider = new DefaultProductionProviderService({
        requests: s.factory,
        contextRecovery: { truncate },
        retry: { maxAttempts: 1, delayMs: () => 0, wait: retryWait },
    })
    const consume = async () => {
        const chunks = []
        for await (const chunk of provider.start({ draftRef: "draft-one", draft, signal: s.signal })) chunks.push(chunk)
        return chunks
    }

    if (outcome === "unrecoverable") {
        await expect(consume()).rejects.toMatchObject({ cause: refusal })
    } else {
        const chunks = await consume()
        expect(chunks.at(-1)).toMatchObject({ kind: "final", text: "Provider reply" })
        expect(chunks.some((chunk) => chunk.kind === "retry")).toBe(false)
    }
    expect(sends).toEqual(outcome === "recovered" ? [history, [active]] : [history])
    expect(truncate).toHaveBeenCalledTimes(outcome === "accepted" ? 0 : 1)
    expect(retryWait).not.toHaveBeenCalled()
})

it("revalidates a changed window, watermark, generation or frozen revision before preparing a turn", async () => {
    const s = session()
    const draft = await s.preview(1)
    s.config.window = 1
    const updated = await s.factory.prepare(draft, s.signal)
    expect(updated.api.getModel().info.capabilities?.contextWindow).toBe(1)
    s.config.window = 128_000
    const next = await s.preview(2)
    await s.factory.prepare({ ...next, journalThrough: { seq: 3 } }, s.signal)
    const third = await s.preview(4)
    s.config.generation++
    await s.factory.prepare(third, s.signal)
    const fourth = await s.preview(5)
    s.config.version++
    expect((await s.factory.prepare(fourth, s.signal)).systemPrompt).toBe("v1")
    expect(s.build).toHaveBeenCalledTimes(8)
})

const proposal = { type: "new_task", targetTool: DlineDefaultTool.NEW_TASK, source: "slash_command" } as const
const xml = "<new_task><task>Review changes</task><context>Keep compatibility</context></new_task>"
const turnId = "turn:compose"

function accepted(result: TransitionResult) {
    if (result.kind !== "accepted") throw new Error(result.diagnostic.message)
    return result
}

/** Use the durable draft, both provider adapters and the real planner. Only the provider stream is synthetic. */
async function toolRound(
    declarations: readonly ExplicitInstructionDeclaration[],
    options: {
        text?: string
        native?: boolean
        nativeInvocation?: boolean
        beforeReply?: (authority: TaskTurnAuthority) => void
    } = {},
) {
    const payloads = new InMemoryTaskPayloadStore()
    const journal = new InMemoryConversationJournal()
    const authority = new TaskTurnAuthority()
    const messages = new ProviderJournalMessageMaterializer(payloads)
    const conversation = new JournalConversationView(journal, messages)
    const tools = new ProductionToolHandlerRuntime(
        new ToolValidator({ validateAccess: () => true } as unknown as IgnoreController),
    )
    const readAdmissionSnapshot = () => ({
        taskId: "one",
        cwd: process.cwd(),
        workspaceRoots: [process.cwd()],
        settings: DEFAULT_AUTO_APPROVAL_SETTINGS,
        blanket: { yoloMode: true, approveAll: true },
    })
    const s = session({
        admission: { authority, messages, conversation, tools, readAdmissionSnapshot },
        createMessage: async function* () {
            options.beforeReply?.(authority)
            if (options.nativeInvocation) {
                yield {
                    type: "tool_calls",
                    function_id: "unexpected-native",
                    tool_call: { function: { name: "new_task", arguments: '{"task":"Review","context":"test"}' } },
                }
                return
            }
            const text = options.text ?? xml
            yield { type: "text", text: text.slice(0, 20) }
            yield { type: "text", text: text.slice(20) }
        },
    })
    const ref = await payloads.put(
        encodeTaskPayload({ kind: "user_input", text: "/newtask", explicitInstructions: declarations }),
    )
    const materialPlan = {
        id: "round-material:compose",
        frozenRevision: 1,
        notices: [],
        inputs: [{ source: "intake" as const, entryId: "input", revision: 1, payloadRef: ref }],
    }
    const composer = new RoundMaterialComposer(payloads, journal)
    await composer.appendBody(materialPlan, s.signal, [], [{ entryId: "input", source: "user" }])
    const { draftRef } = await composer.prepare("compose", {
        kind: "provider_draft",
        turnId,
        admittedEntryIds: ["input"],
        inputPayloadRefs: [ref],
        materialPlan,
    })
    const service = new DefaultProductionProviderService({
        requests: {
            prepare: async (draft, signal) => ({ ...(await s.factory.prepare(draft, signal)), nativeTools: !!options.native }),
        },
    })
    const adapter = new ProductionProviderAdapter({ payloads, service })
    const config = {
        readAdmissionSnapshot,
        create: ({ command }: { command: { turnId?: string } }) =>
            ({
                taskState: { consecutiveMistakeCount: 0, consecutiveIdenticalToolCount: 0 },
                explicitInstructions: authority.read(command.turnId),
            }) as unknown as TaskConfig,
    }
    const execution = new DefaultProductionToolExecutionService({ taskId: "one", config, runtime: tools })
    const partialBlocks: unknown[] = []
    for await (const chunk of adapter.start({ draftRef, signal: s.signal, turnId })) {
        if (chunk.kind === "partial" && chunk.projection?.kind === "provider.tool_partial") {
            partialBlocks.push(chunk.projection.block)
        }
        if (chunk.kind !== "final") continue
        const { watermark } = await journal.append({
            operationId: "provider.final:provider",
            payloadRef: chunk.payloadRef,
            source: "provider",
            causation: { turnId },
        })
        const state: TaskState = {
            ...createInitialTaskState("one"),
            flow: { phase: "running", provider: { commandId: "provider", originRevision: 0, status: "running", turnId } },
        }
        const ready = accepted(
            transition(state, {
                type: "provider.turn_ready",
                commandId: "provider",
                originRevision: 0,
                generation: 0,
                turnId,
                turnPlan: chunk.turnPlan,
                finalPayloadRef: chunk.payloadRef,
                journalWatermark: watermark,
            }),
        )
        const calls = await Promise.all(
            chunk.turnPlan.blocks.map(async (block) =>
                decodeTaskPayload<ToolInvocationEnvelope>(await payloads.read(block.invocationRef)),
            ),
        )
        const run = (index: number) =>
            execution.execute({
                command: {
                    commandId: "run",
                    turnId,
                    dlineTid: calls[index].dlineTid,
                    invocationRef: chunk.turnPlan.blocks[index].invocationRef,
                },
                surface: createDeniedSurface("detached_domain"),
                invocation: calls[index],
            })
        return { ...ready, calls, authority, payloads, journal, tools, run, partialBlocks }
    }
    throw new Error("Missing provider reply")
}

async function proposalRound(...args: Parameters<typeof toolRound>) {
    const round = await toolRound(...args)
    for (const block of round.partialBlocks) expect(block).toBeUndefined()
    return round
}

function answerProposal(state: TaskState, blockId: string, actionId: "approve" | "reject") {
    const dialog = state.dialog.approvalsByBlock[blockId]
    const identity = { interactionId: dialog.interactionId, generation: 0 }
    const prepared = accepted(
        transition(state, {
            ...identity,
            type: "dialog.prepared",
            commandId: dialog.prepare!.commandId,
            originRevision: dialog.prepare!.originRevision,
            journalRef: "journal:1",
            receiverGeneration: 0,
        }),
    )
    const reveal = prepared.state.dialog.approvalsByBlock[blockId].reveal!
    const shown = accepted(
        transition(prepared.state, {
            ...identity,
            type: "dialog.presented",
            commandId: reveal.commandId,
            originRevision: reveal.originRevision,
        }),
    )
    return accepted(
        transition(shown.state, {
            ...identity,
            type: "dialog.responded",
            taskId: "one",
            turnId,
            stateRevision: shown.state.revision,
            receiverGeneration: 0,
            actionId,
            ...(actionId === "reject" ? { draftRef: "feedback" } : {}),
        }),
    )
}

it("preserves parallel scheduling and separate terminal capacity through the provider and approval paths", async () => {
    const text = [
        "<read_file><path>fixture.ts</path></read_file>",
        ...["alpha", "bravo"].map((task) => `<use_subagent><task>${task}</task><context>Review</context></use_subagent>`),
        ...["first", "second"].map(
            (command) =>
                `<execute_command><command>${command}</command><requires_approval>false</requires_approval><background>true</background></execute_command>`,
        ),
    ].join("\n")
    const round = await toolRound([], { text })
    expect(round.partialBlocks).toContainEqual(expect.objectContaining({ name: "read_file", partial: true }))
    expect(round.calls.map((call) => call.toolName)).toEqual([
        "read_file",
        "use_subagent",
        "use_subagent",
        "execute_command",
        "execute_command",
    ])
    let state = round.state
    const scheduler = new TurnToolScheduler({ readConfiguredLimit: () => 3 })
    let release!: () => void
    const held = new Promise<void>((resolve) => (release = resolve))
    const started: string[] = []
    const jobs: Promise<unknown>[] = []
    try {
        for (const command of round.commands) {
            if (command.type !== "approval.evaluate") throw new Error(`Unexpected command: ${command.type}`)
            const approved = accepted(transition(state, { ...command, type: "approval.evaluated", approved: true }))
            state = approved.state
            const [run] = approved.commands
            if (run.type !== "tool.run") throw new Error(`Unexpected command: ${run.type}`)
            const [block] = run.blocks
            jobs.push(
                scheduler.schedule({
                    turnId: run.turnId,
                    mode: run.mode,
                    block,
                    run: async () => {
                        started.push(block.blockId)
                        await held
                    },
                }),
            )
        }
        await vi.waitFor(() => expect(started).toEqual(round.calls.map((call) => call.dlineTid)))
    } finally {
        release()
        await Promise.all(jobs)
    }
})

describe("explicit proposal admission", () => {
    it("accepts the published new_task usage and example only with a current grant", async () => {
        const forms = newTaskToolResponse().match(/<new_task>[\s\S]*?<\/new_task>/g) ?? []
        expect(forms).toHaveLength(2)
        for (const text of forms) {
            const authorized = await proposalRound([proposal], { text, native: true })
            expect(authorized.calls).toHaveLength(1)
            expect(authorized.state.turn.manualApprovalBlockIds).toEqual([authorized.calls[0].dlineTid])

            const unauthorized = await proposalRound([], { text })
            expect(unauthorized.state.dialog.approvalsByBlock).toEqual({})
            expect(unauthorized.calls[0].explicitRefusal).toBe("explicit_instruction_missing")
        }
    })

    it.each([
        ["root attribute", xml.replace("<new_task>", '<new_task desc="extra">')],
        ["extra element", xml.replace("<task>", "<desc>extra</desc><task>")],
        ["field attribute", xml.replace("<task>", '<task desc="extra">')],
        ["CDATA", xml.replace("Review changes", "<![CDATA[Review changes]]>")],
        ["duplicate field", xml.replace("<context>", "<task>Other</task><context>")],
        ["wrapper", `<explicit_instructions type="new_task">${xml}</explicit_instructions>`],
        ["comment", xml.replace("<context>", "<!-- extra --><context>")],
        ["wrong order", "<new_task><context>First</context><task>Second</task></new_task>"],
    ])("refuses undeclared explicit XML (%s) before any approval or execution", async (_, text) => {
        const h = await proposalRound([proposal], { text, native: true })
        expect(h.calls).toEqual([])
        expect(h.state.dialog.approvalsByBlock).toEqual({})
        expect(h.authority.read(turnId)?.getPendingToolAuthorization(proposal.targetTool)?.state).toBe("pending")
    })

    it("rejects a native function in place of explicit XML even when the user authorized a proposal", async () => {
        const h = await proposalRound([proposal], { native: true, nativeInvocation: true })
        expect(h.state.dialog.approvalsByBlock).toEqual({})
        const handler = vi.spyOn(h.tools, "execute")
        expect((await h.run(0)).failure?.code).toBe("explicit_instruction_invalid_format")
        expect(handler).not.toHaveBeenCalled()
        expect(h.authority.read(turnId)?.getPendingToolAuthorization(proposal.targetTool)?.state).toBe("pending")
    })

    it("decodes only the declared fields of a rule and never executes escaped markup", async () => {
        const text =
            "<new_rule><path>.agents/rules/test.md</path><content>A \x26amp; B \x26lt;new_task\x26gt; \x26amp;lt;</content></new_rule>"
        const h = await proposalRound([{ type: "new_rule", targetTool: DlineDefaultTool.NEW_RULE, source: "slash_command" }], {
            text,
        })
        expect(h.calls).toHaveLength(1)
        expect(h.calls[0].input).toEqual({ path: ".agents/rules/test.md", content: "A & B <new_task> \x26lt;" })
        expect(h.calls[0].explicitRefusal).toBeUndefined()
    })

    it.each([
        "missing",
        "expired",
        "cancelled",
        "already_consumed",
    ] as const)("refuses %s before approval and cannot upgrade the refusal", async (reason) => {
        const h = await proposalRound(reason === "missing" ? [] : [proposal], {
            beforeReply: (authority) => {
                if (reason === "expired") authority.grant("different", [])
                if (reason === "cancelled") authority.cancel(turnId)
                if (reason === "already_consumed") authority.read(turnId)!.consumeTool(proposal.targetTool)
            },
        })
        expect(h.calls).toHaveLength(1)
        expect(h.commands.map((command) => command.type)).toEqual(["tool.run"])
        expect(h.state.dialog.approvalsByBlock).toEqual({})
        const fresh = h.authority.grant(turnId, [proposal])!
        const handler = vi.spyOn(h.tools, "execute")
        const outcome = await h.run(0)
        expect(outcome).toMatchObject({
            failed: true,
            failure: { stage: "authorization", code: `explicit_instruction_${reason}` },
        })
        expect(outcome.postCommit).toBeUndefined()
        expect(handler).not.toHaveBeenCalled()
        const call = h.calls[0]
        const result = parseDurableToolResult(outcome.content)!
        expect(result).toMatchObject({ is_error: true, function_id: call.functionId, dline_tid: call.dlineTid })
        expect(
            deriveNewTaskFeedbackContinuation({
                userContent: [result],
                assistantContent: [
                    { type: "tool_use", name: call.toolName, function_id: call.functionId, dline_tid: call.dlineTid },
                ],
                persistedRequest: false,
            }),
        ).toBeUndefined()
        expect(fresh.port.getPendingToolAuthorization(proposal.targetTool)?.state).toBe("pending")
    })

    it("keeps rejected native-mode XML as prose and cannot spend another tool's grant", async () => {
        const h = await proposalRound([{ type: "new_rule", targetTool: DlineDefaultTool.NEW_RULE, source: "slash_command" }], {
            native: true,
        })
        expect(h.state.turn.manualApprovalBlockIds).toEqual([])
        const result = await h.run(0)
        expect(result.failed).toBe(true)
        expect(replayDurableToolResult(result.content)).toMatchObject([
            { type: "text", text: expect.stringMatching(/explicit_instruction_missing/) },
        ])
        expect(h.authority.read(turnId)?.getPendingToolAuthorization(DlineDefaultTool.NEW_RULE)?.state).toBe("pending")
    })

    it("keeps exactly one manual proposal under blanket approval, then spends its grant once", async () => {
        const h = await proposalRound([proposal], { text: `${xml}\n${xml.replace("Review", "Ignore")}` })
        expect(h.calls).toHaveLength(2)
        const first = h.calls[0]
        expect(h.state.turn.manualApprovalBlockIds).toEqual([first.dlineTid])
        expect(h.commands.filter((command) => command.type === "dialog.prepare")).toMatchObject([
            { presentationAsk: "new_task", blockId: first.dlineTid },
        ])
        expect((await h.run(1)).failure?.code).toBe("explicit_instruction_duplicate")
        expect(h.authority.read(turnId)?.getPendingToolAuthorization(proposal.targetTool)?.state).toBe("pending")
        const dialog = h.state.dialog.approvalsByBlock[first.dlineTid]
        const answered = answerProposal(h.state, first.dlineTid, "approve")
        const approved = accepted(
            transition(answered.state, {
                type: "approval.responded",
                generation: 0,
                turnId,
                blockId: first.dlineTid,
                interactionId: dialog.interactionId,
                approved: true,
            }),
        )
        expect(approved.commands).toMatchObject([{ type: "tool.run", blocks: [{ blockId: first.dlineTid }] }])
        expect((await h.run(0)).postCommit).toEqual({
            type: "start_successor_task",
            task: "Review changes",
            context: "Keep compatibility",
            functionId: first.functionId,
            dlineTid: first.dlineTid,
        })
        expect((await h.run(0)).failure?.code).toBe("explicit_instruction_already_consumed")
    })

    it("rejects a grant withdrawn after planning before entering the handler", async () => {
        const h = await proposalRound([proposal])
        expect(h.state.turn.manualApprovalBlockIds).toHaveLength(1)
        h.authority.cancel(turnId)
        const handler = vi.spyOn(h.tools, "execute")
        expect((await h.run(0)).failure?.stage).toBe("authorization")
        expect(handler).not.toHaveBeenCalled()
    })

    it("restores only the paired pending call from its prepared inputs, not a stale or answered approval", async () => {
        const h = await proposalRound([{ ...proposal, type: "deep-planning" }])
        const block = h.calls[0].dlineTid
        const authority = new TaskTurnAuthority()
        const restored = await restoreExplicitApprovals(h.state, h, authority)
        expect(restored.turn.manualApprovalBlockIds).toEqual([block])
        expect(authority.read(turnId)?.consumeTool(proposal.targetTool)).toMatchObject({
            ok: true,
            authorization: { type: "deep-planning" },
        })
        const missing = { payloads: h.payloads, journal: new InMemoryConversationJournal() }
        const stale = await restoreExplicitApprovals(h.state, missing)
        expect(stale.turn.manualApprovalBlockIds).toEqual([])
        expect(projectHistoryDisplayState("one", stale).synthetic?.kind).toBe("resume")
        await h.journal.append({
            operationId: "tool.result:done",
            source: "tool",
            causation: { turnId },
            payloadRef: await h.payloads.put(encodeTaskPayload({ kind: "tool_result", blockId: block, content: "done" })),
        })
        const restart = new TaskTurnAuthority()
        const snapshot = await restoreExplicitApprovals(h.state, h, restart)
        const reopened = hydrate({ taskId: "one", snapshot, journalTail: h.journal.watermark(), openReason: "resume" })
        expect(reopened.state.dialog.approvalsByBlock).toEqual({})
        expect(reopened.state.dialog.primary?.kind).toBe("resume")
        expect(restart.read(turnId)).toBeUndefined()
    })

    it("only preserves a real decline, never remapping its response to another pending approval", async () => {
        const h = await proposalRound([proposal])
        const block = h.calls[0].dlineTid
        const dialog = h.state.dialog.approvalsByBlock[block]
        const request = { actionId: "approve", turnId, interactionId: dialog.interactionId }
        expect(resolveCompatibleHistoryAction(dialog, request)).toBe("approve")
        expect(resolveCompatibleHistoryAction({ ...dialog, interactionId: "approval:other" }, request)).toBeUndefined()
        expect(resolveCompatibleHistoryAction({ ...dialog, turnId: "other" }, request)).toBeUndefined()
        const answered = answerProposal(h.state, block, "reject")
        const restart = new TaskTurnAuthority()
        const restored = await restoreExplicitApprovals(answered.state, h, restart)
        expect(restored.dialog.approvalsByBlock).toEqual({})
        expect(restored.turn.blocks).toMatchObject([{ phase: "rejected", deniedByUser: true, approvalFeedbackRef: "feedback" }])
        expect(restart.read(turnId)).toBeUndefined()
        const unverified = await restoreExplicitApprovals(answered.state, { ...h, journal: new InMemoryConversationJournal() })
        expect(unverified.turn.blocks[0].deniedByUser).toBeUndefined()
    })

    it("runs a restored handoff after an earlier terminal block without replaying that block", async () => {
        const h = await proposalRound([proposal])
        const ending = { ...h.state.turn.blocks[0], index: 1 }
        const earlier = { ...ending, index: 0, blockId: "prior", turnEnding: false, phase: "completed" as const }
        const scheduler = new TurnToolScheduler({
            readConfiguredLimit: () => 1,
            readTurn: () => ({ ...h.state.turn, blocks: [earlier, ending] }),
        })
        const run = vi.fn(async () => undefined)
        await scheduler.schedule({ turnId, block: ending, mode: "serial", run })
        expect(run).toHaveBeenCalledOnce()
    })
})
