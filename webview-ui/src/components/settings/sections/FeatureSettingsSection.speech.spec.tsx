import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import FeatureSettingsSection from "./FeatureSettingsSection"

const mocks = vi.hoisted(() => ({
    updateSetting: vi.fn(),
    listSpeechProfiles: vi.fn(),
    scrollToSettings: vi.fn(),
    state: {} as Record<string, unknown>,
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => mocks.state,
}))

vi.mock("../utils/settingsHandlers", () => ({
    updateSetting: (...args: unknown[]) => mocks.updateSetting(...args),
}))

vi.mock("@/services/grpc-client", () => ({
    SpeechServiceClient: {
        listSpeechProfiles: (...args: unknown[]) => mocks.listSpeechProfiles(...args),
    },
    UiServiceClient: {
        scrollToSettings: (...args: unknown[]) => mocks.scrollToSettings(...args),
    },
}))

const baseState = {
    enableCheckpointsSetting: true,
    hooksEnabled: false,
    showFeatureTips: false,
    showActiveTasksInEnvDetails: false,
    mcpDisplayMode: "rich",
    strictPlanModeEnabled: false,
    yoloModeToggled: false,
    useAutoCondense: false,
    subagentsEnabled: false,
    imageGenerationEnabled: false,
    clineWebToolsEnabled: false,
    localWebSearchEngine: "duckduckgo",
    searxngSearchUrl: undefined,
    worktreesEnabled: { user: false, featureFlag: false },
    focusChainSettings: { enabled: false, remindClineInterval: 6 },
    remoteConfigSettings: {},
    backgroundEditEnabled: false,
    doubleCheckCompletionEnabled: false,
    speechInputEnabled: true,
    speechProfileId: undefined as string | undefined,
    profileCatalogRevision: 1,
}

function renderSection() {
    return render(
        <UiLanguageProvider language="en">
            <FeatureSettingsSection renderSectionHeader={() => null} />
        </UiLanguageProvider>,
    )
}

function openProviderSelect() {
    const trigger = screen.getByRole("combobox", { name: "Voice provider" })
    // Without PointerEvent, jsdom drops the mouse fields Radix checks before opening.
    const down = new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 })
    fireEvent(trigger, Object.assign(down, { pointerType: "mouse", pointerId: 1 }))
    expect(trigger).toHaveAttribute("aria-expanded", "true")
}

beforeAll(() => {
    Element.prototype.hasPointerCapture = () => false
    Element.prototype.releasePointerCapture = () => undefined
    Element.prototype.setPointerCapture = () => undefined
    Element.prototype.scrollIntoView = () => undefined
})

describe("FeatureSettingsSection voice input", () => {
    beforeEach(() => {
        mocks.updateSetting.mockReset()
        mocks.listSpeechProfiles.mockReset()
        mocks.scrollToSettings.mockReset()
        mocks.state = { ...baseState }
    })

    it("renders the voice input section in Agent features with profiles from the speech RPC", async () => {
        mocks.state.speechProfileId = "deepseek-backup"
        mocks.listSpeechProfiles.mockResolvedValue({
            profiles: [
                { id: "deepseek-main", name: "DeepSeek", provider: "deepseek", providerDisplayName: "DeepSeek" },
                { id: "deepseek-backup", name: "DeepSeek Backup", provider: "deepseek", providerDisplayName: "DeepSeek" },
            ],
            selectedProfileId: "deepseek-backup",
            enabled: true,
        })

        const { container } = renderSection()

        await waitFor(() => expect(mocks.listSpeechProfiles).toHaveBeenCalled())
        const trigger = await screen.findByRole("combobox", { name: "Voice provider" })
        await waitFor(() => expect(trigger.textContent).toContain("DeepSeek Backup"))

        const agentSection = container.querySelector("#agent-features")
        expect(agentSection?.querySelector('[data-testid="speech-input-settings"]')).toBeTruthy()
        expect(
            container.querySelector("#experimental-features")?.querySelector('[data-testid="speech-input-settings"]'),
        ).toBeNull()
        expect(screen.getByText("Voice provider")).toBeTruthy()
        expect(
            screen.getByText(
                "Only API Profiles marked with the speech use and backed by a speech provider are listed. API keys and base URLs stay on the Profile.",
            ),
        ).toBeTruthy()

        openProviderSelect()
        const option = await screen.findByRole("option", { name: "DeepSeek" })
        fireEvent.click(option)
        expect(mocks.updateSetting).toHaveBeenCalledWith("speechProfileId", "deepseek-main")

        const voiceSwitch = screen.getByRole("switch", { name: "Voice input" })
        fireEvent.click(voiceSwitch)
        expect(mocks.updateSetting).toHaveBeenCalledWith("speechInputEnabled", false)
    })

    it("maps the automatic selection to an empty speechProfileId", async () => {
        mocks.state.speechProfileId = "deepseek-main"
        mocks.listSpeechProfiles.mockResolvedValue({
            profiles: [{ id: "deepseek-main", name: "DeepSeek", provider: "deepseek", providerDisplayName: "DeepSeek" }],
            selectedProfileId: "deepseek-main",
            enabled: true,
        })
        renderSection()
        const trigger = await screen.findByRole("combobox", { name: "Voice provider" })
        await waitFor(() => expect(trigger).toHaveTextContent("DeepSeek"))

        openProviderSelect()
        const autoOption = await screen.findByRole("option", { name: "Automatic (first available)" })
        fireEvent.click(autoOption)
        expect(mocks.updateSetting).toHaveBeenCalledWith("speechProfileId", "")
    })

    it("shows the missing profile hint and opens API configuration when no speech profile is available", async () => {
        mocks.listSpeechProfiles.mockResolvedValue({ profiles: [], selectedProfileId: undefined, enabled: true })
        mocks.scrollToSettings.mockResolvedValue({ key: "scrollToSettings", value: "api-config" })
        renderSection()

        expect(
            await screen.findByText(
                "No API Profile supports voice input. Enable speech on a compatible Profile such as DeepSeek, or configure a speech-capable API first.",
            ),
        ).toBeTruthy()
        const configure = screen.getByRole("button", { name: "Open API Configuration" })
        fireEvent.click(configure)

        await waitFor(() => expect(mocks.scrollToSettings).toHaveBeenCalled())
        expect(mocks.scrollToSettings.mock.calls[0][0]).toMatchObject({ value: "api-config" })
    })

    it("keeps the voice input switch clickable when disabled and no speech profile exists yet", async () => {
        mocks.state.speechInputEnabled = false
        mocks.listSpeechProfiles.mockResolvedValue({ profiles: [], selectedProfileId: undefined, enabled: true })
        renderSection()

        await waitFor(() => expect(mocks.listSpeechProfiles).toHaveBeenCalled())
        const voiceSwitch = screen.getByRole("switch", { name: "Voice input" })
        expect(voiceSwitch).toBeEnabled()
        fireEvent.click(voiceSwitch)
        expect(mocks.updateSetting).toHaveBeenCalledWith("speechInputEnabled", true)
    })
})
