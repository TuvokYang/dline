import type { AvailableModelsResponse } from "@shared/proto/dline/models"
import { act, cleanup, render } from "@testing-library/react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { ExtensionStateContextProvider, type ExtensionStateContextType, useExtensionState } from "./ExtensionStateContext"

const mocks = vi.hoisted(() => ({
    stateListeners: new Set<(response: { stateJson: string }) => void>(),
    catalog: vi.fn(),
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
function Probe() {
    latest = useExtensionState()
    return null
}
function mountPanel() {
    return render(
        <ExtensionStateContextProvider>
            <Probe />
        </ExtensionStateContextProvider>,
    )
}
function catalog(id: string): AvailableModelsResponse {
    return { providers: [{ provider: "vercel-ai-gateway", providerName: "Vercel", models: [{ id, name: id }], imageModels: [] }] }
}
function publishVersion(version: number) {
    const stateJson = JSON.stringify({ ...latest, stateRevision: version, providersVersion: version, welcomeViewCompleted: true })
    for (const listener of mocks.stateListeners) listener({ stateJson })
}

beforeEach(() => {
    mocks.stateListeners.clear()
    mocks.catalog.mockReset().mockResolvedValue(catalog("cached"))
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
            panel = mountPanel()
        })
        expect(latest.vercelAiGatewayModels.cached).toBeDefined()
        panel!.unmount()
        await act(async () => {
            mountPanel()
        })
        expect(mocks.catalog).toHaveBeenCalledTimes(2)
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
        expect(latest.vercelAiGatewayModels.updated).toBeDefined()
        expect(mocks.catalog).toHaveBeenCalledTimes(2)
        expect(mocks.vercel).not.toHaveBeenCalled()
        expect(mocks.openrouter).not.toHaveBeenCalled()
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
        expect(latest.vercelAiGatewayModels.new).toBeDefined()
        await act(async () => {
            resolveOld(catalog("old"))
        })
        expect(latest.vercelAiGatewayModels.new).toBeDefined()
        expect(latest.vercelAiGatewayModels.old).toBeUndefined()
    })

    it("keeps both user-triggered forced refresh callbacks without a task", async () => {
        await act(async () => {
            mountPanel()
        })
        await act(async () => {
            await latest.refreshOpenRouterModels(true)
            await latest.refreshVercelAiGatewayModels(true)
        })
        expect(mocks.openrouter).toHaveBeenCalledExactlyOnceWith({ forceRefresh: true })
        expect(mocks.vercel).toHaveBeenCalledExactlyOnceWith({ forceRefresh: true })
    })
})
