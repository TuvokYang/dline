import { describe, expect, it } from "vitest"
import { mockFetchForTesting } from "@/shared/net"
import type { ProviderRemoteContext } from "../model-source"
import { MoonshotModelSource } from "../vendors/moonshot"

function jsonResponse(body: unknown): Response {
    return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } })
}

/** The documented listing shape: id plus optional context and modality/reasoning flags. */
function listing(...entries: Array<Record<string, unknown>>): unknown {
    return {
        object: "list",
        data: entries.map((entry) => ({ object: "model", owned_by: "moonshot", ...entry })),
    }
}

async function fetchModels(
    source: MoonshotModelSource,
    context: Partial<ProviderRemoteContext>,
    body: unknown = listing({ id: "kimi-k3.1-pro" }),
) {
    return mockFetchForTesting(
        async () => jsonResponse(body),
        async () => source.fetchModels(context as ProviderRemoteContext),
    )
}

async function captureRequest(
    source: MoonshotModelSource,
    context: Partial<ProviderRemoteContext>,
    body: unknown = listing({ id: "kimi-k3.1-pro" }),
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

describe("MoonshotModelSource", () => {
    it("lists models from the international endpoint with the API key", async () => {
        const request = await captureRequest(new MoonshotModelSource(), { apiKey: "secret-key" })

        expect(request.url).toBe("https://api.moonshot.ai/v1/models")
        expect(request.headers.get("authorization")).toBe("Bearer secret-key")
    })

    it("uses the mainland host when the profile reads the mainland catalog", async () => {
        const request = await captureRequest(new MoonshotModelSource(), {
            apiKey: "secret-key",
            catalogKey: "moonshot-cn",
        })

        expect(request.url).toBe("https://api.moonshot.cn/v1/models")
    })

    it("keeps a user-provided base url and appends only the listing path", async () => {
        const request = await captureRequest(new MoonshotModelSource(), {
            apiKey: "secret-key",
            baseUrl: "https://proxy.example.com/v1",
        })

        expect(request.url).toBe("https://proxy.example.com/v1/models")
    })

    it("fills the listing's missing fields from the declared model with the same id", async () => {
        const source = new MoonshotModelSource()

        const models = await fetchModels(source, { apiKey: "secret-key" }, listing({ id: "kimi-k3.1-pro" }))

        const info = models["kimi-k3.1-pro"]
        expect(info.name).toBe("kimi-k3.1-pro")
        expect(info.capabilities).toMatchObject({
            contextWindow: 1_048_576,
            maxTokens: 128_000,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            thinking: {
                supported: true,
                mode: "effort",
                effortLevels: ["low", "high", "max"],
                defaultEffort: "max",
                canDisable: false,
            },
        })
        expect(info.pricing).toBeUndefined()
    })

    it("falls back to the declared family member for a new id in that family", async () => {
        const source = new MoonshotModelSource()

        const models = await fetchModels(source, { apiKey: "secret-key" }, listing({ id: "kimi-k3.1-pro-preview" }))

        const capabilities = models["kimi-k3.1-pro-preview"].capabilities
        expect(capabilities?.maxTokens).toBe(128_000)
        expect(capabilities?.supportsTools).toBe(true)
        expect(capabilities?.thinking?.defaultEffort).toBe("max")
        expect(models["kimi-k3.1-pro-preview"].pricing).toBeUndefined()
    })

    it("lets each published listing field override the declared value without discarding other fallbacks", async () => {
        const source = new MoonshotModelSource()

        const models = await fetchModels(
            source,
            { apiKey: "secret-key" },
            listing({
                id: "kimi-k3.1-pro",
                context_length: 262_144,
                supports_image_in: false,
                supports_reasoning: false,
            }),
        )

        const capabilities = models["kimi-k3.1-pro"].capabilities
        expect(capabilities?.contextWindow).toBe(262_144)
        expect(capabilities?.supportsImages).toBe(false)
        expect(capabilities?.supportsReasoning).toBe(false)
        expect(capabilities?.supportsTools).toBe(true)
        expect(capabilities?.maxTokens).toBe(128_000)
    })

    it("ignores supports_video_in because Dline has no consumer for it", async () => {
        const source = new MoonshotModelSource()

        const models = await fetchModels(
            source,
            { apiKey: "secret-key" },
            listing({ id: "kimi-k3.1-pro", supports_video_in: true, supports_image_in: false }),
        )

        const capabilities = models["kimi-k3.1-pro"].capabilities
        expect(capabilities?.supportsImages).toBe(false)
        expect("supportsVideo" in (capabilities ?? {})).toBe(false)
    })

    it("does not invent capability booleans for an unknown model the listing leaves undescribed", async () => {
        const source = new MoonshotModelSource()

        const models = await fetchModels(source, { apiKey: "secret-key" }, listing({ id: "kimi-future-model" }))

        const capabilities = models["kimi-future-model"].capabilities
        expect(capabilities?.supportsTools).toBeUndefined()
        expect(capabilities?.supportsImages).toBeUndefined()
        expect(capabilities?.supportsReasoning).toBeUndefined()
        expect(capabilities?.contextWindow).toBeUndefined()
        expect(capabilities?.maxTokens).toBeUndefined()
    })

    it("skips the request entirely when no api key is available", async () => {
        const source = new MoonshotModelSource()
        let calls = 0

        const models = await mockFetchForTesting(
            async () => {
                calls++
                return jsonResponse(listing({ id: "kimi-k3.1-pro" }))
            },
            async () => source.fetchModels({}),
        )

        expect(calls).toBe(0)
        expect(models).toEqual({})
    })

    it("raises when the vendor answers with a non-success status", async () => {
        const source = new MoonshotModelSource()

        await expect(
            mockFetchForTesting(
                async () => new Response("unauthorized", { status: 401 }),
                async () => source.fetchModels({ apiKey: "bad-key" }),
            ),
        ).rejects.toThrow(/401/)
    })
})
