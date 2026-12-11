import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { StateServiceClient } from "@/services/grpc-client"
import GeneralSettingsSection from "./GeneralSettingsSection"

const state = vi.hoisted(() => ({ autoRetryUsageLimit: undefined as boolean | undefined }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))

function view(language: "en" | "zh-CN") {
    return (
        <UiLanguageProvider language={language}>
            <GeneralSettingsSection renderSectionHeader={() => null} />
        </UiLanguageProvider>
    )
}

describe("General settings quota resume", () => {
    it("keeps the switch controlled while saving an explicit false and displays the saved value in Chinese", async () => {
        const { promise, resolve } = Promise.withResolvers<Awaited<ReturnType<typeof StateServiceClient.updateSettings>>>()
        const update = vi.spyOn(StateServiceClient, "updateSettings").mockReturnValue(promise)
        const { rerender } = render(view("en"))
        try {
            const control = screen.getByRole("switch", { name: "Automatically resume after a quota limit" })
            expect(control).toBeChecked()
            fireEvent.click(control)
            expect(control).toBeDisabled()
            expect(control).toBeChecked()
            await waitFor(() => expect(update).toHaveBeenCalledWith(expect.objectContaining({ autoRetryUsageLimit: false })))

            state.autoRetryUsageLimit = false
            await act(async () => resolve({}))
            rerender(view("zh-CN"))
            const saved = screen.getByRole("switch", { name: "配额用尽后自动续接" })
            expect(saved).not.toBeChecked()
            expect(saved).toBeEnabled()
        } finally {
            state.autoRetryUsageLimit = undefined
            update.mockRestore()
        }
    })
})
