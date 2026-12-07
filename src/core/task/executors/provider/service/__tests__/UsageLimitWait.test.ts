import {
    advanceUsageLimitWait,
    MAX_USAGE_LIMIT_CHECKS,
    planQuotaResetRetry,
    planUsageLimitWait,
    USAGE_LIMIT_RECHECK_MS,
    type UsageLimitExhaustion,
    type UsageLimitWaitState,
} from "@core/api/usage-limit"
import { describe, expect, it } from "vitest"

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

    it("grants a plain retry at the reset and one final retry 15 minutes later", () => {
        const wait = { checks: 2, pastReset: true, resetRearmed: false, finalRearmed: false }

        expect(planQuotaResetRetry(wait)).toEqual({ delayMs: 0, final: false })
        expect(planQuotaResetRetry(wait)).toEqual({ delayMs: USAGE_LIMIT_RECHECK_MS, final: true })
        expect(planQuotaResetRetry(wait)).toBeUndefined()
    })

    it("grants no plain retry before a quota wait ever reached its reset", () => {
        expect(planQuotaResetRetry(state())).toBeUndefined()
        expect(planQuotaResetRetry({ checks: 2, pastReset: false, resetRearmed: false, finalRearmed: false })).toBeUndefined()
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
