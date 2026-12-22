import type { ApiHandler } from "@core/api"
import { collectContextWindowRequestPressures, readContextTokens } from "@core/context/context-management/context-pressure"
import { LOCAL_WEB_SEARCH_ROUTING_PLAN } from "@core/prompts/__tests__/web-search-routing-fixtures"
import { PromptProfile } from "@core/prompts/profiles/types"
import type { UiMessage } from "@shared/ExtensionMessage"
import type { ClineStorageMessage } from "@shared/messages/content"
import { expect, it, vi } from "vitest"
import { FinalContextWindowGuard } from "../../compaction/FinalContextWindowGuard"
import { DefaultProductionProviderService } from "../../executors/provider/service/DefaultProductionProviderService"
import { TaskTurnAuthority } from "../../explicit-instructions/TurnAuthority"
import type { ProviderDraftEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import { TaskProviderRequestFactory, type TaskProviderRequestFactoryOptions } from "../TaskProviderRequestFactory"

function session({
    window = 128_000,
    history = [{ role: "user", content: "question" }],
    historyAfterRecovery = history,
    createMessage,
}: {
    window?: number
    history?: ClineStorageMessage[]
    historyAfterRecovery?: ClineStorageMessage[]
    createMessage?: ApiHandler["createMessage"]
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
    const factory = new TaskProviderRequestFactory({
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
        recheck: (...args: Parameters<FinalContextWindowGuard["recheck"]>) => guard.recheck(...args),
    } as unknown as TaskProviderRequestFactoryOptions)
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
    await expect(s.factory.prepare(draft, s.signal)).rejects.toThrow("revoked")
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
