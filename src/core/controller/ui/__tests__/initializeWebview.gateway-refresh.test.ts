import type { Controller } from "@core/controller"
import { EmptyRequest } from "@shared/proto/dline/common"
import { describe, expect, it, vi } from "vitest"
import { initializeWebview } from "../initializeWebview"

const mocks = vi.hoisted(() => ({
    openrouter: vi.fn(),
    vercel: vi.fn(),
    event: vi.fn().mockResolvedValue(undefined),
}))
vi.mock("@core/controller/file/getApiProfiles", () => ({ findEnabledProfiles: () => [] }))
vi.mock("@core/profiles/profile-catalog-runtime", () => ({ getProfileCatalogRepository: vi.fn().mockResolvedValue({}) }))
vi.mock("@core/storage/secrets", () => ({
    getApiKey: () => {
        throw new Error("no credentials permitted")
    },
}))
vi.mock("@/core/storage/disk", () => ({ readMcpMarketplaceCatalogFromCache: vi.fn().mockResolvedValue(undefined) }))
vi.mock("@/services/telemetry", () => ({ getTelemetryService: vi.fn() }))
vi.mock("@/shared/services/Logger", () => ({ Logger: { error: vi.fn() } }))
vi.mock("../../mcp/subscribeToMcpMarketplaceCatalog", () => ({ sendMcpMarketplaceCatalogEvent: vi.fn() }))
vi.mock("../../models/refreshOpenRouterModels", () => ({ refreshOpenRouterModels: mocks.openrouter }))
vi.mock("../../models/refreshVercelAiGatewayModels", () => ({ refreshVercelAiGatewayModels: mocks.vercel }))
vi.mock("../../models/subscribeToOpenRouterModels", () => ({ sendOpenRouterModelsEvent: mocks.event }))
vi.mock("../../models/refreshBasetenModels", () => ({ refreshBasetenModels: vi.fn() }))
vi.mock("../../models/refreshClineModels", () => ({ refreshClineModels: vi.fn() }))
vi.mock("../../models/refreshGroqModels", () => ({ refreshGroqModels: vi.fn() }))
vi.mock("../../models/refreshHicapModels", () => ({ refreshHicapModels: vi.fn() }))
vi.mock("../../models/refreshLiteLlmModels", () => ({ refreshLiteLlmModels: vi.fn() }))

it.each([undefined, {}])("does not fetch either public gateway on repeated Webview initialization (task=%j)", async (task) => {
    mocks.openrouter.mockClear()
    mocks.vercel.mockClear()
    const readOpenRouterModels = vi.fn().mockResolvedValue(undefined)
    const panel = {
        task,
        readOpenRouterModels,
        stateManager: { getGlobalSettingsKey: vi.fn() },
        refreshMcpMarketplace: vi.fn(),
    } as unknown as Controller
    await initializeWebview(panel, EmptyRequest.create())
    await initializeWebview(panel, EmptyRequest.create())
    expect(readOpenRouterModels).toHaveBeenCalledTimes(2)
    expect(mocks.openrouter).not.toHaveBeenCalled()
    expect(mocks.vercel).not.toHaveBeenCalled()
})

describe("cached OpenRouter delivery", () => {
    it("still publishes persisted model metadata without refreshing it", async () => {
        mocks.event.mockClear()
        const panel = {
            readOpenRouterModels: vi.fn().mockResolvedValue({ cached: { id: "cached", capabilities: { supportsTools: true } } }),
            stateManager: { getGlobalSettingsKey: vi.fn() },
            refreshMcpMarketplace: vi.fn(),
        } as unknown as Controller
        await initializeWebview(panel, EmptyRequest.create())
        expect(mocks.event).toHaveBeenCalledTimes(1)
        expect(mocks.event.mock.calls[0][0].models.cached.modelInfo.capabilities.supportsTools).toBe(true)
    })
})
