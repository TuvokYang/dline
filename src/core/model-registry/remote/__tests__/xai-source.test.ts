import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import { describe, expect, it } from "vitest"
import { mockFetchForTesting } from "@/shared/net"
import type { ProviderRemoteContext } from "../model-source"
import { getModelSource } from "../vendors"
import { XaiModelSource } from "../vendors/xai"

function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}

function listing(...entries: Array<Record<string, unknown>>): unknown {
    return {
        object: "list",
        data: entries.map((entry) => ({ object: "model", owned_by: "xai", aliases: [], ...entry })),
    }
}

async function fetchModels(
    source: XaiModelSource,
    context: Partial<ProviderRemoteContext>,
    body: unknown = listing({ id: "grok-4.7" }),
) {
    return mockFetchForTesting(
        async () => jsonResponse(body),
        async () => source.fetchModels(context as ProviderRemoteContext),
    )
}

async function captureRequest(
    source: XaiModelSource,
    context: Partial<ProviderRemoteContext>,
    body: unknown = listing({ id: "grok-4.7" }),
): Promise<{ url: string; headers: Headers }> {
    const requests: Array<{ url: string; headers: Headers }> = []
    await mockFetchForTesting(
        async (input: RequestInfo | URL, init?: RequestInit) => {
            requests.push({ url: String(input), headers: new Headers(init?.headers) })
            return jsonResponse(body)
        },
        async () => {
            await source.fetchModels(context as ProviderRemoteContext)
        },
    )
    expect(requests).toHaveLength(1)
    return requests[0]
}

describe("XaiModelSource", () => {
    it("registers under xai in the remote vendor registry", () => {
        expect(getModelSource("xai")).toBeInstanceOf(XaiModelSource)
    })

    it("lists models from the default xAI endpoint with bearer authentication", async () => {
        const request = await captureRequest(new XaiModelSource(), { apiKey: "xai-secret" })

        expect(request.url).toBe("https://api.x.ai/v1/models")
        expect(request.headers.get("authorization")).toBe("Bearer xai-secret")
    })

    it("respects a custom or regional base URL without duplicating /v1", async () => {
        const request = await captureRequest(new XaiModelSource(), {
            apiKey: "xai-secret",
            baseUrl: "https://us.api.grok.com/v1",
        })

        expect(request.url).toBe("https://us.api.grok.com/v1/models")
    })

    it("parses context length, reasoning efforts and banded USD-cent-per-100M prices", async () => {
        const source = new XaiModelSource()
        const models = await fetchModels(
            source,
            { apiKey: "xai-secret" },
            listing({
                id: "grok-4.7",
                context_length: 500_000,
                prompt_text_token_price: 20_000,
                cached_prompt_text_token_price: 5_000,
                prompt_image_token_price: 20_000,
                completion_text_token_price: 60_000,
                prompt_text_token_price_long_context: 40_000,
                cached_prompt_text_token_price_long_context: 10_000,
                completion_text_token_price_long_context: 120_000,
                long_context_threshold: 200_000,
                capabilities: {
                    reasoning_effort: ["low", "medium", "high", "xhigh"],
                    default_reasoning_effort: "high",
                },
            }),
        )

        const info = models["grok-4.7"]
        expect(info.name).toBe("Grok 4.7")
        expect(info.apiFormats).toEqual([ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT])
        expect(info.capabilities).toMatchObject({
            contextWindow: 500_000,
            maxTokens: 128_000,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: {
                supported: true,
                mode: "effort",
                effortLevels: ["low", "medium", "high", "xhigh"],
                defaultEffort: "high",
                defaultEnabled: true,
                canDisable: false,
            },
        })
        expect(info.pricing).toEqual({
            currency: "USD",
            strategy: {
                contextWindow: {
                    bands: [
                        {
                            maxInputTokens: 200_000,
                            prices: {
                                inputPrice: 2,
                                outputPrice: 6,
                                cacheWritePrice: undefined,
                                cacheReadPrice: 0.5,
                                thinkingOutputPrice: undefined,
                            },
                        },
                        {
                            maxInputTokens: undefined,
                            prices: {
                                inputPrice: 4,
                                outputPrice: 12,
                                cacheWritePrice: undefined,
                                cacheReadPrice: 1,
                                thinkingOutputPrice: undefined,
                            },
                        },
                    ],
                },
            },
        })
    })

    it("marks reasoning as disableable when the listing includes effort 'none'", async () => {
        const source = new XaiModelSource()
        const models = await fetchModels(
            source,
            { apiKey: "xai-secret" },
            listing({
                id: "grok-4.3",
                context_length: 1_000_000,
                prompt_text_token_price: 12_500,
                cached_prompt_text_token_price: 2_000,
                completion_text_token_price: 25_000,
                capabilities: {
                    reasoning_effort: ["none", "low", "medium", "high", "xhigh"],
                    default_reasoning_effort: "low",
                },
            }),
        )

        expect(models["grok-4.3"].capabilities?.thinking).toEqual({
            supported: true,
            mode: "effort",
            effortLevels: ["none", "low", "medium", "high", "xhigh"],
            defaultEffort: "low",
            defaultEnabled: true,
            canDisable: true,
        })
        expect(models["grok-4.3"].pricing?.strategy?.flat?.prices).toMatchObject({
            inputPrice: 1.25,
            outputPrice: 2.5,
            cacheReadPrice: 0.2,
        })
    })

    it("filters out image, video and voice models from the chat picker", async () => {
        const source = new XaiModelSource()
        const models = await fetchModels(
            source,
            { apiKey: "xai-secret" },
            listing(
                { id: "grok-4.7", context_length: 500_000 },
                { id: "grok-imagine-image-2.0", image_price: 600_000_000 },
                { id: "grok-imagine-video-1.5", output_modalities: ["video"] },
                { id: "grok-voice-3.0", output_modalities: ["audio"] },
                { id: "grok-tts", output_modalities: ["audio"] },
                { id: "custom-image-model", pricing: [{ quality: "medium", resolution: "1k", price_per_image: 400_000_000 }] },
            ),
        )

        expect(Object.keys(models)).toEqual(["grok-4.7"])
    })

    it("inherits missing catalog metadata for versioned aliases while letting live fields win", async () => {
        const source = new XaiModelSource()
        const models = await fetchModels(
            source,
            { apiKey: "xai-secret" },
            listing({
                id: "grok-4.7-2026-10-01",
                context_length: 750_000,
            }),
        )

        const info = models["grok-4.7-2026-10-01"]
        expect(info.capabilities?.contextWindow).toBe(750_000)
        expect(info.capabilities?.maxTokens).toBe(128_000)
        expect(info.capabilities?.supportsTools).toBe(true)
        expect(info.capabilities?.thinking?.effortLevels).toEqual(["low", "medium", "high", "xhigh"])
        expect(info.apiFormats).toEqual([ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT])
    })

    it("does not invent capabilities or infer cache/image flags from zero prices on unknown models", async () => {
        const source = new XaiModelSource()
        const models = await fetchModels(
            source,
            { apiKey: "xai-secret" },
            listing({
                id: "grok-future-preview",
                context_length: 256_000,
                prompt_text_token_price: 10_000,
                cached_prompt_text_token_price: 0,
                prompt_image_token_price: 0,
                completion_text_token_price: 30_000,
            }),
        )

        const info = models["grok-future-preview"]
        expect(info.capabilities?.contextWindow).toBe(256_000)
        expect(info.capabilities?.maxTokens).toBeUndefined()
        expect(info.capabilities?.supportsImages).toBeUndefined()
        expect(info.capabilities?.supportsPromptCache).toBeUndefined()
        expect(info.capabilities?.supportsTools).toBeUndefined()
        expect(info.capabilities?.thinking).toBeUndefined()
        expect(info.pricing?.strategy?.flat?.prices).toMatchObject({
            inputPrice: 1,
            outputPrice: 3,
            cacheReadPrice: 0,
        })
    })

    it("skips the network call when no API key is present and propagates HTTP failures", async () => {
        const source = new XaiModelSource()
        let calls = 0
        const empty = await mockFetchForTesting(
            async () => {
                calls++
                return jsonResponse(listing({ id: "grok-4.7" }))
            },
            async () => source.fetchModels({}),
        )
        expect(calls).toBe(0)
        expect(empty).toEqual({})

        await expect(
            mockFetchForTesting(
                async () => new Response("unauthorized", { status: 401 }),
                async () => source.fetchModels({ apiKey: "bad-key" }),
            ),
        ).rejects.toThrow(/401/)
    })
})
