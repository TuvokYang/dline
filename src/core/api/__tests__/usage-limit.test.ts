import type { AccountUsageData } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import {
    blockingUsageQuota,
    exhaustedQuotas,
    isUsageLimitExhaustion,
    planUsageLimitWait,
    USAGE_LIMIT_HOLD_MS,
    USAGE_LIMIT_RECHECK_MS,
    type UsageLimitExhaustion,
    usageLimitFromQuota,
} from "../usage-limit"

const NOW = Date.parse("2026-12-07T07:31:09.000Z")

function limit(overrides: Partial<UsageLimitExhaustion> = {}): UsageLimitExhaustion {
    return { quotaType: "5hour", label: "Antigravity 5h", message: "quota reached", ...overrides }
}

function quota(used: number, type = "5hour", resetAt?: string) {
    return { type, label: type, used, limit: 100, windowSeconds: 18_000, ...(resetAt ? { resetAt } : {}) }
}

function usage(quotas: ReturnType<typeof quota>[]): AccountUsageData {
    return { currency: "", quotas }
}

describe("planUsageLimitWait", () => {
    it("rechecks a 5-hour window every 15 minutes while its reset is further out", () => {
        const resetAt = new Date(NOW + 3 * 60 * 60 * 1000).toISOString()
        expect(planUsageLimitWait(limit({ resetAt }), NOW)?.nextCheckAtMs).toBe(NOW + USAGE_LIMIT_RECHECK_MS)
    })

    it("waits for a reset closer than the recheck interval", () => {
        const resetAt = NOW + 8 * 60 * 1000
        expect(planUsageLimitWait(limit({ resetAt: new Date(resetAt).toISOString() }), NOW)?.nextCheckAtMs).toBe(resetAt)
    })

    it("probes at once when the reset already passed", () => {
        const resetAt = new Date(NOW - 1000).toISOString()
        expect(planUsageLimitWait(limit({ resetAt }), NOW)?.nextCheckAtMs).toBe(NOW)
    })

    it("does not hold a window whose reset is beyond the horizon", () => {
        const resetAt = new Date(NOW + USAGE_LIMIT_HOLD_MS + 60_000).toISOString()
        expect(planUsageLimitWait(limit({ quotaType: "weekly", resetAt }), NOW)).toBeUndefined()
    })

    it("holds a weekly window that resets inside the horizon", () => {
        const resetAt = new Date(NOW + 3 * 60 * 60 * 1000).toISOString()
        expect(planUsageLimitWait(limit({ quotaType: "weekly", resetAt }), NOW)?.nextCheckAtMs).toBe(NOW + USAGE_LIMIT_RECHECK_MS)
    })

    it("holds a 5-hour window that states no reset", () => {
        expect(planUsageLimitWait(limit(), NOW)?.nextCheckAtMs).toBe(NOW + USAGE_LIMIT_RECHECK_MS)
    })

    it("does not hold a monthly window that states no reset", () => {
        expect(planUsageLimitWait(limit({ quotaType: "monthly", windowSeconds: 2_592_000 }), NOW)).toBeUndefined()
    })
})

describe("usage snapshots", () => {
    it("reads only quotas at or over their limit", () => {
        expect(exhaustedQuotas(usage([quota(99), quota(100), quota(100, "weekly")]))).toHaveLength(2)
    })

    it("prefers the exhausted window whose reset can be waited for", () => {
        const weeklyFar = quota(100, "weekly", new Date(NOW + 2 * 86_400_000).toISOString())
        const fiveHour = quota(100, "5hour", new Date(NOW + 60 * 60 * 1000).toISOString())
        expect(blockingUsageQuota(usage([weeklyFar, fiveHour]), NOW)?.type).toBe("5hour")
    })

    it("describes an exhausted quota in the shared shape", () => {
        expect(usageLimitFromQuota(quota(100, "5hour", new Date(NOW).toISOString()), "quota reached")).toMatchObject({
            quotaType: "5hour",
            resetAt: new Date(NOW).toISOString(),
            windowSeconds: 18_000,
            message: "quota reached",
        })
    })

    it("recognizes a structured limit and rejects an incomplete one", () => {
        expect(isUsageLimitExhaustion(limit())).toBe(true)
        expect(isUsageLimitExhaustion({ quotaType: "5hour" })).toBe(false)
        expect(isUsageLimitExhaustion(undefined)).toBe(false)
    })
})
