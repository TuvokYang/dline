import type { ApiHandler } from "@core/api"
import {
    advanceUsageLimitWait,
    MAX_USAGE_LIMIT_CHECKS,
    planQuotaResetRetry,
    planUsageLimitWait,
    USAGE_LIMIT_RECHECK_MS,
    UsageLimitError,
    type UsageLimitExhaustion,
    type UsageLimitWaitState,
} from "@core/api/usage-limit"
import { DISABLED_WEB_SEARCH_ROUTING_PLAN } from "@core/prompts/__tests__/web-search-routing-fixtures"
import { PromptProfile } from "@core/prompts/profiles/types"
import { describe, expect, it, vi } from "vitest"
import { DefaultProductionProviderService } from "../DefaultProductionProviderService"
import type { PreparedProviderRequest } from "../ProviderRequest"

const START = Date.parse("2026-12-07T07:31:09.000Z")
const MINUTE = 60_000

function limit(overrides: Partial<UsageLimitExhaustion> = {}): UsageLimitExhaustion {
    return { quotaType: "5hour", label: "Antigravity 5h", message: "quota reached", ...overrides }
}

function state(): UsageLimitWaitState {
    return { checks: 0, pastReset: false, resetRearmed: false, finalRearmed: false }
}

function advance(wait: UsageLimitWaitState, current: UsageLimitExhaustion, now: number) {
    return advanceUsageLimitWait(current, now, wait)
}

describe("quota wait scheduling", () => {
    it("rechecks every 15 minutes until the reset is near", () => {
        const fiveHour = limit({ resetAt: new Date(START + 40 * MINUTE).toISOString() })
        const wait = state()

        const first = advance(wait, fiveHour, START)
        const second = advance(wait, fiveHour, first!.nextCheckAtMs)
        const third = advance(wait, fiveHour, second!.nextCheckAtMs)

        expect(first).toMatchObject({ check: 1, nextCheckAtMs: START + USAGE_LIMIT_RECHECK_MS })
        expect(second).toMatchObject({ check: 2, nextCheckAtMs: START + 2 * USAGE_LIMIT_RECHECK_MS })
        // 40 minutes out: the third recheck lands on the reset rather than after it.
        expect(third).toMatchObject({ check: 3, nextCheckAtMs: START + 40 * MINUTE })
        expect(wait.pastReset).toBe(false)

        // Reaching the reset ends the quota wait and hands the turn to the
        // ordinary retry path.
        expect(advance(wait, fiveHour, START + 40 * MINUTE)).toBeUndefined()
        expect(wait.pastReset).toBe(true)
    })

    it("hands the turn to ordinary retries once the reset is reached", () => {
        const fiveHour = limit({ resetAt: new Date(START + 10 * MINUTE).toISOString() })
        const wait = state()

        expect(advance(wait, fiveHour, START + 10 * MINUTE)).toBeUndefined()
        expect(wait.pastReset).toBe(true)
        expect(wait.checks).toBe(0)
        expect(advance(wait, fiveHour, START + 25 * MINUTE)).toBeUndefined()
    })

    it("grants a plain retry at the reset, and the final one only after the ordinary budget is spent", () => {
        const wait = { checks: 2, pastReset: true, resetRearmed: false, finalRearmed: false }

        expect(planQuotaResetRetry(wait, { attempts: 0, maxAttempts: 5 })).toEqual({
            delayMs: 0,
            final: false,
            resetAttempts: true,
        })
        // One failure after the reset is still an ordinary retry, not the final grant.
        expect(planQuotaResetRetry(wait, { attempts: 1, maxAttempts: 5 })).toBeUndefined()
        expect(planQuotaResetRetry(wait, { attempts: 4, maxAttempts: 5 })).toBeUndefined()
        expect(planQuotaResetRetry(wait, { attempts: 5, maxAttempts: 5 })).toEqual({
            delayMs: USAGE_LIMIT_RECHECK_MS,
            final: true,
            resetAttempts: false,
        })
        expect(planQuotaResetRetry(wait, { attempts: 5, maxAttempts: 5 })).toBeUndefined()
    })

    it("grants no plain retry before a quota wait ever reached its reset", () => {
        const budget = { attempts: 0, maxAttempts: 5 }
        expect(planQuotaResetRetry(state(), budget)).toBeUndefined()
        expect(
            planQuotaResetRetry({ checks: 2, pastReset: false, resetRearmed: false, finalRearmed: false }, budget),
        ).toBeUndefined()
    })

    it("does not wait for a window resetting beyond five hours", () => {
        const weekly = limit({
            quotaType: "weekly",
            label: "Weekly",
            resetAt: new Date(START + 3 * 24 * 60 * MINUTE).toISOString(),
        })

        expect(planUsageLimitWait(weekly, START)).toBeUndefined()
        expect(advance(state(), weekly, START)).toBeUndefined()
    })

    it("waits for a five-hour window that states no reset, up to a bounded number of checks", () => {
        const noReset = limit({ windowSeconds: 5 * 60 * 60 })
        const wait = state()
        let now = START
        let checks = 0

        while (advance(wait, noReset, now)) {
            checks += 1
            now += USAGE_LIMIT_RECHECK_MS
        }

        expect(checks).toBe(MAX_USAGE_LIMIT_CHECKS)
        expect(wait.checks).toBe(MAX_USAGE_LIMIT_CHECKS)
        expect(wait.pastReset).toBe(false)
    })

    it("hands a reset that already passed to ordinary retries", () => {
        const passed = limit({ resetAt: new Date(START - MINUTE).toISOString() })
        const wait = state()

        expect(advance(wait, passed, START)).toBeUndefined()
        expect(wait.pastReset).toBe(true)
        expect(wait.checks).toBe(0)
    })

    it("does not hold a monthly window without a reset even when its own length is short", () => {
        const shortWeekly = limit({ quotaType: "weekly", windowSeconds: 2 * 60 * 60 })
        const monthly = limit({ quotaType: "monthly", windowSeconds: 30 * 24 * 60 * 60 })

        expect(advance(state(), shortWeekly, START)).toMatchObject({ check: 1 })
        expect(advance(state(), monthly, START)).toBeUndefined()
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
            nextCheckAt: new Date(wait!.nextCheckAtMs).toISOString(),
            check: wait!.check,
            maxChecks: MAX_USAGE_LIMIT_CHECKS,
        }).toEqual({
            quotaType: "5hour",
            label: "Antigravity 5h",
            resetAt: new Date(START + 40 * MINUTE).toISOString(),
            windowSeconds: 18_000,
            nextCheckAt: new Date(START + USAGE_LIMIT_RECHECK_MS).toISOString(),
            check: 1,
            maxChecks: 21,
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
        await expect(
            (async () => {
                for await (const _ of stream) {
                    // consume
                }
            })(),
        ).rejects.toThrow("quota reached")
        expect(calls).toBe(1)
        expect(waits).toEqual([])
    })

    it("grants maxAttempts ordinary retries after reset followed by exactly one final retry 15 minutes later", async () => {
        vi.useFakeTimers()
        try {
            const baseNow = START
            vi.setSystemTime(baseNow)
            const resetAt = new Date(baseNow + 10 * MINUTE).toISOString()
            const fiveHour = limit({ resetAt })
            let calls = 0
            const api = {
                getProviderId: () => "antigravity",
                getModel: () => ({ id: "gemini-4-neon", info: {} }),
                recognizeUsageLimit: async (err: unknown) => (err instanceof UsageLimitError ? err.limit : undefined),
                createMessage: async function* () {
                    calls += 1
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
            await expect(
                (async () => {
                    for await (const _ of stream) {
                        // consume
                    }
                })(),
            ).rejects.toThrow("quota reached")

            // 1 initial check wait (10m) + 3 ordinary retries (0ms, 2s, 3s) + 1 final retry (15m) = 5 waits / 6 calls total.
            expect(retryDelays).toEqual([10 * MINUTE, 0, 2_000, 3_000, USAGE_LIMIT_RECHECK_MS])
            expect(calls).toBe(6)
        } finally {
            vi.useRealTimers()
        }
    })
})
