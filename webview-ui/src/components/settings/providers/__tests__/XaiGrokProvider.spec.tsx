import { xaiGrokDefaultModelId, xaiGrokModels } from "@shared/api"
import {
    OpenAiCodexBrowserOpenStatus,
    XaiGrokAccount,
    XaiGrokAuthFlow,
    XaiGrokAuthStatus,
    XaiGrokAuthStatusResponse,
} from "@shared/proto/dline/account"
import { ApiProfile } from "@shared/proto/dline/profile"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { AccountUsage } from "@shared/proto/dline/state"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import ApiProfileEditor from "../ProviderProfileEditor"

const rpc = vi.hoisted(() => ({
    getAuthStatus: vi.fn(),
    startSignIn: vi.fn(),
    reopenSignIn: vi.fn(),
    completeSignIn: vi.fn(),
    cancelSignIn: vi.fn(async () => ({})),
    signOut: vi.fn(async () => ({})),
    refreshModels: vi.fn(async () => ({ values: ["grok-4.7", "grok-4.3"] })),
    getProviderUsage: vi.fn(),
    subscribeToProviderUsage: vi.fn(),
    usageCallbacks: undefined as
        | { onResponse: (usage: AccountUsage) => void; onError?: (err: Error) => void; onComplete?: () => void }
        | undefined,
}))

vi.mock("@/context/ExtensionStateContext", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@/context/ExtensionStateContext")>()
    return {
        ...actual,
        useExtensionState: () => ({
            accountUsage: undefined,
            apiConfiguration: { actModeProfileId: "grok-sub-1", planModeProfileId: "grok-sub-1" },
            mode: "act",
        }),
    }
})

vi.mock("@/services/grpc-client", () => ({
    AccountServiceClient: {
        getXaiGrokAuthStatus: rpc.getAuthStatus,
        startXaiGrokSignIn: rpc.startSignIn,
        reopenXaiGrokSignIn: rpc.reopenSignIn,
        completeXaiGrokSignIn: rpc.completeSignIn,
        cancelXaiGrokSignIn: rpc.cancelSignIn,
        signOutXaiGrokProfile: rpc.signOut,
        getProviderUsage: rpc.getProviderUsage,
        subscribeToProviderUsage: (
            request: unknown,
            callbacks: { onResponse: (usage: AccountUsage) => void; onError?: (err: Error) => void; onComplete?: () => void },
        ) => {
            rpc.subscribeToProviderUsage(request)
            rpc.usageCallbacks = callbacks
            return () => {
                if (rpc.usageCallbacks === callbacks) rpc.usageCallbacks = undefined
            }
        },
        consumeAccountUsageResetCredit: vi.fn(),
    },
    ModelsServiceClient: {
        getAvailableModels: async ({ profileId }: { profileId: string }) => ({
            status: { profileId },
            providers: [
                {
                    provider: "xai-grok",
                    providerName: "Grok Subscription",
                    defaultModelId: xaiGrokDefaultModelId,
                    models: Object.values(xaiGrokModels),
                    imageModels: [],
                },
            ],
        }),
        refreshProviderModels: rpc.refreshModels,
    },
    FileServiceClient: {
        copyToClipboard: vi.fn(async () => ({})),
    },
    WebServiceClient: {
        openInBrowser: vi.fn(async () => ({})),
    },
}))

describe("XaiGrokProvider", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        rpc.usageCallbacks = undefined
    })

    it("gates remote model listing on OAuth sign-in, renders subscription quotas + prepaid balance, and omits USD pricing controls", async () => {
        rpc.getAuthStatus.mockResolvedValue(
            XaiGrokAuthStatusResponse.create({
                profileId: "grok-sub-1",
                status: XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MISSING,
            }),
        )
        rpc.startSignIn.mockResolvedValue(
            XaiGrokAuthFlow.create({
                profileId: "grok-sub-1",
                flowId: "flow-1",
                authorizationUrl: "https://auth.x.ai/oauth2/authorize?state=abc",
                redirectUri: "http://localhost:56121/callback",
                expiresAtMs: Date.now() + 300_000,
                browserOpenStatus: OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_OPENED,
            }),
        )
        rpc.completeSignIn.mockResolvedValue(
            XaiGrokAuthStatusResponse.create({
                profileId: "grok-sub-1",
                status: XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_AUTHENTICATED,
                account: XaiGrokAccount.create({
                    accountId: "user-42",
                    displayName: "Ada Lovelace",
                    email: "ada@example.com",
                    accountType: "SuperGrok",
                }),
            }),
        )

        const onUpdateProfile = vi.fn()
        const profile = ApiProfile.create({
            id: "grok-sub-1",
            provider: "xai-grok",
            modelId: "grok-4.7",
            xaiGrok: BaseProviderConfig.create(),
        })

        render(
            <UiLanguageProvider language="en">
                <ApiProfileEditor onUpdateProfile={onUpdateProfile} profile={profile} />
            </UiLanguageProvider>,
        )

        expect(await screen.findByText("Grok: Not signed in")).toBeVisible()
        expect(rpc.refreshModels).not.toHaveBeenCalled()

        // Start OAuth sign-in and finish via pasted callback URL.
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
        const pasteInput = await screen.findByLabelText("Callback URL or authorization code")
        fireEvent.change(pasteInput, { target: { value: "http://localhost:56121/callback?code=xyz&state=abc" } })
        fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }))

        expect(await screen.findByText("Grok: Signed in")).toBeVisible()
        expect(screen.getByText("Ada Lovelace")).toBeVisible()
        expect(screen.getByText("SuperGrok")).toBeVisible()

        expect(rpc.refreshModels).not.toHaveBeenCalled()
        fireEvent.click(await screen.findByRole("button", { name: "Refresh models" }))
        expect(rpc.refreshModels).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ profileId: "grok-sub-1", forceRefresh: true }),
        )

        // Emit subscription usage with 7d/monthly quotas and positive prepaid balance.
        await waitFor(() => expect(rpc.usageCallbacks).toBeDefined())
        act(() => {
            rpc.usageCallbacks?.onResponse(
                AccountUsage.create({
                    profileId: "grok-sub-1",
                    providerId: "xai-grok",
                    currency: "USD",
                    remainingBalance: 12.5,
                    planType: "SuperGrok",
                    isAvailable: true,
                    retrievedAt: new Date().toISOString(),
                    quotas: [
                        {
                            type: "weekly",
                            label: "7 day",
                            shortLabel: "7d",
                            used: 35,
                            limit: 100,
                            windowSeconds: 604_800,
                        },
                        {
                            type: "monthly",
                            label: "Monthly",
                            shortLabel: "1m",
                            used: 20,
                            limit: 100,
                            windowSeconds: 2_592_000,
                        },
                    ],
                }),
            )
        })

        const usageToggle = await screen.findByRole("button", { name: /7 day 65%/ })
        fireEvent.click(usageToggle)
        expect(screen.getByText("65% remaining")).toBeVisible()
        expect(screen.getByText("80% remaining")).toBeVisible()
        expect(screen.getByText("$12.50")).toBeVisible()

        // Shared Grok model configuration omits pay-as-you-go Pricing Configuration and writes to profile.xaiGrok.
        expect(screen.queryByRole("button", { name: "Pricing Configuration" })).toBeNull()
        fireEvent.click(screen.getByRole("button", { name: "Capability Configuration" }))
        const contextWindow = screen.getByLabelText("Context Window Size") as HTMLInputElement
        contextWindow.value = "256000"
        fireEvent.input(contextWindow)
        await waitFor(() =>
            expect(onUpdateProfile).toHaveBeenCalledWith(
                expect.objectContaining({
                    xaiGrok: expect.objectContaining({
                        capabilities: expect.objectContaining({ contextWindow: 256_000 }),
                    }),
                }),
            ),
        )
    })

    it("refreshes the countdown when reopening the browser and reconciles authenticated status on paste RPC error", async () => {
        const initialExpiry = Date.now() + 60_000
        const refreshedExpiry = Date.now() + 300_000
        rpc.getAuthStatus.mockResolvedValueOnce(
            XaiGrokAuthStatusResponse.create({
                profileId: "grok-sub-2",
                status: XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_MISSING,
            }),
        )
        rpc.startSignIn.mockResolvedValue(
            XaiGrokAuthFlow.create({
                profileId: "grok-sub-2",
                flowId: "flow-reopen",
                authorizationUrl: "https://auth.x.ai/oauth2/authorize?state=reopen",
                redirectUri: "http://127.0.0.1:56121/callback",
                expiresAtMs: initialExpiry,
                browserOpenStatus: OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_OPENED,
            }),
        )
        rpc.reopenSignIn.mockResolvedValue(
            XaiGrokAuthFlow.create({
                profileId: "grok-sub-2",
                flowId: "flow-reopen",
                authorizationUrl: "https://auth.x.ai/oauth2/authorize?state=reopen",
                redirectUri: "http://127.0.0.1:56121/callback",
                expiresAtMs: refreshedExpiry,
                browserOpenStatus: OpenAiCodexBrowserOpenStatus.OPEN_AI_CODEX_BROWSER_OPEN_STATUS_OPENED,
            }),
        )
        // Simulate a transient RPC error on paste after the backend already persisted credentials.
        rpc.completeSignIn.mockRejectedValueOnce(new Error("Request timed out"))
        rpc.getAuthStatus.mockResolvedValue(
            XaiGrokAuthStatusResponse.create({
                profileId: "grok-sub-2",
                status: XaiGrokAuthStatus.XAI_GROK_AUTH_STATUS_AUTHENTICATED,
                account: XaiGrokAccount.create({
                    accountId: "user-99",
                    displayName: "Grace Hopper",
                    accountType: "SuperGrok Heavy",
                }),
            }),
        )

        const profile = ApiProfile.create({
            id: "grok-sub-2",
            provider: "xai-grok",
            modelId: "grok-4.7",
            xaiGrok: BaseProviderConfig.create(),
        })

        render(
            <UiLanguageProvider language="en">
                <ApiProfileEditor onUpdateProfile={vi.fn()} profile={profile} />
            </UiLanguageProvider>,
        )

        expect(await screen.findByText("Grok: Not signed in")).toBeVisible()
        fireEvent.click(screen.getByRole("button", { name: "Sign in" }))
        expect(await screen.findByText(/01:00|00:59/)).toBeVisible()

        fireEvent.click(screen.getByRole("button", { name: "Open in browser again" }))
        await waitFor(() => expect(rpc.reopenSignIn).toHaveBeenCalledWith({ profileId: "grok-sub-2", flowId: "flow-reopen" }))
        expect(await screen.findByText(/05:00|04:59/)).toBeVisible()

        const pasteInput = screen.getByLabelText("Callback URL or authorization code")
        fireEvent.change(pasteInput, { target: { value: "auth-code-123" } })
        fireEvent.click(screen.getByRole("button", { name: "Finish sign-in" }))

        expect(await screen.findByText("Grok: Signed in")).toBeVisible()
        expect(screen.getByText("Grace Hopper")).toBeVisible()
        expect(screen.queryByRole("alert")).toBeNull()
    })
})
