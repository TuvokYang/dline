import { mockFetchForTesting } from "@shared/net"
import { ApiProfile } from "@shared/proto/dline/profile"
import { describe, expect, it } from "vitest"
import { MistralHandler } from "../mistral"

function profile(overrides: Record<string, unknown> = {}) {
    return ApiProfile.create({
        id: "mistral-profile",
        provider: "mistral",
        apiKey: "mistral-key",
        modelId: "mistral-large-2512",
        ...overrides,
    } as Parameters<typeof ApiProfile.create>[0])
}

function sse(...payloads: string[]) {
    return new Response(payloads.map((payload) => `data: ${payload}\n\n`).join(""), {
        headers: { "content-type": "text/event-stream" },
    })
}

async function readChunks(handler: MistralHandler) {
    const chunks = []
    for await (const chunk of handler.createMessage("System prompt", [{ role: "user", content: "Hello" }])) {
        chunks.push(chunk)
    }
    return chunks
}

describe("MistralHandler", () => {
    it("streams text, usage and the request the API accepts", async () => {
        const requests: Array<{ url: string; init?: RequestInit }> = []
        const transport: typeof globalThis.fetch = async (url, init) => {
            requests.push({ url: String(url), init })
            return sse(
                '{"choices":[{"delta":{"content":"Hel"}}]}',
                '{"choices":[{"delta":{"content":[{"type":"text","text":"lo"}]}}]}',
                '{"choices":[{"delta":{}}],"usage":{"prompt_tokens":10,"completion_tokens":4}}',
                "[DONE]",
            )
        }

        const chunks = await mockFetchForTesting(transport, () => readChunks(new MistralHandler({ profile: profile() } as never)))

        expect(chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.text)).toEqual(["Hel", "lo"])
        const usage = chunks.find((chunk) => chunk.type === "usage")
        expect(usage).toMatchObject({ inputTokens: 10, outputTokens: 4 })

        expect(requests).toHaveLength(1)
        expect(requests[0].url).toBe("https://api.mistral.ai/v1/chat/completions")
        expect(requests[0].init?.method).toBe("POST")
        const headers = new Headers(requests[0].init?.headers)
        expect(headers.get("authorization")).toBe("Bearer mistral-key")
        expect(headers.get("content-type")).toBe("application/json")
        const body = JSON.parse(String(requests[0].init?.body))
        expect(body).toMatchObject({ model: "mistral-large-2512", stream: true, temperature: 0 })
        expect(body.messages).toEqual([
            { role: "system", content: "System prompt" },
            { role: "user", content: "Hello" },
        ])
    })

    it("yields Mistral's complete tool call as one snapshot and honors a custom base URL", async () => {
        const transport: typeof globalThis.fetch = async (url) => {
            expect(String(url)).toBe("https://proxy.example/mistral/v1/chat/completions")
            return sse(
                '{"choices":[{"delta":{"tool_calls":[{"id":"call_1","function":{"name":"read_file","arguments":"{\\"path\\":\\"a.ts\\"}"}}]}}]}',
                "[DONE]",
            )
        }

        const chunks = await mockFetchForTesting(transport, () =>
            readChunks(new MistralHandler({ profile: profile({ baseUrl: "https://proxy.example/mistral/v1/" }) } as never)),
        )

        expect(chunks).toEqual([
            {
                type: "tool_calls",
                function_id: "call_1",
                argumentsMode: "snapshot",
                tool_call: { function: { name: "read_file", arguments: '{"path":"a.ts"}' } },
            },
        ])
    })

    it("reports an HTTP failure without exposing the API key", async () => {
        const transport: typeof globalThis.fetch = async () =>
            new Response("invalid api key", { status: 401, statusText: "Unauthorized" })
        const handler = new MistralHandler({ profile: profile() } as never)

        const failure = await mockFetchForTesting(transport, async () => {
            try {
                await readChunks(handler)
                return undefined
            } catch (error) {
                return error instanceof Error ? error.message : String(error)
            }
        })

        expect(failure).toContain("Mistral API error: 401 Unauthorized")
        expect(failure).not.toContain("mistral-key")
    })
})
