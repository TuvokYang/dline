import { LOCAL_WEB_SEARCH_ROUTING_PLAN } from "@core/prompts/__tests__/web-search-routing-fixtures"
import { PromptProfile } from "@core/prompts/profiles/types"
import { expect, it, vi } from "vitest"
import { FinalContextWindowGuard } from "../../compaction/FinalContextWindowGuard"
import { TaskTurnAuthority } from "../../explicit-instructions/TurnAuthority"
import type { ProviderDraftEnvelope } from "../../stores/payload/TaskPayloadEnvelopes"
import { TaskProviderRequestFactory, type TaskProviderRequestFactoryOptions } from "../TaskProviderRequestFactory"

function session() {
    const config = { window: 128000, generation: 1, revoked: false, version: 0 }
    function handler(window: number) {
        return {
            getProviderId: () => "openai",
            getModel: () => ({ id: "model", info: { capabilities: { contextWindow: window } } }),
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
    const history = [{ role: "user" as const, content: "question" }]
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
        conversation: { providerMessages: async () => history, entries: async () => [] },
        tools: { coordinator: {} },
        readAdmissionSnapshot: vi.fn(),
        recheck: (...args: Parameters<FinalContextWindowGuard["recheck"]>) => guard.recheck(...args),
    } as unknown as TaskProviderRequestFactoryOptions)
    const guard = new FinalContextWindowGuard({
        taskId: "one",
        frames: factory,
        conversation: { messages: async () => history },
        requestPressures: () => [],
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
    return { build, rebuild, config, preview, factory, signal, current: () => api }
}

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

it("rechecks a changed window, watermark, generation or frozen revision before granting a turn", async () => {
    const s = session()
    const draft = await s.preview(1)
    s.config.window = 1
    await expect(s.factory.prepare(draft, s.signal)).rejects.toThrow(RangeError)
    s.config.window = 128000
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
