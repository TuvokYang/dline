import type { AccountUsageData } from "@shared/ExtensionMessage"
import { OpenAiCodexAuthStatus, type OpenAiCodexAuthStatusResponse } from "@shared/proto/dline/account"
import { AccountUsage } from "@shared/proto/dline/state"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UsageBar } from "@/components/chat/UsageBar"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { OpenAiCodexOAuthControl } from "../OpenAiCodexOAuthControl"
import { ProviderUsage } from "../ProviderUsage"

const mocks = vi.hoisted(() => ({
    accountUsage: undefined as AccountUsageData | undefined,
    mode: "act" as "act" | "plan",
    getOpenAiCodexAuthStatus: vi.fn<() => Promise<OpenAiCodexAuthStatusResponse>>(),
    getProviderUsage: vi.fn(),
    cancel: vi.fn(),
    subscribe: vi.fn<(request: { profileId: string }, callbacks: { onResponse: (usage: AccountUsage) => void }) => () => void>(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({
        accountUsage: mocks.accountUsage,
        apiConfiguration: { actModeProfileId: "profile-usage", planModeProfileId: "profile-plan" },
        mode: mocks.mode,
    }),
}))

vi.mock("@/services/grpc-client", () => ({
    AccountServiceClient: {
        getOpenAiCodexAuthStatus: () => mocks.getOpenAiCodexAuthStatus(),
        getProviderUsage: () => mocks.getProviderUsage(),
        subscribeToProviderUsage: mocks.subscribe,
        startOpenAiCodexSignIn: vi.fn(),
        completeOpenAiCodexCallbackUri: vi.fn(),
        importOpenAiCodexCredentialJson: vi.fn(),
        cancelOpenAiCodexSignIn: vi.fn(),
        signOutOpenAiCodexProfile: vi.fn(),
        consumeAccountUsageResetCredit: vi.fn(),
    },
}))

function buildOpenCodeUsage(used: { fiveHour: number; weekly: number; monthly: number }): AccountUsageData {
    return {
        profileId: "profile-usage",
        providerId: "opencode",
        currency: "USD",
        planType: "opencode-go",
        isAvailable: true,
        quotas: [
            { type: "5hour", label: "5 Hour", shortLabel: "5h", used: used.fiveHour, limit: 100 },
            { type: "weekly", label: "Weekly", shortLabel: "week", used: used.weekly, limit: 100 },
            { type: "monthly", label: "Monthly", shortLabel: "month", used: used.monthly, limit: 100 },
        ],
    }
}

function renderUsageSurfaces(usage: AccountUsageData, language: "en" | "zh-CN" = "en") {
    mocks.accountUsage = usage
    return render(
        <UiLanguageProvider language={language}>
            <UsageBar />
            <ProviderUsage enabled profileId="profile-usage" />
        </UiLanguageProvider>,
    )
}

describe("Provider usage summary and Codex plan presentation", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        mocks.accountUsage = undefined
        mocks.mode = "act"
        mocks.getProviderUsage.mockResolvedValue({})
        mocks.subscribe.mockReturnValue(mocks.cancel)
    })

    it.each(["en", "zh-CN"] as const)("shows Moonshot funds and local tokens in both %s surfaces", async (language) => {
        const cn = language === "zh-CN"
        const amount = cn ? "¥4.50" : "$4.50"
        const usage: AccountUsageData = {
            profileId: "profile-usage",
            providerId: "moonshot",
            currency: cn ? "CNY" : "USD",
            remainingBalance: 4.5,
            toppedUpBalance: -1,
            grantedBalance: 4.5,
            local: {
                usageReported: true,
                inputTokens: 60,
                cacheReadTokens: 40,
                cacheHitTokens: 40,
                cacheMissTokens: 60,
                outputTokens: 12,
                thoughtsTokens: 4,
            },
        }
        renderUsageSurfaces(usage, language)
        const trigger = screen.getByRole("button", { name: cn ? "提供方用量" : "Provider usage" })
        expect(trigger).toHaveTextContent(amount)
        fireEvent.focus(trigger)
        expect(await screen.findByRole("tooltip")).toHaveTextContent(cn ? "-¥1.00" : "-$1.00")
        fireEvent.blur(trigger)
        fireEvent.click(screen.getByRole("button", { name: `${cn ? "用量" : "Usage"} ${amount}` }))
        fireEvent.click(trigger)
        for (const surface of [screen.getByRole("group"), screen.getByRole("dialog")]) {
            const details = within(surface)
            expect(details.getByText(cn ? "可用余额" : "Available balance")).toBeVisible()
            expect(details.getByText(cn ? "代金券" : "Vouchers")).toBeVisible()
            expect(details.getByText(cn ? "-¥1.00" : "-$1.00")).toBeVisible()
            expect(details.getByText(cn ? "今日输入：100" : "Today In: 100")).toBeVisible()
            expect(details.getByText(cn ? "今日输出：12" : "Today Out: 12")).toBeVisible()
            expect(details.getByText(/40%/)).toBeVisible()
        }
        const next = AccountUsage.create({ ...usage, remainingBalance: 0, grantedBalance: 0, local: undefined })
        mocks.getProviderUsage.mockResolvedValueOnce(next)
        fireEvent.click(within(screen.getByRole("dialog")).getByRole("button"))
        await waitFor(() => expect(trigger).toHaveTextContent(cn ? "¥0.00" : "$0.00"))
        expect(screen.getByRole("dialog")).not.toHaveTextContent("40%")
    })

    it("does not show a stale Moonshot balance across mode switches or voucher labels on DeepSeek", () => {
        const base = { profileId: "profile-usage", currency: "CNY", remainingBalance: 8, grantedBalance: 2, toppedUpBalance: 6 }
        mocks.accountUsage = { ...base, providerId: "moonshot" }
        const view = () => (
            <UiLanguageProvider language="en">
                <UsageBar />
            </UiLanguageProvider>
        )
        const { rerender } = render(view())
        fireEvent.click(screen.getByRole("button", { name: "Provider usage" }))
        expect(screen.getByRole("dialog")).toHaveTextContent("¥2.00")
        mocks.mode = "plan"
        rerender(view())
        expect(screen.queryByRole("dialog")).toBeNull()
        expect(screen.queryByText("¥8.00")).toBeNull()
        mocks.accountUsage = { ...base, providerId: "deepseek", profileId: "profile-plan", remainingBalance: 9 }
        rerender(view())
        fireEvent.click(screen.getByRole("button", { name: "Provider usage" }))
        expect(screen.getByRole("dialog")).toHaveTextContent("¥9.00")
        expect(screen.getByRole("dialog")).not.toHaveTextContent("¥2.00")
    })

    it("observes another Profile, retains data on failure, recovers and unsubscribes without a unary request", () => {
        const card = (id: string) => (
            <UiLanguageProvider language="en">
                <ProviderUsage enabled profileId={id} />
            </UiLanguageProvider>
        )
        const { rerender, unmount } = render(card("other"))
        const [request, stream] = mocks.subscribe.mock.calls[0]
        expect(request.profileId).toBe("other")
        const value = { profileId: "other", currency: "USD", remainingBalance: 42, retrievedAt: new Date().toISOString() }
        act(() => stream.onResponse(AccountUsage.create({ ...value, lastError: "offline" })))
        expect(screen.getByText(/42/)).toBeVisible()
        expect(screen.getByRole("status")).toHaveTextContent("Usage lookup failed")
        act(() => stream.onResponse(AccountUsage.create({ ...value, remainingBalance: 31 })))
        expect(screen.queryByRole("status")).toBeNull()
        expect(screen.getByText(/31/)).toBeVisible()
        rerender(card("next"))
        expect(mocks.cancel).toHaveBeenCalledTimes(1)
        act(() => stream.onResponse(AccountUsage.create(value)))
        expect(screen.queryByText(/42/)).toBeNull()
        expect(mocks.getProviderUsage).not.toHaveBeenCalled()
        unmount()
        expect(mocks.cancel).toHaveBeenCalledTimes(2)
    })

    it("offers manual refresh before a Claude reading, without any automatic query", async () => {
        renderUsageSurfaces({ profileId: "profile-usage", providerId: "claude-code", currency: "", isAvailable: false })
        expect(mocks.getProviderUsage).not.toHaveBeenCalled()
        const trigger = screen.getByRole("button", { name: "Provider usage" })
        expect(trigger).not.toHaveTextContent("0%")
        fireEvent.click(trigger)
        expect(mocks.getProviderUsage).not.toHaveBeenCalled()
        mocks.getProviderUsage.mockResolvedValueOnce(AccountUsage.create({ profileId: "profile-usage", lastError: "offline" }))
        const menu = screen.getByRole("dialog")
        fireEvent.click(within(menu).getByRole("button", { name: "Refresh Provider usage" }))
        expect(await within(menu).findByRole("status")).toHaveTextContent("offline")
        expect(trigger).toBeEmptyDOMElement()
        expect(mocks.getProviderUsage).toHaveBeenCalledOnce()
    })

    it("keeps the reading during a rejected manual refresh and clears both detail surfaces on recovery", async () => {
        const usage = buildOpenCodeUsage({ fiveHour: 3, weekly: 10, monthly: 20 })
        renderUsageSurfaces(usage)
        const trigger = screen.getByRole("button", { name: "Provider usage" })
        fireEvent.click(trigger)
        const menu = within(screen.getByRole("dialog"))
        mocks.getProviderUsage.mockRejectedValueOnce(new Error("transport unavailable"))
        fireEvent.click(menu.getByRole("button", { name: "Refresh Provider usage" }))
        const failure = (await menu.findByRole("alert")).textContent
        if (!failure) throw new Error("Missing refresh failure detail")
        expect(trigger.textContent).toBe("5h: 97%")
        fireEvent.click(trigger)
        fireEvent.focus(trigger)
        expect(await screen.findByRole("tooltip")).toHaveTextContent(failure)
        fireEvent.blur(trigger)
        fireEvent.click(trigger)
        const reopened = within(screen.getByRole("dialog"))
        mocks.getProviderUsage.mockResolvedValueOnce(
            AccountUsage.create({
                profileId: usage.profileId,
                retrievedAt: new Date().toISOString(),
                quotas: [{ type: "5hour", label: "5 Hour", shortLabel: "5h", used: 14, limit: 100 }],
            }),
        )
        fireEvent.click(reopened.getByRole("button", { name: "Refresh Provider usage" }))
        await waitFor(() => expect(trigger.textContent).toBe("5h: 86%"))
        expect(reopened.queryByRole("alert")).toBeNull()
        fireEvent.click(trigger)
        fireEvent.focus(trigger)
        expect(await screen.findByRole("tooltip")).not.toHaveTextContent(failure)
    })

    it.each([
        {
            name: "prefers active 5h over lower monthly remaining",
            used: { fiveHour: 14, weekly: 5, monthly: 52 },
            barText: "5h: 86%",
            settingsSummary: "5 Hour 86%",
        },
        {
            name: "advances to weekly when 5h is 100% remaining even if monthly is lower",
            used: { fiveHour: 0, weekly: 5, monthly: 52 },
            barText: "week: 95%",
            settingsSummary: "Weekly 95%",
        },
        {
            name: "advances to weekly when 5h rounds to 100% remaining",
            used: { fiveHour: 0.2, weekly: 5, monthly: 52 },
            barText: "week: 95%",
            settingsSummary: "Weekly 95%",
        },
        {
            name: "advances to monthly when both 5h and weekly are 100% remaining",
            used: { fiveHour: 0, weekly: 0, monthly: 52 },
            barText: "month: 48%",
            settingsSummary: "Monthly 48%",
        },
        {
            name: "falls back to 5h when all windows are 100% remaining",
            used: { fiveHour: 0, weekly: 0, monthly: 0 },
            barText: "5h: 100%",
            settingsSummary: "5 Hour 100%",
        },
        {
            name: "prioritizes a 0% blocking window ahead of active 5h",
            used: { fiveHour: 14, weekly: 5, monthly: 100 },
            barText: "month: 0%",
            settingsSummary: "Monthly 0%",
        },
    ])("keeps chat bar and settings summary aligned: $name", ({ used, barText, settingsSummary }) => {
        renderUsageSurfaces(buildOpenCodeUsage(used))

        expect(screen.getByRole("button", { name: "Provider usage" })).toHaveTextContent(barText)
        expect(screen.getByRole("button", { name: `Usage ${settingsSummary}` })).toBeVisible()
    })

    it.each([
        { rawPlan: "plus", expectedLabel: "Plus" },
        { rawPlan: "prolite", expectedLabel: "Pro 100" },
        { rawPlan: "pro", expectedLabel: "Pro 200" },
        { rawPlan: "promax", expectedLabel: "Pro 500" },
    ])("formats ChatGPT plan tier $rawPlan as $expectedLabel in auth card and usage details", async ({
        rawPlan,
        expectedLabel,
    }) => {
        mocks.accountUsage = {
            profileId: "profile-usage",
            providerId: "openai-codex",
            currency: "",
            planType: rawPlan,
            isAvailable: true,
            quotas: [{ type: "weekly", label: "7 day", shortLabel: "7d", used: 20, limit: 100 }],
        }
        mocks.getOpenAiCodexAuthStatus.mockResolvedValue({
            profileId: "profile-usage",
            status: OpenAiCodexAuthStatus.OPEN_AI_CODEX_AUTH_STATUS_AUTHENTICATED,
            flowId: "",
            account: {
                accountId: "acct-1",
                displayName: "user@example.com",
                email: "user@example.com",
                accountType: rawPlan,
                expiresAtMs: 1_900_000_000_000,
            },
        })

        render(
            <UiLanguageProvider language="en">
                <OpenAiCodexOAuthControl profileId="profile-usage" />
            </UiLanguageProvider>,
        )

        await waitFor(() => {
            expect(screen.getByText(expectedLabel)).toBeVisible()
        })
        fireEvent.click(await screen.findByRole("button", { name: "Usage 7 day 80%" }))
        expect(screen.getAllByText(expectedLabel)).toHaveLength(2)
    })

    it("preserves non-Codex provider plan labels verbatim in usage details", () => {
        renderUsageSurfaces(buildOpenCodeUsage({ fiveHour: 14, weekly: 5, monthly: 52 }))
        fireEvent.click(screen.getByRole("button", { name: "Usage 5 Hour 86%" }))

        expect(screen.getByText("opencode-go")).toBeVisible()
    })

    it("keeps a blank chat trigger for the first failure and exposes details without changing settings", async () => {
        renderUsageSurfaces({
            profileId: "profile-usage",
            providerId: "antigravity",
            currency: "",
            isAvailable: false,
            lastError: "Antigravity usage query timed out after 15s.",
            lastAttemptAt: "2026-12-07T15:00:00.000Z",
        })

        const trigger = screen.getByRole("button", { name: "Provider usage" })
        expect(trigger).toBeEmptyDOMElement()
        const settingsTrigger = screen.getByRole("button", { name: /^Usage Usage lookup failed$/i })
        expect(settingsTrigger).not.toBeDisabled()
        expect(screen.getByText("Antigravity usage query timed out after 15s.")).toBeVisible()

        fireEvent.click(settingsTrigger)
        expect(screen.getByText("Antigravity usage query timed out after 15s.")).toBeVisible()
        fireEvent.focus(trigger)
        expect(await screen.findByRole("tooltip")).toHaveTextContent("Antigravity usage query timed out after 15s.")
        fireEvent.click(trigger)
        const details = within(screen.getByRole("dialog"))
        expect(details.getByRole("status")).toHaveTextContent("Antigravity usage query timed out after 15s.")
        expect(details.getByRole("button", { name: "Refresh Provider usage" })).toBeEnabled()
    })

    it("keeps only the preserved quota in chat and shows the age and failure in both details", async () => {
        renderUsageSurfaces({
            profileId: "profile-usage",
            providerId: "antigravity",
            currency: "",
            isAvailable: true,
            retrievedAt: new Date(Date.now() - 120_000).toISOString(),
            quotas: [{ type: "5hour", label: "Antigravity 5h", shortLabel: "5h", used: 25, limit: 100 }],
            lastError: "Antigravity usage query timed out after 15s.",
            lastAttemptAt: new Date().toISOString(),
        })

        const trigger = screen.getByRole("button", { name: "Provider usage" })
        expect(trigger.textContent).toBe("5h: 75%")
        expect(screen.getByText(/2m ago/i)).toBeVisible()

        fireEvent.click(screen.getByRole("button", { name: "Usage Antigravity 5h 75%" }))
        expect(screen.getByText("Antigravity usage query timed out after 15s.")).toBeVisible()
        expect(screen.getByText(/2m ago/i)).toBeVisible()
        fireEvent.focus(trigger)
        const preview = await screen.findByRole("tooltip")
        expect(preview).toHaveTextContent("Antigravity usage query timed out after 15s.")
        expect(preview).toHaveTextContent(/2m ago/i)
        fireEvent.click(trigger)
        const details = within(screen.getByRole("dialog"))
        expect(details.getByRole("status")).toHaveTextContent("Antigravity usage query timed out after 15s.")
        expect(details.getByText(/2m ago/i)).toBeVisible()
    })
})
