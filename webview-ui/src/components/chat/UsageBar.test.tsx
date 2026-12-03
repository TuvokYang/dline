import type { AccountUsageData } from "@shared/ExtensionMessage"
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { hoverPastTooltipDelay } from "@/components/ui/__tests__/tooltipHover"

const mockedContext = vi.hoisted(() => ({ value: {} as Record<string, unknown> }))
const usageServiceMocks = vi.hoisted(() => ({
    consumeAccountUsageResetCredit: vi.fn(),
    getProviderUsage: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    __esModule: true,
    useExtensionState: () => mockedContext.value,
}))
vi.mock("@/services/grpc-client", () => ({
    AccountServiceClient: usageServiceMocks,
}))

class TestResizeObserver implements ResizeObserver {
    disconnect = vi.fn()
    observe = vi.fn()
    unobserve = vi.fn()
}

beforeAll(() => {
    globalThis.ResizeObserver = TestResizeObserver
    Object.defineProperties(HTMLElement.prototype, {
        hasPointerCapture: { configurable: true, value: () => false },
        releasePointerCapture: { configurable: true, value: () => undefined },
        setPointerCapture: { configurable: true, value: () => undefined },
    })
})

import { UsageBar } from "./UsageBar"

function usage(quotas: NonNullable<AccountUsageData["quotas"]>): AccountUsageData {
    return {
        profileId: "profile-a",
        providerId: "openai-codex",
        currency: "",
        quotas,
    }
}

/** Codex windows as its provider projects them, with the compact labels it supplies. */
const codexFiveHour = { type: "5hour", label: "5 hour", shortLabel: "5h" } as const
const codexSevenDay = { type: "weekly", label: "7 day", shortLabel: "7d" } as const

describe("UsageBar", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        usageServiceMocks.consumeAccountUsageResetCredit.mockResolvedValue(undefined)
    })

    it("prefers the active five-hour window once it is below 100% remaining", () => {
        mockedContext.value = {
            accountUsage: usage([
                { ...codexFiveHour, used: 20, limit: 100 },
                { ...codexSevenDay, used: 83, limit: 100 },
            ]),
        }

        render(<UsageBar />)

        expect(screen.getByRole("button", { name: "Provider usage" })).toHaveTextContent("5h: 80%")
    })

    it("drops a quota whose reading is unusable rather than reporting it as exhausted", () => {
        mockedContext.value = {
            accountUsage: usage([
                { ...codexFiveHour, used: Number.NaN, limit: 100 },
                { ...codexSevenDay, used: 40, limit: 100 },
            ]),
        }

        render(<UsageBar />)

        // An unreadable quota says nothing about the account. Reporting it as 0%
        // would both render "NaN%" and claim the account is blocked.
        const bar = screen.getByRole("button", { name: "Provider usage" })
        expect(bar).toHaveTextContent("7d: 60%")
        expect(bar).not.toHaveTextContent("NaN")
    })

    it("surfaces an exhausted window instead of the five-hour headroom that does not block", () => {
        mockedContext.value = {
            accountUsage: {
                ...usage([
                    { type: "5hour", label: "5 hour", shortLabel: "5h", used: 20, limit: 100 },
                    { type: "weekly", label: "This week", shortLabel: "week", used: 3, limit: 100 },
                    { type: "weekly_scoped", label: "Fable this week", shortLabel: "Fable week", used: 100, limit: 100 },
                ]),
                providerId: "claude-code",
            },
        }

        render(<UsageBar />)

        // The exhausted window is what blocks the next request, so reporting
        // "5h: 80%" here would contradict the account's own blocked state.
        expect(screen.getByRole("button", { name: "Provider usage" })).toHaveTextContent("Fable week: 0%")
    })

    it("names each window the way its provider does", () => {
        // A Claude week is a calendar week and a Codex window is a rolling seven
        // days; the bar shows the provider's own abbreviation for either.
        mockedContext.value = {
            accountUsage: {
                ...usage([{ type: "weekly", label: "This week", shortLabel: "week", used: 30, limit: 100 }]),
                providerId: "claude-code",
            },
        }

        render(<UsageBar />)

        expect(screen.getByRole("button", { name: "Provider usage" })).toHaveTextContent("week: 70%")
    })

    it("falls back to the full label when the provider supplies no abbreviation", () => {
        mockedContext.value = { accountUsage: usage([{ type: "monthly", label: "Monthly", used: 10, limit: 100 }]) }

        render(<UsageBar />)

        expect(screen.getByRole("button", { name: "Provider usage" })).toHaveTextContent("Monthly: 90%")
    })

    it("renders the tooltip like the details panel without its title or reset actions", async () => {
        const user = userEvent.setup()
        const resetCreditExpiresAt = "2030-03-25T00:00:00.000Z"
        mockedContext.value = {
            accountUsage: {
                ...usage([
                    { type: "5hour", label: "5 hour", used: 20, limit: 100, resetAt: "2030-01-01T12:00:00.000Z" },
                    { type: "weekly", label: "7 day", used: 83, limit: 100 },
                ]),
                planType: "plus",
                resetCreditsAvailableCount: 1,
                resetCredits: [{ id: "credit-a", expiresAt: resetCreditExpiresAt }],
            },
        }

        render(<UsageBar />)
        await hoverPastTooltipDelay(user, screen.getByRole("button", { name: "Provider usage" }))

        const tooltip = await screen.findByRole("tooltip")
        const visibleTooltip = document.querySelector('[data-usage-surface="preview"]')
        expect(visibleTooltip).toHaveClass("w-72", "overflow-visible", "border-dropdown-border", "bg-menu", "text-foreground")
        expect(visibleTooltip).toHaveAttribute("data-align", "end")
        expect(document.querySelectorAll('[data-slot="tooltip-content"]')).toHaveLength(1)
        expect(document.querySelector('[data-slot="click-menu-content"]')).not.toBeInTheDocument()
        expect(within(tooltip).getByText("80% remaining")).toBeInTheDocument()
        expect(within(tooltip).getByText("17% remaining")).toBeInTheDocument()
        const fiveHourProgress = within(tooltip).getByRole("progressbar", { name: "5 hour usage" })
        const weeklyProgress = within(tooltip).getByRole("progressbar", { name: "7 day usage" })
        expect(fiveHourProgress).toHaveAttribute("aria-valuenow", "80")
        expect(fiveHourProgress.firstElementChild).toHaveStyle({ width: "80%" })
        expect(fiveHourProgress).toHaveAttribute("data-usage-tone", "success")
        expect(weeklyProgress).toHaveAttribute("aria-valuenow", "17")
        expect(weeklyProgress.firstElementChild).toHaveStyle({ width: "17%" })
        expect(weeklyProgress).toHaveAttribute("data-usage-tone", "caution")
        expect(within(tooltip).queryByText(/% used/)).not.toBeInTheDocument()
        expect(within(tooltip).queryByText("Usage")).not.toBeInTheDocument()
        expect(within(tooltip).getByText("Reset cards: 1")).toBeInTheDocument()
        expect(within(tooltip).getByText("Next card expires")).toBeInTheDocument()
        expect(within(tooltip).getByText(new Date(resetCreditExpiresAt).toLocaleString())).toHaveClass("whitespace-nowrap")
        expect(within(tooltip).queryByText("Reset card 1")).not.toBeInTheDocument()
        expect(within(tooltip).queryByRole("button", { name: "Use reset card 1" })).not.toBeInTheDocument()
        expect(within(tooltip).getByText(/^Resets /)).toHaveClass("whitespace-nowrap")
    })

    it("closes the independent tooltip before mounting the click menu", async () => {
        const user = userEvent.setup()
        mockedContext.value = {
            accountUsage: {
                ...usage([{ type: "5hour", label: "5 hour", used: 20, limit: 100 }]),
                resetCreditsAvailableCount: 1,
                resetCredits: [{ id: "credit-a", expiresAt: "2030-03-25T00:00:00.000Z" }],
            },
        }

        render(<UsageBar />)
        const trigger = screen.getByRole("button", { name: "Provider usage" })
        await hoverPastTooltipDelay(user, trigger)
        expect(document.querySelector('[data-usage-surface="preview"]')).toHaveAttribute("data-slot", "tooltip-content")
        expect(document.querySelector('[data-slot="click-menu-content"]')).not.toBeInTheDocument()

        fireEvent.pointerDown(trigger)
        expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeInTheDocument()
        fireEvent.click(trigger)

        const details = screen.getByRole("dialog", { name: "Provider usage details" })
        expect(details).toHaveAttribute("data-usage-surface", "details")
        expect(details).toHaveAttribute("data-slot", "click-menu-content")
        expect(details).toHaveClass("border-editor-group-border", "bg-menu", "text-menu-foreground", "shadow-lg")
        const resetRow = within(details).getByText("Reset card 1").closest("li")
        expect(resetRow).toHaveClass("items-center", "justify-between", "rounded-xs", "bg-toolbar-hover/30")
        expect(resetRow?.querySelector("[data-reset-credit-copy]")).toContainElement(within(details).getByText(/^Expires /))
        expect(document.querySelector('[data-slot="tooltip-content"]')).not.toBeInTheDocument()
        expect(document.querySelectorAll('[data-slot="click-menu-content"]')).toHaveLength(1)
        expect(document.querySelector('[data-slot="popover-content"]')).not.toBeInTheDocument()
    })

    it.each([
        "openai-native",
        "openrouter",
        "deepseek",
        "claude-code",
        "openai-codex",
        "opencode",
    ])("does not create a usage entry from local counts for %s", (providerId) => {
        mockedContext.value = {
            accountUsage: {
                profileId: "profile-local",
                providerId,
                currency: "",
                local: { inputTokens: 1_200, outputTokens: 300, usageReported: true },
            },
        }

        const { container } = render(<UsageBar />)

        expect(container).toBeEmptyDOMElement()
    })

    it("does not show a default zero for an unsupported Provider", () => {
        mockedContext.value = {
            accountUsage: {
                profileId: "unsupported-a",
                providerId: "openai-native",
                currency: "",
                local: { inputTokens: 0, outputTokens: 0, usageReported: true },
            },
        }

        const { container } = render(<UsageBar />)

        expect(container).toBeEmptyDOMElement()
    })

    it("keeps the remote summary when both a quota and local facts exist", () => {
        mockedContext.value = {
            accountUsage: {
                ...usage([{ ...codexFiveHour, used: 20, limit: 100 }]),
                local: { inputTokens: 900, outputTokens: 100, usageReported: true },
            },
        }

        render(<UsageBar />)

        // The account's own limit is what blocks the next request, so it stays the
        // headline; the local numbers are still reachable in the expanded details.
        expect(screen.getByRole("button", { name: "Provider usage" })).toHaveTextContent("5h: 80%")
    })

    it("shows DeepSeek's local total alongside its account balance", async () => {
        mockedContext.value = {
            accountUsage: {
                profileId: "profile-local",
                providerId: "deepseek",
                currency: "",
                remainingBalance: 10,
                local: {
                    inputTokens: 700,
                    outputTokens: 200,
                    usageReported: true,
                    retrievedAt: new Date().toISOString(),
                },
            },
        }

        render(<UsageBar />)
        fireEvent.click(screen.getByRole("button", { name: "Provider usage" }))

        const menu = await screen.findByRole("dialog", { name: "Provider usage details" })
        expect(within(menu).getByText(/Today In: 700/)).toBeInTheDocument()
        expect(within(menu).queryByText("Usage unavailable")).not.toBeInTheDocument()
    })

    it("does not claim a quiet day when the local record reported no usage", () => {
        mockedContext.value = {
            accountUsage: {
                profileId: "profile-quiet",
                providerId: "deepseek",
                currency: "",
                local: { inputTokens: 0, outputTokens: 0, usageReported: false },
            },
        }

        const { container } = render(<UsageBar />)

        // An unmeasured day is not a zero day, and it is not a bar worth showing.
        expect(container).toBeEmptyDOMElement()
    })

    it("applies the explicit refresh response without waiting for a state-stream update", async () => {
        mockedContext.value = {
            accountUsage: usage([{ ...codexFiveHour, used: 20, limit: 100 }]),
        }
        usageServiceMocks.getProviderUsage.mockResolvedValue({
            profileId: "profile-a",
            providerId: "openai-codex",
            currency: "",
            quotas: [{ ...codexFiveHour, used: 40, limit: 100 }],
        })

        render(<UsageBar />)
        const summary = screen.getByRole("button", { name: "Provider usage" })
        fireEvent.click(summary)
        fireEvent.click(screen.getByRole("button", { name: "Refresh Provider usage" }))

        await waitFor(() =>
            expect(usageServiceMocks.getProviderUsage).toHaveBeenCalledWith(expect.objectContaining({ profileId: "profile-a" })),
        )
        await waitFor(() => expect(summary).toHaveTextContent("5h: 60%"))
    })

    it("renders on narrow sidebars (RECENT) without max-[420px]:hidden and suppresses stale mismatched profile usage on switch", () => {
        mockedContext.value = {
            mode: "act",
            apiConfiguration: { actModeProfileId: "profile-a" },
            accountUsage: usage([{ ...codexFiveHour, used: 20, limit: 100 }]),
        }

        const view = render(<UsageBar />)
        const button = screen.getByRole("button", { name: "Provider usage" })
        expect(button).toHaveTextContent("5h: 80%")
        expect(button.className).not.toContain("max-[420px]:hidden")

        // Immediately suppress stale usage if activeProfileId changed before the state stream clears accountUsage
        mockedContext.value = {
            mode: "act",
            apiConfiguration: { actModeProfileId: "profile-b" },
            accountUsage: usage([{ ...codexFiveHour, used: 20, limit: 100 }]),
        }
        view.rerender(<UsageBar />)
        expect(view.container).toBeEmptyDOMElement()
    })
})
