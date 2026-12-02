// @vitest-environment jsdom
import { AntigravityAuthStatus } from "@shared/proto/dline/account"
import { AntigravityExecutionMode, AntigravityProviderConfig } from "@shared/proto/dline/provider/antigravity"
import { flatMeteredPricing } from "@shared/providers/pricing-shape"
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AntigravityProvider } from "./AntigravityProvider"
import type { ApiProfile } from "./ProviderProfile"

const rpcMocks = vi.hoisted(() => ({
    getAntigravityAuthStatus: vi.fn(),
    startAntigravitySignIn: vi.fn(),
    signOutAntigravity: vi.fn(),
    refreshProviderModels: vi.fn(),
    getProviderUsage: vi.fn(),
    consumeAccountUsageResetCredit: vi.fn(),
}))

vi.mock("@/services/grpc-client", () => ({
    AccountServiceClient: {
        getAntigravityAuthStatus: rpcMocks.getAntigravityAuthStatus,
        startAntigravitySignIn: rpcMocks.startAntigravitySignIn,
        signOutAntigravity: rpcMocks.signOutAntigravity,
        getProviderUsage: rpcMocks.getProviderUsage,
        consumeAccountUsageResetCredit: rpcMocks.consumeAccountUsageResetCredit,
    },
    ModelsServiceClient: {
        refreshProviderModels: rpcMocks.refreshProviderModels,
        getAvailableModels: vi.fn(async () => ({ providers: [] })),
    },
}))

const mockExtensionState = vi.hoisted(() => ({
    value: { accountUsage: undefined as unknown },
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => mockExtensionState.value,
}))

vi.mock("./useProviderModelOptions", () => ({
    useProviderModelOptions: () => ({
        models: {},
        defaultModelId: "gemini-2.5-pro",
        options: {
            "gemini-2.5-pro": { id: "gemini-2.5-pro", name: "Gemini 2.5 Pro" },
            "gemini-2.5-flash": { id: "gemini-2.5-flash", name: "Gemini 2.5 Flash" },
        },
        optionOrigins: {},
        refreshRemoteModels: rpcMocks.refreshProviderModels,
    }),
}))

function createTestProfile(mode = AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER): ApiProfile {
    return {
        id: "ag-ui-1",
        name: "Antigravity Test",
        provider: "antigravity",
        apiKey: "",
        modelId: "gemini-2.5-pro",
        usedFor: ["act", "plan", "subagents"],
        enabled: true,
        legacyNames: [],
        antigravity: AntigravityProviderConfig.create({
            executionMode: mode,
        }),
    } as unknown as ApiProfile
}

describe("AntigravityProvider", () => {
    afterEach(() => {
        cleanup()
        vi.clearAllMocks()
        mockExtensionState.value = { accountUsage: undefined }
    })

    it("loads auth status, supports Sign In / Sign Out, and locks usedFor to subagents when switching to Mode B", async () => {
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT,
            supportsAgentAuth: false,
            supportsTerminalAuth: true,
            message: "Antigravity CLI is installed but not signed in.",
        })
        rpcMocks.startAntigravitySignIn.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            openedTerminal: false,
            message: "Signed in to Antigravity.",
        })
        rpcMocks.signOutAntigravity.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_OUT,
            supportsAgentAuth: false,
            supportsTerminalAuth: true,
        })

        const onUpdate = vi.fn()
        render(<AntigravityProvider onUpdate={onUpdate} profile={createTestProfile()} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByText(/Antigravity: Not signed in/i)).toBeTruthy()
        })

        // Switch from Mode A to Mode B -> must lock usedFor to ["subagents"] immediately
        const modeSelect = screen.getByRole("combobox", { name: /Execution Mode/i })
        fireEvent.change(modeSelect, {
            target: { value: String(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT) },
        })
        expect(onUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                usedFor: ["subagents"],
                antigravity: expect.objectContaining({
                    executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT,
                }),
            }),
        )

        // Sign-in RPC completes
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            cliVersion: "1.6.0",
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })
        fireEvent.click(screen.getByRole("button", { name: /^Sign in$/i }))
        await waitFor(() => {
            expect(rpcMocks.startAntigravitySignIn).toHaveBeenCalled()
            expect(screen.getByRole("button", { name: /Sign out/i })).toBeTruthy()
        })
    })

    it("restores default usedFor checkboxes when switching back from Mode B to Mode A", async () => {
        const detectedPath = "C:\\Users\\demo\\.gemini\\bin\\agy.cmd"
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            binaryPath: detectedPath,
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })

        const onUpdate = vi.fn()
        const modeBProfile = {
            ...createTestProfile(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT),
            usedFor: ["subagents"],
        } as unknown as ApiProfile

        render(<AntigravityProvider onUpdate={onUpdate} profile={modeBProfile} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("button", { name: /Sign out/i })).toBeTruthy()
            const binaryPathInput = screen.getByLabelText(/Custom agy binary path/i) as HTMLInputElement
            expect(binaryPathInput.placeholder).toBe(detectedPath)
            expect(screen.queryByText(detectedPath)).not.toBeInTheDocument()
        })

        const modeSelect = screen.getByRole("combobox", { name: /Execution Mode/i })
        fireEvent.change(modeSelect, {
            target: { value: String(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER) },
        })

        expect(onUpdate).toHaveBeenCalledWith(
            expect.objectContaining({
                usedFor: ["act", "plan", "subagents"],
                antigravity: expect.objectContaining({
                    executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER,
                }),
            }),
        )
    })

    it("gates custom model input behind Use custom model ID checkbox and shows ModelInfoView", async () => {
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })

        const onUpdate = vi.fn()
        const view = render(<AntigravityProvider onUpdate={onUpdate} profile={createTestProfile()} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("button", { name: /Sign out/i })).toBeTruthy()
        })

        const customCheckbox = screen.getByRole("checkbox", { name: "Use custom model ID" })
        expect(customCheckbox).not.toBeChecked()
        expect(screen.getByRole("combobox", { name: "Model" })).toBeInTheDocument()
        expect(screen.queryByLabelText("Model ID")).not.toBeInTheDocument()

        // Default resolved ModelInfoView metrics (1M context window)
        expect(screen.getByText("1M")).toBeInTheDocument()

        // Checking Use custom model ID saves customModelEnabled: true
        fireEvent.click(customCheckbox)
        expect(onUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                antigravity: expect.objectContaining({
                    customModelEnabled: true,
                }),
            }),
        )

        // When profile echoes customModelEnabled: true, the model select is replaced by the custom model ID input
        const customProfile = {
            ...createTestProfile(),
            modelId: "custom-gemini-4",
            antigravity: AntigravityProviderConfig.create({
                executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER,
                customModelEnabled: true,
                capabilities: { contextWindow: 256_000 },
                pricing: flatMeteredPricing(1.5, 6),
            }),
        } as unknown as ApiProfile
        view.rerender(<AntigravityProvider onUpdate={onUpdate} profile={customProfile} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("checkbox", { name: "Use custom model ID" })).toBeChecked()
        })
        expect(screen.queryByRole("combobox", { name: "Model" })).not.toBeInTheDocument()
        const customModelInput = screen.getByLabelText("Model ID") as HTMLInputElement
        expect(customModelInput).toBeInTheDocument()
        expect(customModelInput.value).toBe("custom-gemini-4")
        // ModelInfoView reflects effective overridden contextWindow (256K) and pricing
        expect(screen.getByText("256K")).toBeInTheDocument()
    })

    it("renders Enable Thinking and Reasoning Effort controls and updates antigravity.reasoning", async () => {
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })

        const onUpdate = vi.fn()
        render(<AntigravityProvider onUpdate={onUpdate} profile={createTestProfile()} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("button", { name: /Sign out/i })).toBeTruthy()
        })

        const thinkingToggle = screen.getByRole("checkbox", { name: "Enable Thinking" })
        expect(thinkingToggle).toBeChecked()

        const effortCombo = screen.getByRole("combobox", { name: "Reasoning Effort" })
        fireEvent.click(effortCombo)
        fireEvent.click(screen.getByRole("option", { name: "High", exact: true }))
        expect(onUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                antigravity: expect.objectContaining({
                    reasoning: expect.objectContaining({
                        enableThinking: true,
                        effort: "high",
                    }),
                }),
            }),
        )

        fireEvent.click(thinkingToggle)
        expect(onUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                antigravity: expect.objectContaining({
                    reasoning: expect.objectContaining({
                        enableThinking: false,
                    }),
                }),
            }),
        )
    })

    it("renders context window & max tokens only in Mode A while keeping model pricing in both Mode A and Mode B", async () => {
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })

        const onUpdate = vi.fn()
        const view = render(<AntigravityProvider onUpdate={onUpdate} profile={createTestProfile()} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("button", { name: /Sign out/i })).toBeTruthy()
        })

        // Expand Model Configuration in Mode A -> Context Window Size, Max Output Tokens, and Pricing appear
        fireEvent.click(screen.getByRole("button", { name: /Model Configuration/i }))
        expect(screen.getByLabelText("Context Window Size")).toBeInTheDocument()
        expect(screen.getByText(/Input Price/i)).toBeInTheDocument()

        // Switch to Mode B -> Context Window Size / Max Output Tokens disappear, Pricing remains
        const modeBProfile = createTestProfile(AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT)
        view.rerender(<AntigravityProvider onUpdate={onUpdate} profile={modeBProfile} showModelOptions={true} />)

        expect(screen.queryByLabelText("Context Window Size")).not.toBeInTheDocument()
        expect(screen.getByText(/Input Price/i)).toBeInTheDocument()
    })

    it("checks Disable CLI telemetry by default and persists explicit uncheck", async () => {
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })

        const onUpdate = vi.fn()
        const view = render(<AntigravityProvider onUpdate={onUpdate} profile={createTestProfile()} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("button", { name: /Sign out/i })).toBeTruthy()
        })

        const telemetryCheckbox = screen.getByRole("checkbox", { name: /Disable CLI telemetry/i })
        expect(telemetryCheckbox).toBeChecked()

        fireEvent.click(telemetryCheckbox)
        expect(onUpdate).toHaveBeenLastCalledWith(
            expect.objectContaining({
                antigravity: expect.objectContaining({
                    disableTelemetry: false,
                }),
            }),
        )

        const telemetryEnabledProfile = {
            ...createTestProfile(),
            antigravity: AntigravityProviderConfig.create({
                executionMode: AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_PROVIDER,
                disableTelemetry: false,
            }),
        } as unknown as ApiProfile
        view.rerender(<AntigravityProvider onUpdate={onUpdate} profile={telemetryEnabledProfile} showModelOptions={true} />)

        expect(screen.getByRole("checkbox", { name: /Disable CLI telemetry/i })).not.toBeChecked()
    })

    it("renders ProviderUsage section inside AntigravityProvider when signed in", async () => {
        mockExtensionState.value = {
            accountUsage: {
                profileId: "ag-ui-1",
                providerId: "antigravity",
                currency: "",
                isAvailable: true,
                quotas: [
                    { type: "5hour", label: "Gemini 5h", shortLabel: "5h", used: 21, limit: 100 },
                    { type: "weekly", label: "Gemini Weekly", shortLabel: "week", used: 75, limit: 100 },
                ],
            },
        }
        rpcMocks.getAntigravityAuthStatus.mockResolvedValue({
            status: AntigravityAuthStatus.ANTIGRAVITY_AUTH_STATUS_SIGNED_IN,
            supportsAgentAuth: true,
            supportsTerminalAuth: true,
        })

        render(<AntigravityProvider onUpdate={vi.fn()} profile={createTestProfile()} showModelOptions={true} />)

        await waitFor(() => {
            expect(screen.getByRole("group", { name: /Usage/i })).toBeInTheDocument()
            expect(screen.getByText(/Gemini Weekly 25%/i)).toBeInTheDocument()
        })

        fireEvent.click(screen.getByRole("button", { name: /Usage Gemini Weekly 25%/i }))
        expect(screen.getByText(/Gemini 5h/i)).toBeInTheDocument()
    })
})
