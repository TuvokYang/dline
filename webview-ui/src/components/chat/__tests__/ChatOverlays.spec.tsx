import { withChecklistTiming } from "@shared/focus-chain-utils"
import { render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { TOOLTIP_OPEN_DELAY_MS } from "@/components/ui/tooltip"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { InputQueuePanel } from "../input/InputQueuePanel"
import { FocusChain } from "../task-header/FocusChain"
import { TaskRateMetrics } from "../task-header/rate-metrics/TaskRateMetrics"

const state = vi.hoisted(() => ({ focusChainHistory: "" }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))

vi.mock("@/components/chat/UserInputMarkdownBody", () => ({
    UserInputMarkdownBody: ({ markdown }: { markdown: string }) => <span>{markdown}</span>,
}))
vi.mock("@/config/platform.config", () => ({ PLATFORM_CONFIG: { type: 0 }, PlatformType: { VSCODE: 0 } }))

it.each(["en", "zh-CN"] as const)("scales only token counts in the %s rate tooltip", async (language) => {
    const user = userEvent.setup()
    render(
        <UiLanguageProvider language={language}>
            <TaskRateMetrics
                cacheHitRate={98.2}
                cacheReads={2_730_742_895}
                cacheWrites={0}
                isCostAvailable={false}
                requestsPerMinute={2}
                tokensOut={6_373_255}
                tokensPerMinute={1_000}
                totalCost={0}
                totalInputTokens={2_781_616_503}
            />
        </UiLanguageProvider>,
    )
    const button = screen.getByRole("button", { name: /2\.782B.*6\.373M.*RPM: 2.*TPM: 1\.000k.*2\.731B.*98\.2%/ })
    await user.tab()
    expect(button).toHaveFocus()
    const tooltip = await screen.findByRole("tooltip")
    expect(
        tooltip.textContent
            ?.split("\n")
            .slice(1)
            .map((line) => line.split(/[:：]/).at(-1)?.trim()),
    ).toEqual(["2.782B", "6.373M", "2", "1.000k", "2.731B", "0", "98.2%"])
})

it("opens the queue without a tooltip and keeps deliberate focus and hover hints", async () => {
    const user = userEvent.setup()
    const pause = vi.fn()
    render(
        <InputQueuePanel
            entries={[{ id: "one", mode: "queued", text: "Review", images: [], files: [] }]}
            onCancelEdit={vi.fn()}
            onEdit={vi.fn()}
            onRemove={vi.fn()}
            onReorder={vi.fn()}
            onSetPaused={pause}
            onToggleMode={vi.fn()}
        />,
    )
    const trigger = screen.getByTestId("input-queue-toggle")
    await user.click(trigger)
    expect(screen.getByRole("listbox")).toHaveFocus()
    expect(screen.queryByRole("tooltip")).toBeNull()
    const action = screen.getByTestId("input-queue-pause-one")
    await user.tab()
    expect(action).toHaveFocus()
    expect(await screen.findByRole("tooltip")).toHaveTextContent(action.getAttribute("aria-label")!)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    await user.click(trigger)
    await waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard("{Enter}")
    expect(screen.getByRole("listbox")).toHaveFocus()
    expect(screen.queryByRole("tooltip")).toBeNull()
    const reopened = screen.getByTestId("input-queue-pause-one")
    await user.hover(reopened)
    const tooltip = await screen.findByRole("tooltip", {}, { timeout: TOOLTIP_OPEN_DELAY_MS + 1000 })
    expect(tooltip).toHaveTextContent(reopened.getAttribute("aria-label")!)
    expect(pause).not.toHaveBeenCalled()
    await user.click(reopened)
    expect(pause).toHaveBeenCalledWith("one", true)
})

it(`shows archived checklist times in ${Intl.DateTimeFormat().resolvedOptions().timeZone}`, async () => {
    const user = userEvent.setup()
    const startedAt = Date.parse("2026-12-18T07:59:00Z")
    const endedAt = Date.parse("2026-12-18T08:02:00Z")
    const invalid = "2026-02-30 12:00:00 UTC+8"
    state.focusChainHistory = [
        "## Completed — 2026-12-17 15:37:39 UTC+8",
        "## Completed — 2026-06-30 23:45:00 UTC-3.5",
        "## Completed — 2026-01-01 00:15:00 UTC+5.75",
        withChecklistTiming("## Completed — 2026-12-18 00:00:00 UTC+0", { startedAt, endedAt }),
        `## Completed — ${invalid}`,
        "## Completed — unknown",
    ].join("\n- [x] Archived step\n")
    render(<FocusChain lastProgressMessageText="- [ ] In progress" />)
    await user.click(screen.getByRole("button"))
    const history = within(screen.getByTestId("focus-chain-history"))
    const times = history.getAllByTestId("checklist-times")
    const clock = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium", hourCycle: "h23" })
    expect(times).toHaveLength(6)
    expect(times[0]).toHaveTextContent(clock.format(Date.parse("2026-12-17T07:37:39Z")))
    expect(times[1]).toHaveTextContent(clock.format(Date.parse("2026-07-01T03:15:00Z")))
    expect(times[2]).toHaveTextContent(clock.format(Date.parse("2025-12-31T18:30:00Z")))
    expect(times[3]).toHaveTextContent(clock.format(startedAt))
    expect(times[3]).toHaveTextContent(clock.format(endedAt))
    for (const time of times.slice(0, 4)) expect(time).not.toHaveTextContent("UTC")
    expect(times[4]).toHaveTextContent(invalid)
    expect(times[5]).toHaveTextContent("unknown")
})
