import { buildApiHandlerFromProfile } from "@core/api"
import { normalizeApiProfile, serializeApiProfilesForStorage } from "@core/controller/file/getApiProfiles"
import { mockFetchForTesting } from "@shared/net"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { describe, expect, it, vi } from "vitest"
import { createAzureOpenAiClient } from "../azure-openai-client"

function legacyProfile(baseUrl: string, openai: Record<string, unknown> = {}) {
    return {
        id: "stored-profile",
        name: "Existing connection",
        provider: "openai",
        enabled: true,
        schemaVersion: 5,
        baseUrl,
        modelId: "deployment-name",
        usedFor: ["act"],
        openai: {
            apiFormat: "OPENAI_CHAT",
            openAiHeaders: { "x-test": "preserved" },
            ...openai,
        },
    }
}

async function sendChat(profile: ReturnType<typeof normalizeApiProfile>) {
    const handler = buildApiHandlerFromProfile({}, "act", profile)
    for await (const _chunk of handler.createMessage("System", [{ role: "user", content: "Hello" }])) {
        // Consume the entire stream so request and parsing lifetimes are covered.
    }
}

function chatStream() {
    return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
}

describe("Azure Profile upgrade and dispatch", () => {
    it("retains the identity and legacy Azure wire route after a storage round trip", async () => {
        const source = legacyProfile("https://fixture.openai.azure.com/openai", { azureApiVersion: "2025-04-01-preview" })
        const upgraded = normalizeApiProfile(source)
        const saved = serializeApiProfilesForStorage([upgraded])[0]
        const reopened = normalizeApiProfile(saved)
        expect(reopened).toMatchObject({
            id: source.id,
            modelId: source.modelId,
            provider: "azure-openai",
            schemaVersion: 6,
            usedFor: ["act"],
            openai: undefined,
        })
        expect(serializeApiProfilesForStorage([reopened])[0]).toEqual(saved)
        const transport: typeof globalThis.fetch = async (url, init) => {
            expect(String(url)).toBe(
                "https://fixture.openai.azure.com/openai/deployments/deployment-name/chat/completions?api-version=2025-04-01-preview",
            )
            expect(new Headers(init?.headers).get("api-key")).toBe("resource-key")
            expect(new Headers(init?.headers).get("x-test")).toBe("preserved")
            return chatStream()
        }
        await mockFetchForTesting(transport, () => sendChat({ ...reopened, apiKey: "resource-key" }))
    })

    it("preserves the previously implicit legacy Azure version and migrates Identity without a key", async () => {
        const upgraded = normalizeApiProfile(legacyProfile("https://fixture.openai.azure.com", { azureIdentity: true }))
        const sdk = createAzureOpenAiClient(upgraded, async () => "test-entra-token")
        await mockFetchForTesting(
            async (url, init) => {
                expect(new URL(String(url)).searchParams.get("api-version")).toBe("2024-08-01-preview")
                expect(new Headers(init?.headers).get("authorization")).toBe("Bearer test-entra-token")
                expect(new Headers(init?.headers).has("api-key")).toBe(false)
                return Response.json({})
            },
            async () => {
                await sdk.chat.completions.create({ model: upgraded.modelId, messages: [] })
            },
        )
    })

    it("clears Azure-specific values for a custom gateway and leaves its OpenAI wire route intact", async () => {
        const migrated = normalizeApiProfile(
            legacyProfile("https://fixture.openai.azure.com.example.test/v1", {
                azureIdentity: true,
                azureApiVersion: "2025-04-01-preview",
                customModelEnabled: true,
            }),
        )
        expect(migrated).toMatchObject({ provider: "openai", azureOpenai: undefined })
        const serialized = serializeApiProfilesForStorage([migrated])[0]
        expect(serialized).toMatchObject({ openai: { customModelEnabled: true, openAiHeaders: { "x-test": "preserved" } } })
        expect(JSON.stringify(serialized)).not.toMatch(/azureIdentity|azureApiVersion/)
        await mockFetchForTesting(
            async (url, init) => {
                expect(String(url)).toBe("https://fixture.openai.azure.com.example.test/v1/chat/completions")
                const headers = new Headers(init?.headers)
                expect(headers.get("authorization")).toBe("Bearer gateway-key")
                expect(headers.get("x-test")).toBe("preserved")
                expect(headers.has("api-key")).toBe(false)
                return chatStream()
            },
            () => sendChat({ ...migrated, apiKey: "gateway-key" }),
        )
    })

    it("preserves inferred Responses and the versioned SDK even if the old URL contains v1", async () => {
        const source = {
            ...legacyProfile("https://fixture.openai.azure.com/openai/v1", { apiFormat: undefined }),
            modelId: "gpt-5.4",
            apiKey: "resource-key",
        }
        const migrated = normalizeApiProfile(source)
        expect(buildApiHandlerFromProfile({}, "act", migrated).getSelectedApiFormat?.()).toBe(ApiFormat.OPENAI_RESPONSES)
        await mockFetchForTesting(
            async (url, init) => {
                expect(String(url)).toBe("https://fixture.openai.azure.com/openai/v1/responses?api-version=2024-08-01-preview")
                expect(new Headers(init?.headers).get("api-key")).toBe("resource-key")
                return Response.json({})
            },
            async () => {
                await createAzureOpenAiClient(migrated).responses.create({ model: migrated.modelId, input: "Hello" })
            },
        )
    })

    it("retains a legacy Entra profile whose official endpoint is supplied by the host environment", async () => {
        const upgraded = normalizeApiProfile({
            ...legacyProfile("", { azureIdentity: true, azureApiVersion: "2025-04-01-preview" }),
            baseUrl: undefined,
        })
        expect(upgraded.provider).toBe("azure-openai")
        expect(upgraded.baseUrl).toBeUndefined()
        vi.stubEnv("AZURE_OPENAI_ENDPOINT", "https://fixture.openai.azure.com")
        try {
            await mockFetchForTesting(
                async (url, init) => {
                    expect(String(url)).toBe(
                        "https://fixture.openai.azure.com/openai/deployments/deployment-name/chat/completions?api-version=2025-04-01-preview",
                    )
                    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer env-fixture-token")
                    return Response.json({})
                },
                async () => {
                    await createAzureOpenAiClient(upgraded, async () => "env-fixture-token").chat.completions.create({
                        model: upgraded.modelId,
                        messages: [],
                    })
                },
            )
        } finally {
            vi.unstubAllEnvs()
        }
    })

    it("uses Responses v1 and does not retry at the SDK layer", async () => {
        const profile = normalizeApiProfile({
            provider: "azure-openai",
            baseUrl: "https://fixture.services.ai.azure.com",
            modelId: "company-model-alias",
            azureOpenai: { useEntraId: true },
        })
        const client = createAzureOpenAiClient(profile, async () => "v1-token")
        const fetchMock = vi.fn<typeof globalThis.fetch>(async (url, init) => {
            expect(String(url)).toBe("https://fixture.services.ai.azure.com/openai/v1/responses")
            expect(new Headers(init?.headers).get("authorization")).toBe("Bearer v1-token")
            expect(JSON.parse(String(init?.body)).model).toBe("company-model-alias")
            return Response.json({ error: { message: "Try later" } }, { status: 429 })
        })
        await mockFetchForTesting(fetchMock, async () => {
            await expect(client.responses.create({ model: profile.modelId, input: "Hello" })).rejects.toMatchObject({
                status: 429,
            })
        })
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(buildApiHandlerFromProfile({}, "act", profile).getSelectedApiFormat?.()).toBe(ApiFormat.OPENAI_RESPONSES)
    })
})
