import { fireEvent, render, screen } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import SettingsView from "./SettingsView"

const state = vi.hoisted(() => ({
    usageReportingSetting: "disabled",
    errorReportingSetting: "disabled",
    remoteConfigSettings: { yoloModeToggled: false },
    mcpDisplayMode: "rich",
    worktreesEnabled: { user: false, featureFlag: true },
}))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))
vi.mock("@/context/ClineAuthContext", () => ({ useClineAuth: () => ({ activeOrganization: null }) }))
vi.mock("@/services/grpc-client", () => ({ SpeechServiceClient: { listSpeechProfiles: async () => ({ profiles: [] }) } }))
vi.mock("./sections/ApiConfigurationSection", () => ({ default: () => null }))
vi.mock("./sections/GeneralSettingsSection", () => ({ default: () => null }))
vi.mock("./sections/BrowserSettingsSection", () => ({ default: () => null }))
vi.mock("./sections/TerminalSettingsSection", () => ({ default: () => null }))
vi.mock("./sections/RemoteConfigSection", () => ({ RemoteConfigSection: () => null }))
vi.mock("./sections/DebugSection", () => ({ default: () => null }))
vi.mock("./sections/AboutSection", () => ({ default: () => null }))
vi.mock("./providers/useApiProfiles", () => ({ collapseApiProfile: vi.fn() }))

function settings() {
    return (
        <UiLanguageProvider language="en">
            <SettingsView onDone={vi.fn()} targetSection="experimental" />
        </UiLanguageProvider>
    )
}

it.each([
    ["disabled", "disabled"],
    ["disabled", "enabled"],
    ["enabled", "disabled"],
])("gates navigation and direct opening on both consents (%s/%s)", async (usage, errors) => {
    state.usageReportingSetting = usage
    state.errorReportingSetting = errors
    const view = render(settings())
    expect(screen.queryByTestId("tab-experimental")).toBeNull()
    expect(screen.queryByRole("switch", { name: "Worktrees" })).toBeNull()
    expect(screen.getByRole("switch", { name: "Yolo Mode" })).toBeDisabled()
    expect(screen.getByTestId("speech-input-settings")).toBeVisible()
    state.usageReportingSetting = "enabled"
    state.errorReportingSetting = "enabled"
    view.rerender(settings())
    fireEvent.click(screen.getByTestId("tab-experimental"))
    expect(screen.getByRole("switch", { name: "Worktrees" })).toBeVisible()
    expect(screen.queryByTestId("speech-input-settings")).toBeNull()
    state.usageReportingSetting = usage
    state.errorReportingSetting = errors
    view.rerender(settings())
    expect(screen.queryByTestId("tab-experimental")).toBeNull()
    expect(screen.queryByRole("switch", { name: "Worktrees" })).toBeNull()
    expect(await screen.findByTestId("speech-input-settings")).toBeVisible()
})
