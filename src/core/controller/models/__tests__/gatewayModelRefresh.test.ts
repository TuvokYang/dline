import type { Controller } from "@core/controller"
import { ModelRegistry } from "@core/model-registry/ModelRegistry"
import { discoverProviderModels } from "@core/model-registry/remote/model-refresh"
import { OpenRouterModelSource, openRouterModelSource } from "@core/model-registry/remote/vendors/openrouter"
import { vercelAiGatewayModelSource } from "@core/model-registry/remote/vendors/vercel"
import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { flatMeteredPricing } from "@shared/providers/pricing-shape"
import type { ModelInfo, ProviderModelsConfig } from "@shared/providers/types"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { refreshOpenRouterModels } from "../refreshOpenRouterModels"
import { refreshOpenRouterModelsRpc } from "../refreshOpenRouterModelsRpc"
import { refreshVercelAiGatewayModels } from "../refreshVercelAiGatewayModels"
import { refreshVercelAiGatewayModelsRpc } from "../refreshVercelAiGatewayModelsRpc"

const memory = vi.hoisted(() => ({
    files: new Map<string, string>(),
    providers: new Map<string, unknown>(),
    listings: new Map<string, unknown>(),
    registry: {},
    fetch: vi.fn(),
    credentials: vi.fn(),
    event: vi.fn(),
}))
vi.mock("@core/model-registry/ModelRegistry", () => ({ ModelRegistry: { getInstance: () => memory.registry } }))
vi.mock("fs/promises", () => ({
    default: {
        mkdir: vi.fn().mockResolvedValue(undefined),
        readFile: vi.fn(async (path: string) => {
            const raw = memory.files.get(path)
            if (raw === undefined) throw Object.assign(new Error("missing"), { code: "ENOENT" })
            return raw
        }),
        writeFile: vi.fn(async (path: string, raw: string) => {
            memory.files.set(path, raw)
        }),
    },
}))
vi.mock("@core/model-registry/remote/listing-cache", () => ({
    listingCacheKey: (identity: object) => JSON.stringify(identity),
    readCachedListing: vi.fn(async (key: string) => memory.listings.get(key)),
    writeCachedListing: vi.fn(async (key: string, _catalog: string, listing: unknown) => {
        memory.listings.set(key, listing)
    }),
}))
vi.mock("@core/model-registry/remote/model-credentials", () => ({ resolveSavedCredentials: memory.credentials }))
vi.mock("@core/model-registry/remote/vendors", async () => {
    const { openRouterModelSource } = await import("@core/model-registry/remote/vendors/openrouter")
    const { vercelAiGatewayModelSource } = await import("@core/model-registry/remote/vendors/vercel")
    return { getModelSource: (id: string) => (id === "openrouter" ? openRouterModelSource : vercelAiGatewayModelSource) }
})
vi.mock("@/shared/net", () => ({ fetch: memory.fetch }))
vi.mock("@shared/services/Logger", () => ({
    Logger: { log: vi.fn(), debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}))
vi.mock("../subscribeToOpenRouterModels", () => ({ sendOpenRouterModelsEvent: memory.event }))

function response(data: unknown[]): Response {
    return Response.json({ data })
}

function controller(): Controller {
    return {
        postStateToWebview: vi.fn().mockResolvedValue(undefined),
        readOpenRouterModels: vi.fn(async () => (memory.providers.get("openrouter") as ProviderModelsConfig | undefined)?.models),
    } as unknown as Controller
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(1_000_000)
    memory.files.clear()
    memory.providers.clear()
    memory.listings.clear()
    memory.registry = {
        providersDir: "isolated-providers",
        waitForDeferredProviders: vi.fn().mockResolvedValue(undefined),
        getProviderModels: (id: string) => memory.providers.get(id),
        getProviderCatalog: (id: string) => memory.providers.get(id),
        reload: vi.fn(async () => {
            for (const raw of memory.files.values()) {
                const config = JSON.parse(raw) as ProviderModelsConfig
                memory.providers.set(config.provider, config)
            }
        }),
    }
    memory.fetch.mockReset().mockResolvedValue(response([{ id: "test/model", name: "Listed" }]))
    memory.credentials.mockReset().mockImplementation(() => {
        throw new Error("public listing must not read saved credentials")
    })
    memory.event.mockReset().mockResolvedValue(undefined)
})
afterEach(() => {
    vi.useRealTimers()
})

const gateways = [
    { id: "openrouter", source: openRouterModelSource, refresh: refreshOpenRouterModels, rpc: refreshOpenRouterModelsRpc },
    {
        id: "vercel-ai-gateway",
        source: vercelAiGatewayModelSource,
        refresh: refreshVercelAiGatewayModels,
        rpc: refreshVercelAiGatewayModelsRpc,
    },
] as const

for (const gateway of gateways) {
    describe(`${gateway.id} isolated refresh`, () => {
        it("reuses the remote TTL across panels, refreshes at expiry and keeps manual force refresh without a task", async () => {
            const a = controller()
            const b = controller()
            await Promise.all([gateway.refresh(a), gateway.refresh(b), gateway.refresh(a)])
            expect(memory.fetch).toHaveBeenCalledTimes(1)
            expect(b.postStateToWebview).toHaveBeenCalledTimes(1)
            await gateway.refresh(b)
            expect(memory.fetch).toHaveBeenCalledTimes(1)
            vi.setSystemTime(Date.now() + MODEL_LIST_TTL_MS - 1)
            await gateway.refresh(a)
            expect(memory.fetch).toHaveBeenCalledTimes(1)
            vi.setSystemTime(Date.now() + 1)
            await gateway.refresh(b)
            expect(memory.fetch).toHaveBeenCalledTimes(2)
            await gateway.rpc(a, { forceRefresh: true })
            expect(memory.fetch).toHaveBeenCalledTimes(3)
            expect(memory.credentials).not.toHaveBeenCalled()
        })

        it("shares public identity without leaking unrelated credentials or custom endpoints", async () => {
            await discoverProviderModels(gateway.id, {
                profileId: "a",
                apiKey: "unrelated",
                baseUrl: "https://unrelated.invalid",
            })
            await discoverProviderModels(gateway.id, { profileId: "b", apiKey: "different" })
            expect(memory.fetch).toHaveBeenCalledTimes(1)
            const [url, request] = memory.fetch.mock.calls[0]
            expect(String(url)).not.toContain("unrelated")
            expect(new Headers(request.headers).has("authorization")).toBe(false)
            expect(memory.credentials).not.toHaveBeenCalled()
        })

        it("does not swallow simultaneous manual refreshes behind an automatic cache check", async () => {
            const panel = controller()
            const automatic = gateway.refresh(panel)
            const manualA = gateway.rpc(panel, { forceRefresh: true })
            const manualB = gateway.rpc(controller(), { forceRefresh: true })
            await Promise.all([automatic, manualA, manualB])
            expect(memory.fetch).toHaveBeenCalledTimes(2)
        })

        it("preserves unreported per-model metadata and unlisted models while applying explicit remote values", async () => {
            const original: ProviderModelsConfig = {
                provider: gateway.id,
                providerName: gateway.id,
                billingMode: "token",
                defaultModelId: "test/model",
                models: {
                    "test/model": {
                        id: "test/model",
                        name: "Stored",
                        description: "Stored description",
                        temperature: 0.7,
                        apiFormats: [ApiFormat.OPENAI_RESPONSES],
                        capabilities: {
                            supportsTools: true,
                            supportsImages: true,
                            contextWindow: 123_456,
                            maxTokens: 8_192,
                            tools: [ServerTool.WEB_FETCH, ServerTool.WEB_SEARCH],
                            thinking: { supported: true, mode: "effort", effortLevels: ["high"] },
                        },
                        pricing: flatMeteredPricing(1, 2),
                    },
                    retained: { id: "retained", capabilities: { supportsImages: false } },
                    custom: { id: "custom", userDefined: true, capabilities: { supportsTools: true } },
                },
                imageModels: { image: { id: "image", name: "Image model" } },
            }
            memory.providers.set(gateway.id, original)
            memory.fetch.mockResolvedValue(
                response([
                    {
                        id: "test/model",
                        name: "Remote",
                        supported_parameters: [],
                        tags: [],
                        architecture: { modality: "text->text" },
                    },
                    { id: "custom", supported_parameters: [], tags: [] },
                    { id: "new/model", name: "New" },
                ]),
            )
            const models = await gateway.refresh(controller())
            const updated = models["test/model"]
            expect(updated).toMatchObject({
                name: "Remote",
                description: "Stored description",
                temperature: 0.7,
                apiFormats: [ApiFormat.OPENAI_RESPONSES],
                capabilities: { contextWindow: 123_456, maxTokens: 8_192, tools: [ServerTool.WEB_FETCH, ServerTool.WEB_SEARCH] },
            })
            expect(updated.pricing).toEqual(original.models["test/model"].pricing)
            expect(updated.capabilities?.supportsReasoning).toBe(false)
            expect(updated.capabilities?.supportsTools).toBe(gateway.id === "openrouter" ? false : true)
            expect(updated.capabilities?.supportsImages).toBe(gateway.id !== "openrouter")
            expect(updated.capabilities?.thinking).toEqual(original.models["test/model"].capabilities?.thinking)
            expect(models.retained).toEqual(original.models.retained)
            expect(models.custom).toEqual(original.models.custom)
            const persisted = ModelRegistry.getInstance().getProviderModels(gateway.id)
            expect(persisted?.imageModels).toEqual(original.imageModels)
            expect(persisted?.models["test/model"]).toEqual(updated)
            // No fabricated false/zero values for metadata the endpoint never stated.
            const fresh = models["new/model"].capabilities
            expect(fresh?.supportsImages).toBeUndefined()
            expect(fresh?.supportsTools).toBeUndefined()
            expect(fresh?.contextWindow).toBeUndefined()
            expect(fresh?.maxTokens).toBeUndefined()
        })

        it("updates a published zero rate without erasing other rates", async () => {
            memory.providers.set(gateway.id, {
                provider: gateway.id,
                providerName: gateway.id,
                billingMode: "token",
                models: { bare: { id: "bare", pricing: flatMeteredPricing(1, 2, 3, 4) } },
            })
            const pricing = gateway.id === "openrouter" ? { prompt: "0" } : { input: "0" }
            memory.fetch.mockResolvedValue(response([{ id: "bare", pricing }]))
            const models = await gateway.refresh(controller())
            expect(models.bare.pricing?.strategy?.flat?.prices).toMatchObject({
                inputPrice: 0,
                outputPrice: 2,
                cacheWritePrice: 3,
                cacheReadPrice: 4,
            })
        })

        it("preserves the existing display name when the listing omits a name", async () => {
            memory.providers.set(gateway.id, {
                provider: gateway.id,
                providerName: gateway.id,
                billingMode: "token",
                models: { "test/model": { id: "test/model", name: "Stored display name" } },
            })
            memory.fetch.mockResolvedValue(response([{ id: "test/model" }]))
            const models = await gateway.refresh(controller())
            expect(models["test/model"].name).toBe("Stored display name")
        })

        it("returns the last good catalog on failure and retries only when requested", async () => {
            const panel = controller()
            const good = await gateway.refresh(panel)
            memory.fetch.mockRejectedValue(new Error("offline"))
            const failed = await gateway.refresh(panel, true)
            expect(failed["test/model"]).toEqual(good["test/model"])
            expect(memory.fetch).toHaveBeenCalledTimes(2)
            await gateway.refresh(panel)
            expect(memory.fetch).toHaveBeenCalledTimes(2)
        })

        it("does not fabricate native tools, image support or limits from an ID-only listing", async () => {
            memory.fetch.mockResolvedValue(response([{ id: "bare" }]))
            const models = await gateway.source.fetchModels({})
            const capabilities = models.bare.capabilities
            expect(capabilities?.supportsTools).toBeUndefined()
            expect(capabilities?.supportsImages).toBeUndefined()
            expect(capabilities?.maxTokens).toBeUndefined()
            expect(capabilities?.contextWindow).toBeUndefined()
        })
    })
}

it("keeps the shared OpenRouter-shaped reader's defaults unchanged for other providers", async () => {
    memory.fetch.mockResolvedValue(response([{ id: "bare" }]))
    const models = await new OpenRouterModelSource().fetchModels({})
    expect(models.bare).toMatchObject({
        name: "bare",
        description: "",
        capabilities: { maxTokens: 0, contextWindow: 0, supportsImages: false, supportsTools: false },
    })
})

it("keeps the OpenRouter corrections and 1m variants while broadcasting the merged catalog", async () => {
    memory.fetch.mockResolvedValue(
        response([
            {
                id: "anthropic/claude-sonnet-4.6",
                context_length: 1_000_000,
                top_provider: { max_completion_tokens: 16_384 },
                pricing: { prompt: "0.000003", completion: "0.000015" },
            },
        ]),
    )
    const models: Record<string, ModelInfo> = await refreshOpenRouterModels(controller())
    expect(models["anthropic/claude-sonnet-4.6"].capabilities?.contextWindow).toBe(200_000)
    expect(Object.values(models).some((model) => model.capabilities?.contextWindow === 1_000_000)).toBe(true)
    expect(memory.event).toHaveBeenCalledTimes(1)
    expect(memory.event.mock.calls[0][0].models["anthropic/claude-sonnet-4.6"].modelInfo.capabilities.contextWindow).toBe(200_000)
})
