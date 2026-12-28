import type { UiLanguage } from "@shared/UiLanguage"
import { render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import AboutSection from "./AboutSection"

const mockUpdateSetting = vi.fn()

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: vi.fn(() => ({
        usageReportingSetting: "enabled",
        errorReportingSetting: "enabled",
        remoteConfigSettings: {},
    })),
}))

vi.mock("../utils/settingsHandlers", () => ({
    updateSetting: (...args: unknown[]) => mockUpdateSetting(...args),
}))

vi.mock("../SupportTelemetryStatus", () => ({
    SupportTelemetryStatus: () => null,
}))

describe("AboutSection", () => {
    it("renders bilingual usage and error reporting guidance and updates reactively on language switch", () => {
        const tree = (language: UiLanguage) => (
            <UiLanguageProvider language={language}>
                <AboutSection renderSectionHeader={() => null} version="0.14.5" />
            </UiLanguageProvider>
        )

        const view = render(tree("zh-CN"))
        const heading = screen.getByRole("heading", { name: "错误与用量报告" })
        expect(heading).toBeVisible()
        const usage = screen.getByTestId("usage-reporting-setting-checkbox")
        const errors = screen.getByTestId("error-reporting-setting-checkbox")
        const zhGuidance = screen.getByText(/同时开启用量报告和错误报告/)
        expect(zhGuidance).toBeVisible()
        const zhLink = screen.getByText("实验功能")
        expect(zhGuidance).toContainElement(zhLink)
        expect(zhLink).toHaveProperty("href", "https://docs.dline.cc/features/experimental/")
        expect(usage).toHaveAccessibleDescription(/请求、Token、缓存和模型.*公开统计和排名/)
        expect(usage).not.toHaveAccessibleDescription(/费用/)
        expect(errors).toHaveAccessibleDescription(/运行错误和告警.*稳定性/)

        view.rerender(tree("en"))
        expect(screen.getByRole("heading", { name: "Error and usage reporting" })).toBe(heading)
        const enGuidance = screen.getByText(/appears in Settings only when both usage and error reporting/)
        expect(enGuidance).toBeVisible()
        const enLink = screen.getByText("Experimental Features")
        expect(enGuidance).toContainElement(enLink)
        expect(enLink).toHaveProperty("href", "https://docs.dline.cc/features/experimental/")
        expect(usage).toHaveAccessibleDescription(/request, token, cache, and model.*public reports and rankings/)
        expect(usage).not.toHaveAccessibleDescription(/cost/i)
        expect(errors).toHaveAccessibleDescription(/runtime errors and warnings.*stability/)
        expect(mockUpdateSetting).not.toHaveBeenCalled()
    })
})
