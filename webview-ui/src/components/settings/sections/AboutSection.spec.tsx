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
        expect(
            screen.getByText(
                "开启用量与错误报告有助于统计 Provider 与模型性能、修复 Dline 的错误并提升性能。只有同时开启以下两项，才会接收实验性功能推送。",
            ),
        ).toBeVisible()

        view.rerender(tree("en"))
        expect(screen.getByRole("heading", { name: "Error and usage reporting" })).toBe(heading)
        expect(
            screen.getByText(
                "Enabling usage and error reporting helps measure provider and model performance, fix bugs in Dline, and improve overall performance. Both options must be enabled to receive experimental features.",
            ),
        ).toBeVisible()
        expect(mockUpdateSetting).not.toHaveBeenCalled()
    })
})
