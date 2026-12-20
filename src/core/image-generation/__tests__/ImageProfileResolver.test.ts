import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { type ApiProfile, type ImageGenerationProfile, ImageGenerationSource } from "@shared/proto/dline/profile"
import type OpenAI from "openai"
import { describe, expect, it, vi } from "vitest"
import { OpenAIHostedImageGenerationAdapter } from "../adapters/OpenAIHostedImageGenerationAdapter"
import { ImageGenerationError, type ImageGenerationEvent } from "../contracts"
import { ImageProfileResolver, OPENAI_HOSTED_IMAGE_ADAPTER_ID } from "../ImageProfileResolver"

const modelCatalog = {
    openai: {
        "gpt-image-2": { id: "gpt-image-2", capabilities: { supportsGeneration: true, maxImages: 4 } },
    },
    "openai-codex": {
        "gpt-image-2": { id: "gpt-image-2", capabilities: { supportsGeneration: true, maxImages: 1 } },
    },
    gemini: {
        "gemini-3.1-flash-image": {
            id: "gemini-3.1-flash-image",
            capabilities: { supportsGeneration: true, maxImages: 4 },
        },
    },
}

function createResolver(apiProfiles: ApiProfile[], imageProfiles: ImageGenerationProfile[], currentProfileId?: string) {
    return new ImageProfileResolver({
        readApiProfiles: () => apiProfiles,
        readImageProfiles: () => imageProfiles,
        getCurrentProfileId: () => currentProfileId,
        getCurrentProfileName: () => undefined,
        getImageModel: (providerId, modelId) => modelCatalog[providerId as keyof typeof modelCatalog]?.[modelId as never],
        getDefaultImageModelId: (providerId) =>
            providerId === "openai" || providerId === "openai-codex" ? "gpt-image-2" : undefined,
    })
}

const currentProfile = {
    id: "current-openai",
    name: "Current OpenAI",
    provider: "openai",
    baseUrl: "https://current.example.test/v1",
    apiKey: "current-secret",
    modelId: "gpt-5",
    imageModelId: "gpt-image-2",
    imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION,
    openai: { apiFormat: ApiFormat.OPENAI_RESPONSES },
    usedFor: ["act"],
    enabled: true,
} as ApiProfile

const independentConnection = {
    id: "independent-gemini",
    name: "Independent Gemini",
    provider: "gemini",
    baseUrl: "https://images.example.test",
    apiKey: "independent-secret",
    enabled: true,
    legacyNames: [],
} as ImageGenerationProfile

describe("ImageProfileResolver", () => {
    it("keeps a migrated Azure image binding on its own resource", () => {
        const azure = {
            ...currentProfile,
            provider: "azure-openai",
            baseUrl: "https://fixture.openai.azure.com/openai",
            openai: undefined,
            azureOpenai: { apiFormat: ApiFormat.OPENAI_RESPONSES, legacyApiVersion: "2025-04-01-preview" },
        } as ApiProfile
        const binding = createResolver([azure], [], azure.id).resolve()
        expect(binding.profile).toBe(azure)
        expect(binding).toMatchObject({ adapterId: OPENAI_HOSTED_IMAGE_ADAPTER_ID, model: { id: "gpt-image-2" } })
        expect(binding.model.pricing).toBeUndefined()
    })

    it("uses the effective Responses transport declared by the gpt-5.6-sol model when raw apiFormat is absent", () => {
        const catalogBackedProfile = {
            ...currentProfile,
            modelId: "gpt-5.6-sol",
            openai: {},
            modelInfo: {
                id: "gpt-5.6-sol",
                apiFormats: [ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT],
                capabilities: { supportsTools: true },
            },
        } as ApiProfile

        expect(createResolver([catalogBackedProfile], [], catalogBackedProfile.id).hasAvailableProfile()).toBe(true)
        expect(createResolver([catalogBackedProfile], [], catalogBackedProfile.id).resolve()).toMatchObject({
            adapterId: OPENAI_HOSTED_IMAGE_ADAPTER_ID,
            profile: { modelId: "gpt-5.6-sol" },
            model: { id: "gpt-image-2" },
        })
    })

    it("uses a free-form current Responses model without replacing its custom URL or key", () => {
        const freeFormProfile = { ...currentProfile, modelId: "custom-responses-model" } as ApiProfile
        const resolved = createResolver([freeFormProfile], [], freeFormProfile.id).resolve()
        expect(resolved.profile).toBe(freeFormProfile)
        expect(resolved.profile.baseUrl).toBe("https://current.example.test/v1")
        expect(resolved.profile.apiKey).toBe("current-secret")
        expect(resolved).toMatchObject({ adapterId: OPENAI_HOSTED_IMAGE_ADAPTER_ID, model: { id: "gpt-image-2" } })
    })

    it("uses a saved, listing-only subscription model in a Responses request without borrowing capabilities", async () => {
        const imageModelId = "gpt-image-2-2026-12-01"
        const profile = { ...currentProfile, imageModelId }
        const resolved = createResolver([profile], [], profile.id).resolve()
        expect(resolved.adapterId).toBe(OPENAI_HOSTED_IMAGE_ADAPTER_ID)
        expect(resolved.model).toEqual({ id: imageModelId, capabilities: { supportsGeneration: true } })
        const create = vi.fn(async (_params: OpenAI.Responses.ResponseCreateParamsStreaming) => ({
            async *[Symbol.asyncIterator](): AsyncIterator<OpenAI.Responses.ResponseStreamEvent> {
                yield {
                    type: "response.output_item.done",
                    output_index: 0,
                    sequence_number: 1,
                    item: { type: "image_generation_call", id: "img_fixture", status: "completed", result: "aW1hZ2U=" },
                }
            },
        }))
        const adapter = new OpenAIHostedImageGenerationAdapter({
            profile: resolved.profile,
            modelId: resolved.model.id,
            client: { responses: { create } },
        })
        const events: ImageGenerationEvent[] = []
        for await (const event of adapter.generate(
            {
                requestId: "listing-only",
                profileId: profile.id,
                providerId: profile.provider,
                modelId: resolved.model.id,
                operation: "generate",
                prompt: "Paint a mountain lake",
                count: 1,
                references: [],
            },
            { signal: new AbortController().signal },
        ))
            events.push(event)
        expect(create.mock.calls[0]?.[0]).toMatchObject({
            model: profile.modelId,
            tools: [{ type: "image_generation", model: imageModelId }],
        })
        expect(events.at(-1)).toMatchObject({ type: "completed", outputs: [{ id: "img_fixture" }] })
        const direct = { ...profile, imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API }
        expect(createResolver([direct], [], direct.id).resolveAvailable()).toBeUndefined()
    })

    it("uses only the explicitly bound independent Image Profile connection", () => {
        const profile = {
            ...currentProfile,
            imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT,
            imageProfileId: independentConnection.id,
            imageModelId: "gemini-3.1-flash-image",
        } as ApiProfile
        const resolved = createResolver([profile], [independentConnection], profile.id).resolve()
        expect(resolved.profile).toMatchObject({
            id: independentConnection.id,
            provider: "gemini",
            baseUrl: "https://images.example.test",
            apiKey: "independent-secret",
        })
    })

    it("rejects the subscription alias for an Independent OpenAI Images connection", () => {
        const independentOpenAI = {
            ...independentConnection,
            id: "independent-openai",
            name: "Independent OpenAI",
            provider: "openai",
        } as ImageGenerationProfile
        const profile = {
            ...currentProfile,
            imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT,
            imageProfileId: independentOpenAI.id,
            imageModelId: "gpt-image-2-sub",
        } as ApiProfile

        expect(() => createResolver([profile], [independentOpenAI], profile.id).resolve()).toThrow(
            /only available with GPT Subscription/,
        )
    })

    it("routes GPT API through the existing OpenAI Images adapter", () => {
        const profile = {
            ...currentProfile,
            imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API,
            openai: { apiFormat: ApiFormat.OPENAI_CHAT },
        } as ApiProfile

        expect(createResolver([profile], [], profile.id).resolve()).toMatchObject({
            profile,
            source: ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_API,
            adapterId: "openai",
            model: { id: "gpt-image-2" },
        })
    })

    it("routes OpenAI Codex GPT Subscription through the OAuth-backed hosted adapter", () => {
        const profile = {
            ...currentProfile,
            id: "codex-profile",
            name: "Codex Profile",
            provider: "openai-codex",
            openai: undefined,
        } as ApiProfile

        expect(createResolver([profile], [], profile.id).resolve()).toMatchObject({
            profile,
            source: ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION,
            adapterId: "openai-codex",
            model: { id: "gpt-image-2" },
        })
    })

    it("routes OpenAI Codex Hosted through the same OAuth-backed provider adapter with the default real image model", () => {
        const profile = {
            ...currentProfile,
            id: "codex-hosted-profile",
            name: "Codex Hosted Profile",
            provider: "openai-codex",
            imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED,
            imageModelId: undefined,
            openai: undefined,
        } as ApiProfile

        expect(createResolver([profile], [], profile.id).resolve()).toMatchObject({
            profile,
            source: ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED,
            adapterId: "openai-codex",
            model: { id: "gpt-image-2" },
        })
    })

    it("routes OpenAI Hosted through the dedicated Responses adapter without a local image model binding", () => {
        const profile = {
            ...currentProfile,
            modelId: "gpt-5",
            imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED,
            imageModelId: undefined,
            openai: { apiFormat: ApiFormat.OPENAI_RESPONSES },
        } as ApiProfile

        const resolved = createResolver([profile], [], profile.id).resolve()

        expect(resolved).toMatchObject({
            profile,
            source: ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED,
            adapterId: OPENAI_HOSTED_IMAGE_ADAPTER_ID,
            model: { id: "gpt-image-2" },
        })
    })

    it("fails closed when the current API Profile selects None", () => {
        const profile = {
            ...currentProfile,
            imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_UNSPECIFIED,
            imageModelId: undefined,
        } as ApiProfile
        const resolver = createResolver([profile], [], profile.id)

        expect(() => resolver.resolve()).toThrow(/disabled for the current API Profile/)
        expect(resolver.hasAvailableProfile()).toBe(false)
    })

    it("does not fall back to another API or independent profile", () => {
        const invalid = {
            ...currentProfile,
            id: "invalid-current",
            name: "Invalid Current",
            imageModelId: "missing-image-model",
        } as ApiProfile
        expect(() => createResolver([invalid, currentProfile], [independentConnection], invalid.id).resolve()).toThrow(
            /selected image model is unavailable/,
        )
        expect(() => createResolver([currentProfile], [], undefined).resolve()).toThrow(/current API Profile is not configured/)
    })

    it("rejects a tool selector that does not match the configured source binding", () => {
        try {
            createResolver([currentProfile], [], currentProfile.id).resolve("another-profile")
            throw new Error("Expected profile resolution to fail")
        } catch (error) {
            expect(error).toBeInstanceOf(ImageGenerationError)
            expect((error as ImageGenerationError).code).toBe("invalid_request")
        }
    })

    it("exposes the same fail-closed predicate used by prompt gating", () => {
        expect(createResolver([currentProfile], [], currentProfile.id).hasAvailableProfile()).toBe(true)
        expect(createResolver([currentProfile], [], undefined).hasAvailableProfile()).toBe(false)
    })
})
