import type { Controller } from "@core/controller"
import * as profiles from "@core/controller/file/getApiProfiles"
import { applyModelSelection } from "@core/controller/file/updateApiProfiles"
import { ModelRegistry } from "@core/model-registry/ModelRegistry"
import * as cache from "@core/model-registry/remote/listing-cache"
import { mockFetchForTesting } from "@shared/net"
import { AvailableModelsResponse, GetAvailableModelsRequest, ProviderModelsRequest } from "@shared/proto/dline/models"
import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { OpenCodeMode } from "@shared/proto/dline/provider/opencode"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { migrateModelPricing, readCurrency } from "@shared/providers/pricing-shape"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { stopAutomaticModelRefresh, syncAutomaticModelRefresh } from "../automaticModelRefresh"
import { getAvailableModels } from "../getAvailableModels"
import { modelRevision } from "../profile-refresh"
import { refreshProviderModels } from "../refreshProviderModels"

const controller = { stateManager: { getGlobalStateKey: () => [] } } as unknown as Controller
const registry = ModelRegistry.getInstance()
const profile = ApiProfile.create({ id: "first", provider: "openai", enabled: true })

async function read(profileId: string) {
    const request = GetAvailableModelsRequest.decode(GetAvailableModelsRequest.encode({ profileId }).finish())
    const response = await getAvailableModels(controller, request)
    return AvailableModelsResponse.decode(AvailableModelsResponse.encode(response).finish())
}

describe("Profile models across the catalog, selection and ProtoBus boundary", () => {
    beforeEach(() => {
        vi.spyOn(profiles, "readApiProfilesFresh").mockResolvedValue([profile])
        vi.spyOn(cache, "readCachedListing").mockResolvedValue(undefined)
        vi.spyOn(registry, "getAllModels").mockImplementation(() => {
            throw new Error("A Profile read must not enumerate every catalog")
        })
    })
    afterEach(() => vi.restoreAllMocks())

    it("rejects legacy empty requests, missing profiles and unconfigured drafts", async () => {
        vi.mocked(profiles.readApiProfilesFresh).mockResolvedValue([ApiProfile.create({ id: "draft" })])
        await expect(read("")).rejects.toThrow(/Profile ID/)
        await expect(read("missing")).rejects.toThrow(/unavailable/)
        await expect(read("draft")).rejects.toThrow(/unavailable/)
        expect(cache.readCachedListing).not.toHaveBeenCalled()
    })

    it("reads concurrent Profiles of the same provider independently without vendor access", async () => {
        const baseUrl = "https://profile.invalid/v1"
        const other = { ...profile, id: "second", baseUrl }
        vi.mocked(profiles.readApiProfilesFresh).mockResolvedValue([{ ...profile, baseUrl }, other])
        const key = cache.listingCacheKey({ catalogKey: "openai", profileId: other.id, baseUrl })
        vi.mocked(cache.readCachedListing).mockImplementation(async (id) =>
            id === key ? { fetchedAt: 1, models: { private: { id: "private" } } } : undefined,
        )
        const network = vi.fn(async () => new Response(null, { status: 500 }))
        const [a, b] = await mockFetchForTesting(network, () => Promise.all([read(profile.id), read(other.id)]))
        expect(a.providers).toHaveLength(1)
        expect(a.providers[0].models).toEqual([])
        expect(b.providers).toHaveLength(1)
        expect(b.providers[0].models.map(({ id }) => id)).toEqual(["private"])
        expect(b.status).toMatchObject({ profileId: "second", stale: true, listedIds: ["private"] })
        expect(network).not.toHaveBeenCalled()
    })

    it("honors a restored deadline, joins manual work, retains failures and isolates a late response", async () => {
        vi.useFakeTimers()
        const saved = { ...profile, id: "active", baseUrl: "https://active.invalid/v1", apiKey: "test" }
        const binding = { apiConfiguration: { actModeProfileId: saved.id }, mode: "act" as const, welcomeViewCompleted: true }
        const panel = {
            ...controller,
            getCurrentTaskId: () => undefined,
            isUiAttached: () => true,
            postStateToWebview: vi.fn(async () => syncAutomaticModelRefresh(panel, binding)),
        } as unknown as Controller
        const manual = () =>
            refreshProviderModels(panel, ProviderModelsRequest.create({ profileId: saved.id, forceRefresh: true }))
        const current = () => read(saved.id)
        const ids = async () => (await current()).providers[0].models.map(({ id }) => id)
        vi.spyOn(profiles, "readApiProfiles").mockReturnValue([saved])
        vi.mocked(profiles.readApiProfilesFresh).mockResolvedValue([saved])
        const fetchedAt = Date.now() - MODEL_LIST_TTL_MS + 500
        vi.mocked(cache.readCachedListing).mockResolvedValueOnce({ fetchedAt, models: { before: { id: "before" } } })
        const writes = vi.spyOn(cache, "writeCachedListing").mockResolvedValue(undefined)
        let release!: (response: Response) => void
        const network = vi.fn(() => new Promise<Response>((resolve) => (release = resolve)))
        const revision = modelRevision()
        try {
            await mockFetchForTesting(network, async () => {
                syncAutomaticModelRefresh(panel, binding)
                await vi.advanceTimersByTimeAsync(499)
                expect(await ids()).toEqual(["before"])
                expect(network).not.toHaveBeenCalled()
                await vi.advanceTimersByTimeAsync(1)
                expect(network).toHaveBeenCalledTimes(1)
                const pending = Promise.all([manual(), manual()])
                await vi.advanceTimersByTimeAsync(0)
                expect((await current()).status).toMatchObject({ refreshing: true, stale: true })
                expect(await ids()).toEqual(["before"])
                release(Response.json({ data: [{ id: "after" }] }))
                await pending
                expect(await ids()).toEqual(["after"])
                expect(network).toHaveBeenCalledTimes(1)
                expect(modelRevision()).toBe(revision + 2)
                expect(panel.postStateToWebview).toHaveBeenCalledTimes(2)
                const failed = expect(manual()).rejects.toThrow(/503/)
                await vi.advanceTimersByTimeAsync(0)
                release(new Response(null, { status: 503 }))
                await failed
                expect(await ids()).toEqual(["after"])
                expect((await current()).status).toMatchObject({ refreshing: false, refreshFailed: true })
                expect(writes).toHaveBeenCalledTimes(1)
                const late = manual()
                await vi.advanceTimersByTimeAsync(0)
                saved.baseUrl = "https://replacement.invalid/v1"
                stopAutomaticModelRefresh(panel)
                release(Response.json({ data: [{ id: "not-for-replacement" }] }))
                await late
                expect(await ids()).toEqual([])
                const taskLockStatus = { isLocked: true, lockedBy: "other", lockedAt: Date.now(), isStale: false }
                syncAutomaticModelRefresh(panel, { ...binding, taskLockStatus })
                await vi.advanceTimersByTimeAsync(2 * MODEL_LIST_TTL_MS)
                expect(network).toHaveBeenCalledTimes(3)
            })
        } finally {
            stopAutomaticModelRefresh(panel)
            vi.useRealTimers()
        }
    })

    it("preserves model declarations, image separation and migrated metered prices through the wire", async () => {
        const formats = [ApiFormat.OPENAI_CHAT, ApiFormat.OPENAI_RESPONSES, ApiFormat.ANTHROPIC_CHAT]
        vi.spyOn(registry, "getProviderCatalog").mockReturnValue({
            provider: "openai",
            providerName: "OpenAI",
            billingMode: "token",
            defaultModelId: "chat",
            models: {
                chat: {
                    id: "chat",
                    description: "Example",
                    apiFormats: formats,
                    capabilities: {
                        contextWindow: 256000,
                        supportsImages: true,
                        supportsStreaming: true,
                        supportsTools: true,
                        supportsPromptCache: true,
                        tools: [ServerTool.WEB_SEARCH],
                        thinking: { maxBudget: 24576 },
                    },
                    pricing: { currency: "USD", strategy: { flat: { prices: { inputPrice: 0, outputPrice: 0 } } } },
                },
                legacy: {
                    id: "legacy",
                    pricing: migrateModelPricing({
                        metered: { currency: "EUR", strategy: { flat: { prices: { inputPrice: 1, outputPrice: 2 } } } },
                    }),
                },
            },
            defaultImageModelId: "image",
            imageModels: { image: { id: "image" } },
        })
        const { providers } = await read(profile.id)
        const [group] = providers
        expect(group.defaultModelId).toBe("chat")
        expect(group.defaultImageModelId).toBe("image")
        expect(group.models.map(({ id }) => id)).toEqual(["chat", "legacy"])
        expect(group.imageModels.map(({ id }) => id)).toEqual(["image"])
        const [chat, legacy] = group.models
        expect(chat.description).toBe("Example")
        expect(chat.apiFormats).toEqual(formats)
        expect(chat.capabilities).toMatchObject({
            contextWindow: 256000,
            supportsImages: true,
            supportsTools: true,
            supportsStreaming: true,
            supportsPromptCache: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: { maxBudget: 24576 },
        })
        expect(readCurrency(chat.pricing)).toBe("USD")
        expect(readCurrency(legacy.pricing)).toBe("EUR")
        expect(legacy.pricing?.metered).toBeUndefined()
        expect(legacy.pricing?.strategy?.flat?.prices?.outputPrice).toBe(2)
    })

    it.each([
        ["shared", "shared"],
        ["old-plan-only", "go-default"],
    ])("resolves %s at the destination when switching a saved plan", (modelId, expected) => {
        const old = ApiProfile.create({ provider: "opencode", id: "choice", modelId })
        const next = ApiProfile.create({ ...old, opencode: { mode: OpenCodeMode.OPEN_CODE_MODE_GO } })
        vi.spyOn(registry, "getProviderCatalog").mockImplementation((key) =>
            key === "opencode-go"
                ? {
                      provider: "opencode",
                      providerName: "OpenCode",
                      billingMode: "go",
                      models: { shared: { id: "shared" }, "go-default": { id: "go-default" } },
                      defaultModelId: "go-default",
                  }
                : undefined,
        )
        applyModelSelection(old, next)
        expect(next.modelId).toBe(expected)
        expect(next.modelInfo?.id).toBe(expected)
        expect(old.modelId).toBe(modelId)
    })
})
