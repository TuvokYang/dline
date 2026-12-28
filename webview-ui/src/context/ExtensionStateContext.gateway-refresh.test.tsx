import { AvailableModelsResponse } from "@shared/proto/dline/models"
import { ApiProfile } from "@shared/proto/dline/profile"
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { useProviderModels } from "@/components/settings/providers/useProviderModels"
import { ExtensionStateContextProvider, type ExtensionStateContextType, useExtensionState } from "./ExtensionStateContext"

const mocks = vi.hoisted(() => ({
    stateListeners: new Set<(response: { stateJson: string }) => void>(),
    catalog: vi.fn(),
    refresh: vi.fn(),
    openrouter: vi.fn(),
    vercel: vi.fn(),
    litellm: vi.fn(),
}))
vi.mock("@/services/grpc-client", () => {
    const subscriptions = new Proxy({}, { get: () => () => () => {} })
    return {
        UiServiceClient: new Proxy(
            { initializeWebview: vi.fn().mockResolvedValue({}) },
            {
                get: (target, key) => (key in target ? target[key as keyof typeof target] : () => () => {}),
            },
        ),
        McpServiceClient: subscriptions,
        TaskServiceClient: {},
        StateServiceClient: {
            subscribeToState: (_request: unknown, listener: { onResponse: (response: { stateJson: string }) => void }) => {
                mocks.stateListeners.add(listener.onResponse)
                return () => {
                    mocks.stateListeners.delete(listener.onResponse)
                }
            },
            getAvailableTerminalProfiles: vi.fn().mockResolvedValue({ profiles: [] }),
        },
        ModelsServiceClient: {
            subscribeToOpenRouterModels: () => () => {},
            subscribeToLiteLlmModels: () => () => {},
            getAvailableModels: mocks.catalog,
            refreshProviderModels: mocks.refresh,
            refreshOpenRouterModelsRpc: mocks.openrouter,
            refreshVercelAiGatewayModelsRpc: mocks.vercel,
            refreshLiteLlmModelsRpc: mocks.litellm,
        },
    }
})
vi.mock("@/services/task-messages", () => ({
    getTaskViewKey: () => undefined,
    fetchTaskMessages: vi.fn(),
}))

let latest: ExtensionStateContextType
function Probe({ profile }: { profile?: ApiProfile }) {
    latest = useExtensionState()
    const { options, catalogRefresh } = useProviderModels(profile)
    return (
        <button onClick={catalogRefresh.onRefresh} type="button">
            {options.map(({ id }) => id).join(",")}
        </button>
    )
}
const gateway = ApiProfile.create({ provider: "vercel-ai-gateway", id: "gateway" })
function mountPanel(profile: ApiProfile | null = gateway) {
    return render(
        <ExtensionStateContextProvider>
            <Probe profile={profile ?? undefined} />
        </ExtensionStateContextProvider>,
    )
}
function catalog(id: string, profile = gateway) {
    return AvailableModelsResponse.create({
        providers: [{ provider: profile.provider, models: [{ id, name: id }] }],
        status: { profileId: profile.id },
    })
}
function publishVersion(version: number) {
    const stateJson = JSON.stringify({ ...latest, stateRevision: version, providersVersion: version, welcomeViewCompleted: true })
    for (const listener of mocks.stateListeners) listener({ stateJson })
}

beforeEach(() => {
    mocks.stateListeners.clear()
    mocks.catalog.mockReset().mockResolvedValue(catalog("cached"))
    mocks.refresh.mockReset().mockResolvedValue({ values: [] })
    mocks.openrouter.mockReset().mockResolvedValue({ models: {} })
    mocks.vercel.mockReset().mockResolvedValue({ models: {} })
    mocks.litellm.mockReset().mockResolvedValue({ models: {} })
})
afterEach(() => {
    cleanup()
})

describe("gateway automatic refresh entry", () => {
    it("mounts and remounts empty panels without either vendor refresh RPC", async () => {
        let panel: ReturnType<typeof mountPanel>
        await act(async () => {
            panel = mountPanel(null)
        })
        panel!.unmount()
        await act(async () => {
            mountPanel(null)
        })
        expect(mocks.catalog).not.toHaveBeenCalled()
        expect(mocks.refresh).not.toHaveBeenCalled()
        expect(mocks.litellm).not.toHaveBeenCalled()
        expect(mocks.openrouter).not.toHaveBeenCalled()
        expect(mocks.vercel).not.toHaveBeenCalled()
    })

    it("loads new Vercel metadata from the local registry version without another vendor request", async () => {
        await act(async () => {
            mountPanel()
        })
        mocks.catalog.mockResolvedValue(catalog("updated"))
        await act(async () => {
            publishVersion(1)
        })
        expect(screen.getByText("updated")).toBeVisible()
        expect(mocks.refresh).not.toHaveBeenCalled()
        expect(mocks.catalog).toHaveBeenCalledTimes(2)
        expect(mocks.vercel).not.toHaveBeenCalled()
        expect(mocks.openrouter).not.toHaveBeenCalled()
    })

    it("shares a pending catalog with the picker and rejects the previous version's late reply", async () => {
        const panel = mountPanel()
        await panel.findByText("cached")
        let resolveOld!: (value: AvailableModelsResponse) => void
        mocks.catalog.mockReturnValueOnce(new Promise<AvailableModelsResponse>((resolve) => (resolveOld = resolve)))
        await act(async () => publishVersion(2))
        expect(panel.getByText("cached")).toBeVisible()
        mocks.catalog.mockResolvedValue(catalog("current"))
        await act(async () => publishVersion(3))
        expect(panel.getByText("current")).toBeVisible()
        await act(async () => resolveOld(catalog("obsolete")))
        expect(panel.getByText("current")).toBeVisible()
        expect(mocks.catalog).toHaveBeenCalledTimes(3)
    })

    it("ignores a stale catalog read after a newer registry version", async () => {
        let resolveOld!: (value: AvailableModelsResponse) => void
        mocks.catalog.mockReturnValueOnce(
            new Promise<AvailableModelsResponse>((resolve) => {
                resolveOld = resolve
            }),
        )
        await act(async () => {
            mountPanel()
        })
        mocks.catalog.mockResolvedValue(catalog("new"))
        await act(async () => {
            publishVersion(1)
        })
        expect(screen.getByText("new")).toBeVisible()
        await act(async () => {
            resolveOld(catalog("old"))
        })
        expect(screen.getByText("new")).toBeVisible()
        expect(screen.queryByText("old")).toBeNull()
    })

    it.each(["openrouter", "vercel-ai-gateway"])("refreshes %s only by saved Profile ID", async (provider) => {
        const profile = ApiProfile.create({ provider, id: `saved-${provider}` })
        mocks.catalog.mockResolvedValue(catalog("old", profile))
        mountPanel(profile)
        const button = await screen.findByText("old")
        expect(mocks.refresh).not.toHaveBeenCalled()
        mocks.catalog.mockResolvedValue(catalog("new", profile))
        fireEvent.click(button)
        expect(await screen.findByText("new")).toBeVisible()
        expect(mocks.refresh).toHaveBeenCalledExactlyOnceWith(
            expect.objectContaining({ profileId: profile.id, forceRefresh: true }),
        )
    })
})
