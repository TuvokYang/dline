import type { AccountUsage } from "@core/api"
import { OpenCodeHandler } from "@core/api/providers/opencode"
import { mockFetchForTesting } from "@shared/net"
import { ApiProfile } from "@shared/proto/dline/profile"
import { OpenCodeMode, OpenCodeProviderConfig } from "@shared/proto/dline/provider/opencode"
import { describe, expect, it, vi } from "vitest"
import { decorateProviderAccountUsage } from "../provider-usage"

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
