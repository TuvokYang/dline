import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"

const mocks = vi.hoisted(() => ({
    updateSettings: vi.fn(),
    state: {} as Record<string, unknown>,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => mocks.state,
}))

vi.mock("@/services/grpc-client", () => ({
    StateServiceClient: {
        updateSettings: (...args: unknown[]) => mocks.updateSettings(...args),
    },
}))

import ContextManagerSettingsSection from "./ContextManagerSettingsSection"

const baseState = {
    useAutoCondense: true,
    autoCondenseTriggerPercent: 97,
    autoCondenseMinReserveTokens: 5_000,
    autoCondenseMaxReserveTokens: 30_000,
    autoCondenseMaxContextTokens: 0,
    focusChainSettings: { enabled: false, remindClineInterval: 6 },
    environmentResetInterval: 10,
}

function view(language: "en" | "zh-CN") {
    return (
        <UiLanguageProvider language={language}>
            <ContextManagerSettingsSection renderSectionHeader={() => null} />
        </UiLanguageProvider>
    )
}

beforeEach(() => {
    mocks.updateSettings.mockReset()
    mocks.updateSettings.mockResolvedValue({})
    mocks.state = { ...baseState }
})

describe("ContextManagerSettingsSection", () => {
    it("renders the migrated context controls in English and Chinese", () => {
        const rendered = render(view("en"))
        expect(screen.getByRole("switch", { name: "Auto Compact" })).toBeChecked()
        expect(screen.getByRole("switch", { name: "Focus Chain" })).not.toBeChecked()
        expect(screen.getByRole("spinbutton", { name: "Environment reset interval" })).toHaveValue(10)

        rendered.rerender(view("zh-CN"))
        expect(screen.getByRole("switch", { name: "自动压缩" })).toBeChecked()
        expect(screen.getByRole("switch", { name: "专注链" })).not.toBeChecked()
        expect(screen.getByRole("spinbutton", { name: "环境重置间隔" })).toHaveValue(10)
        expect(screen.queryAllByRole("alert")).toHaveLength(0)
    })

    it("keeps the compression details beside their toggle and hides them while it is off", () => {
        const rendered = render(view("en"))
        expect(screen.getByText("Compression point (%)")).toBeVisible()

        mocks.state = { ...baseState, useAutoCondense: false }
        rendered.rerender(view("en"))
        expect(screen.queryByText("Compression point (%)")).toBeNull()
    })

    it("writes the context toggles and the focus chain cadence through the settings channel", async () => {
        render(view("en"))
        fireEvent.click(screen.getByRole("switch", { name: "Auto Compact" }))
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ useAutoCondense: false })),
        )

        fireEvent.click(screen.getByRole("switch", { name: "Focus Chain" }))
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenCalledWith(
                expect.objectContaining({ focusChainSettings: { enabled: true, remindClineInterval: 6 } }),
            ),
        )
    })

    it("adjusts the reminder interval without dropping the focus chain toggle", async () => {
        mocks.state = { ...baseState, focusChainSettings: { enabled: true, remindClineInterval: 6 } }
        render(view("en"))
        const interval = screen.getByRole("slider", { name: "Reminder Interval (1-10)" })
        expect(interval).toHaveAttribute("aria-valuenow", "6")

        fireEvent.keyDown(interval, { key: "ArrowRight" })

        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenCalledWith(
                expect.objectContaining({ focusChainSettings: { enabled: true, remindClineInterval: 7 } }),
            ),
        )
    })

    it("shows the declared cadence when an older state payload carries no value", () => {
        mocks.state = { ...baseState, environmentResetInterval: undefined }
        render(view("en"))
        expect(screen.getByRole("spinbutton", { name: "Environment reset interval" })).toHaveValue(0)
    })

    it("commits a changed cadence on blur and skips an unchanged one", async () => {
        const rendered = render(view("en"))
        const field = screen.getByRole("spinbutton", { name: "Environment reset interval" })

        fireEvent.change(field, { target: { value: "12" } })
        expect(mocks.updateSettings).not.toHaveBeenCalled()
        fireEvent.blur(field)
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ environmentResetInterval: 12 })),
        )

        // The host adopted the value; blurring the same cadence again writes nothing.
        mocks.state = { ...baseState, environmentResetInterval: 12 }
        rendered.rerender(view("en"))
        mocks.updateSettings.mockClear()
        fireEvent.blur(screen.getByRole("spinbutton", { name: "Environment reset interval" }))
        expect(mocks.updateSettings).not.toHaveBeenCalled()
    })

    it("keeps a newer edit through an older acknowledgement and a delayed state refresh", async () => {
        let finish!: () => void
        mocks.updateSettings.mockReturnValueOnce(
            new Promise<void>((resolve) => {
                finish = resolve
            }),
        )
        const rendered = render(view("en"))
        const field = screen.getByRole("spinbutton", { name: "Environment reset interval" })
        fireEvent.change(field, { target: { value: "12" } })
        fireEvent.keyDown(field, { key: "Enter" })
        await waitFor(() => expect(mocks.updateSettings).toHaveBeenCalledTimes(1))
        fireEvent.change(field, { target: { value: "256" } })
        finish()
        mocks.state = { ...baseState, environmentResetInterval: 12 }
        rendered.rerender(view("en"))
        expect(field).toHaveValue(256)
        fireEvent.blur(field)
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenLastCalledWith(expect.objectContaining({ environmentResetInterval: 256 })),
        )
        mocks.state = { ...baseState, environmentResetInterval: 256 }
        rendered.rerender(view("en"))
        expect(field).toHaveValue(256)
    })

    it("writes an explicit zero as the off switch rather than leaving the cadence unset", async () => {
        render(view("en"))
        const field = screen.getByRole("spinbutton", { name: "Environment reset interval" })
        fireEvent.change(field, { target: { value: "0" } })
        fireEvent.blur(field)

        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ environmentResetInterval: 0 })),
        )
    })

    it("rejects an out-of-range cadence in both languages without writing it", () => {
        const rendered = render(view("en"))
        const field = screen.getByRole("spinbutton", { name: "Environment reset interval" })
        fireEvent.change(field, { target: { value: "257" } })
        expect(field).toHaveAttribute("aria-invalid", "true")
        expect(screen.getByRole("alert")).toHaveTextContent("Enter a whole number from 0 to 256.")

        rendered.rerender(view("zh-CN"))
        expect(screen.getByRole("alert")).toHaveTextContent("请输入 0 至 256 之间的整数。")

        fireEvent.blur(screen.getByRole("spinbutton", { name: "环境重置间隔" }))
        expect(screen.getByRole("spinbutton", { name: "环境重置间隔" })).toHaveValue(10)
        expect(mocks.updateSettings).not.toHaveBeenCalled()
    })

    it("reports a rejected save and returns the field to the value the host stored", async () => {
        mocks.updateSettings.mockRejectedValue(new Error("settings RPC failed"))
        render(view("en"))
        const field = screen.getByRole("spinbutton", { name: "Environment reset interval" })

        fireEvent.change(field, { target: { value: "20" } })
        fireEvent.blur(field)

        await waitFor(() =>
            expect(screen.getByRole("alert")).toHaveTextContent("Could not save the environment reset interval. Try again."),
        )
        expect(field).toHaveValue(10)
    })

    it("reports a rejected toggle without claiming the toggle took effect", async () => {
        mocks.updateSettings.mockRejectedValue(new Error("settings RPC failed"))
        render(view("en"))
        const toggle = screen.getByRole("switch", { name: "Auto Compact" })

        fireEvent.click(toggle)

        await waitFor(() =>
            expect(screen.getByRole("alert")).toHaveTextContent("Could not save this Context Manager setting. Try again."),
        )
        expect(toggle).toBeChecked()
    })
})
