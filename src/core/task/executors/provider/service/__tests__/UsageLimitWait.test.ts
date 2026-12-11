import type { ApiHandler } from "@core/api"
import {
    advanceUsageLimitWait,
    MAX_USAGE_LIMIT_CHECKS,
    planUsageLimitWait,
    USAGE_LIMIT_RECHECK_MS,
    UsageLimitError,
    type UsageLimitExhaustion,
    type UsageLimitWaitState,
    type UsageLimitWaitStep,
} from "@core/api/usage-limit"
import { DISABLED_WEB_SEARCH_ROUTING_PLAN } from "@core/prompts/__tests__/web-search-routing-fixtures"
import { PromptProfile } from "@core/prompts/profiles/types"
import { describe, expect, it, vi } from "vitest"
import { DefaultProductionProviderService } from "../DefaultProductionProviderService"
import type { PreparedProviderRequest } from "../ProviderRequest"
import type { ProviderRetryNotice } from "../ProviderRequestReport"
import { ProviderRetryGate } from "../ProviderRetryGate"

const START = Date.parse("2026-12-07T07:31:09.000Z")
const MINUTE = 60_000

function limit(overrides: Partial<UsageLimitExhaustion> = {}): UsageLimitExhaustion {
    return { quotaType: "5hour", label: "Antigravity 5h", message: "quota reached", ...overrides }
}

function state(): UsageLimitWaitState {
    return { checks: 0 }
}

function advance(wait: UsageLimitWaitState, current: UsageLimitExhaustion, now: number) {
    return advanceUsageLimitWait(current, now, wait)
}

/** The next probe time of a step that must be a hold. */
function waitAt(step: UsageLimitWaitStep): number {
    if (step.kind !== "wait") throw new Error(`expected a hold, got ${step.kind}`)
    return step.nextCheckAtMs
}

describe("quota wait scheduling", () => {
    it("rechecks every 15 minutes until the reset is near", () => {
        const fiveHour = limit({ resetAt: new Date(START + 40 * MINUTE).toISOString() })
        const wait = state()

        const first = advance(wait, fiveHour, START)
        const second = advance(wait, fiveHour, waitAt(first))
        const third = advance(wait, fiveHour, waitAt(second))

        expect(first).toMatchObject({ kind: "wait", check: 1, nextCheckAtMs: START + USAGE_LIMIT_RECHECK_MS })
        expect(second).toMatchObject({ kind: "wait", check: 2, nextCheckAtMs: START + 2 * USAGE_LIMIT_RECHECK_MS })
        // 40 minutes out: the third recheck lands on the reset rather than after it.
        expect(third).toMatchObject({ kind: "wait", check: 3, nextCheckAtMs: START + 40 * MINUTE })
        // The scheduled recheck at reset already used the window's one probe.
        expect(advance(wait, fiveHour, START + 40 * MINUTE)).toEqual({ kind: "final", delayMs: 15 * MINUTE })
        expect(advance(wait, fiveHour, START + 55 * MINUTE)).toEqual({ kind: "stop" })
    })

    it("grants exactly one probe at the reset, never a burst of ordinary retries", () => {
        const fiveHour = limit({ resetAt: new Date(START + 10 * MINUTE).toISOString() })
        const wait = state()

        expect(advance(wait, fiveHour, START + 10 * MINUTE)).toEqual({ kind: "probe" })
        expect(wait.checks).toBe(0)
        expect(advance(wait, fiveHour, START + 10 * MINUTE)).toEqual({ kind: "final", delayMs: 15 * MINUTE })
        expect(advance(wait, fiveHour, START + 25 * MINUTE)).toEqual({ kind: "stop" })
    })

    it("does not wait for a window resetting beyond five hours", () => {
        const weekly = limit({
            quotaType: "weekly",
            label: "Weekly",
            resetAt: new Date(START + 3 * 24 * 60 * MINUTE).toISOString(),
        })

        expect(planUsageLimitWait(weekly, START)).toBeUndefined()
        expect(advance(state(), weekly, START)).toEqual({ kind: "stop" })
    })

    it("waits for a five-hour window that states no reset, up to a bounded number of checks", () => {
        const noReset = limit({ windowSeconds: 5 * 60 * 60 })
        const wait = state()
        let now = START
        let checks = 0

        while (advance(wait, noReset, now).kind === "wait") {
            checks += 1
            now += USAGE_LIMIT_RECHECK_MS
        }

        expect(checks).toBe(MAX_USAGE_LIMIT_CHECKS)
        expect(wait.checks).toBe(MAX_USAGE_LIMIT_CHECKS)
    })

    it("probes a reset that already passed, then grants just one delayed retry", () => {
        const passed = limit({ resetAt: new Date(START - MINUTE).toISOString() })
        const wait = state()

        expect(advance(wait, passed, START)).toEqual({ kind: "probe" })
        expect(wait.checks).toBe(0)
        expect(advance(wait, passed, START)).toEqual({ kind: "final", delayMs: 15 * MINUTE })
        expect(advance(wait, passed, START + 15 * MINUTE)).toEqual({ kind: "stop" })
    })

    it("does not hold a monthly window without a reset even when its own length is short", () => {
        const shortWeekly = limit({ quotaType: "weekly", windowSeconds: 2 * 60 * 60 })
        const monthly = limit({ quotaType: "monthly", windowSeconds: 30 * 24 * 60 * 60 })

        expect(advance(state(), shortWeekly, START)).toMatchObject({ kind: "wait", check: 1 })
        expect(advance(state(), monthly, START)).toEqual({ kind: "stop" })
    })
})

describe("usage limit card payload", () => {
    it("carries the window, reset, next probe and check budget", () => {
        // The payload shape is owned by the executor; this guards the values the
        // card reads without reaching into its rendering.
        const fiveHour = limit({ resetAt: new Date(START + 40 * MINUTE).toISOString(), windowSeconds: 5 * 60 * 60 })
        const wait = advance(state(), fiveHour, START)

        expect({
            quotaType: fiveHour.quotaType,
            label: fiveHour.label,
            resetAt: fiveHour.resetAt,
            windowSeconds: fiveHour.windowSeconds,
            nextCheckAt: new Date(waitAt(wait!)).toISOString(),
            check: wait!.kind === "wait" ? wait!.check : 0,
            maxChecks: MAX_USAGE_LIMIT_CHECKS,
        }).toEqual({
            quotaType: "5hour",
            label: "Antigravity 5h",
            resetAt: new Date(START + 40 * MINUTE).toISOString(),
            windowSeconds: 18_000,
            nextCheckAt: new Date(START + USAGE_LIMIT_RECHECK_MS).toISOString(),
            check: 1,
            maxChecks: 20,
        })
    })
})

function preparedRequest(api: ApiHandler): PreparedProviderRequest {
    return {
        api,
        systemPrompt: "sys",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        turnId: "turn-1",
        nativeTools: false,
        delegationAvailable: false,
        mode: "serial",
        profile: PromptProfile.Standard,
        serverToolContext: {
            webSearchRoutingPlan: DISABLED_WEB_SEARCH_ROUTING_PLAN,
            providerId: "antigravity",
            imageGeneration: { enabled: false, providerId: "antigravity", modelId: "gemini-4-neon" },
        },
        modelInfo: { modelId: "gemini-4-neon", providerId: "antigravity", mode: "act" },
        isCurrent: () => true,
        planTool: async () => {
            throw new Error("unexpected tool call")
        },
    }
}

describe("DefaultProductionProviderService usage-limit retries", () => {
    it("stops immediately without ordinary retries when a recognized quota cannot be waited out", async () => {
        const weekly = limit({
            quotaType: "weekly",
            label: "Weekly",
            resetAt: new Date(Date.now() + 3 * 24 * 60 * MINUTE).toISOString(),
        })
        let calls = 0
        const api = {
            getProviderId: () => "antigravity",
            getModel: () => ({ id: "gemini-4-neon", info: {} }),
            recognizeUsageLimit: async (err: unknown) => (err instanceof UsageLimitError ? err.limit : undefined),
            createMessage: async function* () {
                calls += 1
                throw new UsageLimitError(weekly)
            },
        } as unknown as ApiHandler
        const waits: number[] = []
        const service = new DefaultProductionProviderService({
            requests: { prepare: async () => preparedRequest(api) },
            retry: {
                maxAttempts: 5,
                delayMs: (attempt) => attempt * 1_000,
                wait: async (delayMs) => {
                    waits.push(delayMs)
                    return "send"
                },
            },
        })

        const stream = service.start({
            draftRef: "draft-1",
            draft: { kind: "provider_draft", inputPayloadRefs: [], admittedEntryIds: [] },
            signal: new AbortController().signal,
        })
        const notices: ProviderRetryNotice[] = []
        await expect(
            (async () => {
                for await (const chunk of stream) {
                    if (chunk.kind === "retry") notices.push(chunk.notice)
                }
            })(),
        ).rejects.toThrow("quota reached")
        expect(calls).toBe(1)
        expect(waits).toEqual([])
        expect(notices).toMatchObject([{ delayMs: 0, usageLimit: { label: "Weekly", check: 0, failed: true } }])
    })

    it.each([
        false,
        true,
    ])("waits another 15 minutes after a failed reset probe (streamed before refusal: %s)", async (midStream) => {
        vi.useFakeTimers()
        try {
            const baseNow = START
            vi.setSystemTime(baseNow)
            const resetAt = new Date(baseNow + 40 * MINUTE).toISOString()
            const fiveHour = limit({ resetAt })
            const sentAt: number[] = []
            const api = {
                getProviderId: () => "antigravity",
                getModel: () => ({ id: "gemini-4-neon", info: {} }),
                recognizeUsageLimit: async (err: unknown) => (err instanceof UsageLimitError ? err.limit : undefined),
                createMessage: async function* () {
                    sentAt.push(Date.now() - baseNow)
                    if (midStream) yield { type: "text", text: "partial reply" }
                    throw new UsageLimitError(fiveHour)
                },
            } as unknown as ApiHandler
            const retryDelays: number[] = []
            const service = new DefaultProductionProviderService({
                requests: { prepare: async () => preparedRequest(api) },
                retry: {
                    maxAttempts: 3,
                    delayMs: (attempt) => attempt * 1_000,
                    wait: async (delayMs) => {
                        retryDelays.push(delayMs)
                        vi.setSystemTime(Date.now() + delayMs)
                        return "send"
                    },
                },
            })

            const stream = service.start({
                draftRef: "draft-2",
                draft: { kind: "provider_draft", inputPayloadRefs: [], admittedEntryIds: [] },
                signal: new AbortController().signal,
            })
            const notices: ProviderRetryNotice[] = []
            await expect(
                (async () => {
                    for await (const chunk of stream) {
                        if (chunk.kind === "retry") notices.push(chunk.notice)
                    }
                })(),
            ).rejects.toThrow("quota reached")

            expect(retryDelays).toEqual([15 * MINUTE, 15 * MINUTE, 10 * MINUTE, 15 * MINUTE])
            expect(sentAt).toEqual([0, 15, 30, 40, 55].map((minute) => minute * MINUTE))
            expect(notices.at(-2)).toMatchObject({ attempt: 1, maxAttempts: 1, delayMs: 15 * MINUTE })
            expect(notices.at(-2)?.usageLimit).toBeUndefined()
            expect(notices.at(-1)?.usageLimit?.failed).toBe(true)
        } finally {
            vi.useRealTimers()
        }
    })

    it.each([false, true])("does not retry after disabling quota resume (already waiting: %s)", async (waiting) => {
        vi.useFakeTimers()
        try {
            vi.setSystemTime(START)
            const quota = limit({ resetAt: new Date(START + 40 * MINUTE).toISOString() })
            const events = new EventTarget()
            let enabled = waiting
            let sends = 0
            const api = {
                getProviderId: () => "antigravity",
                getModel: () => ({ id: "gemini-4-neon", info: {} }),
                recognizeUsageLimit: async (error: unknown) => (error instanceof UsageLimitError ? error.limit : undefined),
                createMessage: async function* () {
                    sends++
                    throw new UsageLimitError(quota)
                },
            } as unknown as ApiHandler
            let gate: ProviderRetryGate
            gate = new ProviderRetryGate(() => {
                if (!gate.retryAvailable) return
                enabled = false
                events.dispatchEvent(new Event("disabled"))
            })
            const service = new DefaultProductionProviderService({
                requests: { prepare: async () => preparedRequest(api) },
                retry: gate,
                quotaRetry: {
                    enabled: () => enabled,
                    onDisabled: (stop) => {
                        events.addEventListener("disabled", stop)
                        return () => events.removeEventListener("disabled", stop)
                    },
                },
            })
            const notices: ProviderRetryNotice[] = []
            const stream = service.start({
                draftRef: "quota-disabled",
                draft: { kind: "provider_draft", inputPayloadRefs: [], admittedEntryIds: [] },
                signal: new AbortController().signal,
            })
            await expect(
                (async () => {
                    for await (const chunk of stream) if (chunk.kind === "retry") notices.push(chunk.notice)
                })(),
            ).rejects.toThrow("quota reached")
            expect(sends).toBe(1)
            expect(notices).toMatchObject([{ usageLimit: { label: "Antigravity 5h", failed: !waiting } }])
            // The retry timer was cleared rather than allowed to trigger a late send.
            expect(vi.getTimerCount()).toBe(0)
        } finally {
            vi.useRealTimers()
        }
    })

    it("continues the turn when the last ordinary retry succeeds after a transient probe failure", async () => {
        vi.useFakeTimers()
        try {
            vi.setSystemTime(START)
            const passed = limit({ resetAt: new Date(START - MINUTE).toISOString() })
            let calls = 0
            const api = {
                getProviderId: () => "antigravity",
                getModel: () => ({ id: "gemini-4-neon", info: {} }),
                recognizeUsageLimit: async (err: unknown) => (err instanceof UsageLimitError ? err.limit : undefined),
                createMessage: async function* () {
                    calls += 1
                    if (calls === 1) throw new UsageLimitError(passed)
                    if (calls === 2) throw new Error("connection reset")
                    yield { type: "text", text: "hello" }
                },
            } as unknown as ApiHandler
            const retryDelays: number[] = []
            const service = new DefaultProductionProviderService({
                requests: { prepare: async () => preparedRequest(api) },
                retry: {
                    maxAttempts: 3,
                    delayMs: (attempt) => attempt * 1_000,
                    wait: async (delayMs) => {
                        retryDelays.push(delayMs)
                        return "send"
                    },
                },
            })

            const stream = service.start({
                draftRef: "draft-3",
                draft: { kind: "provider_draft", inputPayloadRefs: [], admittedEntryIds: [] },
                signal: new AbortController().signal,
            })
            const kinds: string[] = []
            for await (const chunk of stream) kinds.push(chunk.kind)

            expect(calls).toBe(3)
            expect(retryDelays).toEqual([15 * MINUTE])
            expect(kinds).toContain("final")
        } finally {
            vi.useRealTimers()
        }
    })
})
