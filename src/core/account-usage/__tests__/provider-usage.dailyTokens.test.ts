import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import type { AccountUsage } from "@core/api"
import { MoonshotHandler } from "@core/api/providers/moonshot"
import { OpenCodeHandler } from "@core/api/providers/opencode"
import * as paths from "@core/metrics/MetricsPaths"
import { MetricsRepository } from "@core/metrics/MetricsRepository"
import type { UsageEvent } from "@shared/metrics/events"
import { mockFetchForTesting } from "@shared/net"
import { ApiProfile } from "@shared/proto/dline/profile"
import { OpenCodeMode, OpenCodeProviderConfig } from "@shared/proto/dline/provider/opencode"
import { describe, expect, it, vi } from "vitest"
import { decorateProviderAccountUsage, readUsage } from "../provider-usage"

describe("provider daily token readings", () => {
    const profile = ApiProfile.create({ id: "subscription-a", provider: "claude-code" })

    it.each([
        { currency: "USD", planType: "pro" },
        { currency: "USD", planType: "pro", dailyInputTokens: 0, dailyOutputTokens: 0 },
        { currency: "USD", dailyInputTokens: 42 },
        { currency: "USD", dailyOutputTokens: 7 },
    ])("preserves the exact metrics reported by the provider: %j", (reported: AccountUsage) => {
        const usage = decorateProviderAccountUsage(profile, reported)

        expect(usage?.dailyInputTokens).toBe(reported.dailyInputTokens)
        expect(usage?.dailyOutputTokens).toBe(reported.dailyOutputTokens)
        expect(usage?.local).toBeUndefined()
    })

    it("reads Moonshot usage for just the local day and Profile alongside the official balance", async () => {
        await mkdir("tmp", { recursive: true })
        const dir = await mkdtemp(path.resolve("tmp", "moonshot-usage-"))
        const databasePath = path.join(dir, "metrics.db")
        const location = vi.spyOn(paths, "globalMetricsDatabasePath").mockReturnValue(databasePath)
        const midnight = new Date(2026, 5, 2).getTime()
        const event = (sequence: number, profileId: string, observedAtMs: number): UsageEvent => ({
            kind: "usage",
            eventId: `event-${sequence}`,
            observedAtMs,
            sequence,
            workspaceId: "test",
            taskId: "task",
            profileId,
            providerId: "moonshot",
            modelId: "kimi-k3",
            keyFingerprint: "test",
            logicalRequestId: `request-${sequence}`,
            roundId: `round-${sequence}`,
            inputTokens: 60,
            cacheReadTokens: 40,
            outputTokens: 12,
            thoughtsTokens: 4,
            usageReported: true,
            costComplete: false,
            currencyMixed: false,
            usageQuality: "exact",
        })
        vi.useFakeTimers({ toFake: ["Date"], now: midnight + 60_000 })
        try {
            const repo = await MetricsRepository.open({ scope: { level: "global", scopeId: "", databasePath } })
            try {
                await repo.record([event(1, "a", midnight - 60_000), event(2, "a", midnight), event(3, "b", midnight)])
            } finally {
                await repo.close()
            }
            const profile = ApiProfile.create({ id: "a", provider: "moonshot", apiKey: "test-key", enabled: true })
            const target = { profile, workspaceId: "test", buildHandler: () => new MoonshotHandler({ profile, mode: "act" }) }
            const data = { available_balance: 12, voucher_balance: 4, cash_balance: 8 }
            const read = () => readUsage(target, new AbortController().signal)
            await mockFetchForTesting(
                async () => Response.json({ status: true, code: 0, data }),
                async () => {
                    expect(await read()).toMatchObject({
                        kind: "success",
                        usage: {
                            profileId: "a",
                            remainingBalance: 12,
                            local: { inputTokens: 60, cacheReadTokens: 40, outputTokens: 12, thoughtsTokens: 4 },
                        },
                    })
                    vi.setSystemTime(new Date(2026, 5, 3))
                    expect(await read()).toMatchObject({
                        kind: "success",
                        usage: { remainingBalance: 12, local: { inputTokens: 0, cacheReadTokens: 0, outputTokens: 0 } },
                    })
                },
            )
        } finally {
            vi.useRealTimers()
            location.mockRestore()
            await rm(dir, { recursive: true, force: true })
        }
    })

    it("publishes OpenCode Go 5-hour quota under the shared 5hour type", async () => {
        const goProfile = ApiProfile.create({
            id: "opencode-go-profile",
            provider: "opencode",
            apiKey: "oc-key",
            opencode: OpenCodeProviderConfig.create({ mode: OpenCodeMode.OPEN_CODE_MODE_GO }),
        })
        const handler = new OpenCodeHandler({ profile: goProfile, mode: "act" })
        const request = vi.fn().mockResolvedValueOnce(
            new Response(
                JSON.stringify({
                    usage: {
                        rolling: { percent: 14, resetsAt: "2026-12-07T07:52:38.000Z" },
                        weekly: { percent: 5, resetsAt: "2026-12-14T00:00:00.000Z" },
                        monthly: { percent: 52, resetsAt: "2027-01-04T11:44:30.000Z" },
                    },
                }),
                { status: 200, headers: { "Content-Type": "application/json" } },
            ),
        )

        const usage = decorateProviderAccountUsage(
            goProfile,
            await mockFetchForTesting(request as typeof fetch, () => handler.getAccountUsage()),
        )

        expect(usage?.planType).toBe("opencode-go")
        expect(usage?.quotas).toMatchObject([
            { type: "5hour", label: "5 Hour", shortLabel: "5h", used: 14, limit: 100 },
            { type: "weekly", label: "Weekly", shortLabel: "week", used: 5, limit: 100 },
            { type: "monthly", label: "Monthly", shortLabel: "month", used: 52, limit: 100 },
        ])
    })
})
