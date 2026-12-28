import { normalizeApiProfile, serializeApiProfilesForStorage } from "@core/controller/file/getApiProfiles"
import { mockFetchForTesting } from "@shared/net"
import { ApiProfile } from "@shared/proto/dline/profile"
import { describe, expect, it } from "vitest"
import { buildApiHandlerFromProfile } from "../../index"

/** Exercise the actual SDK serializers without contacting a running local model. */
async function send(profile: ApiProfile) {
    const stored = serializeApiProfilesForStorage([normalizeApiProfile(ApiProfile.toJSON(profile))])[0]
    const reopened = normalizeApiProfile(stored)
    const handler = buildApiHandlerFromProfile({}, "act", reopened)
    const requests: { url: string; body: Record<string, unknown> }[] = []
    await mockFetchForTesting(
        async (url, init) => {
            requests.push({ url: String(url), body: JSON.parse(String(init?.body)) })
            if (profile.provider === "ollama") {
                return new Response('{"done":true,"message":{"role":"assistant","content":"ok"}}\n', {
                    headers: { "content-type": "application/x-ndjson" },
                })
            }
            return new Response("data: [DONE]\n\n", { headers: { "content-type": "text/event-stream" } })
        },
        async () => {
            for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "Hello" }])) {
                // Consume both SDK streams while the shared transport is isolated.
            }
        },
    )
    expect(requests).toHaveLength(1)
    expect(requests[0].body.model).toBe("local-model")
    expect(serializeApiProfilesForStorage([reopened])[0]).toEqual(stored)
    return { ...requests[0], limits: handler.getModel().info.capabilities }
}

const local = { id: "local", modelId: "local-model", name: "Local", enabled: true }

describe("local Profile limits after reopening", () => {
    it.each([
        { legacy: "", output: undefined, window: 32_768 },
        { legacy: "65536", output: undefined, window: 65_536 },
        { legacy: "", output: 1024, window: 32_768 },
        { legacy: "4096", context: 48_000, output: 512, window: 48_000 },
    ])("sends separate Ollama options for $legacy / $output", async ({ legacy, context, output, window }) => {
        const profile = ApiProfile.create({
            ...local,
            provider: "ollama",
            ollama: { ollamaApiOptionsCtxNum: legacy, capabilities: { contextWindow: context, maxTokens: output } },
        })
        const { url, body, limits } = await send(profile)
        expect(url).toBe("http://127.0.0.1:11434/api/chat")
        expect(body.options).toEqual({ num_ctx: window, ...(output ? { num_predict: output } : {}) })
        expect(limits?.contextWindow).toBe(window)
        expect(limits?.maxTokens).toBe(output)
    })

    it.each([
        { legacy: "", output: undefined, window: undefined },
        { legacy: "65536", output: undefined, window: 65_536 },
        { legacy: "", output: 1024, window: undefined },
        { legacy: "4096", context: 48_000, output: 512, window: 48_000 },
    ])("does not send the LM Studio context as a generation limit for $legacy / $output", async ({
        legacy,
        context,
        output,
        window,
    }) => {
        const profile = ApiProfile.create({
            ...local,
            provider: "lmstudio",
            lmstudio: { lmStudioNumCtx: legacy, capabilities: { contextWindow: context, maxTokens: output } },
        })
        const { url, body, limits } = await send(profile)
        expect(url).toBe("http://localhost:1234/api/v0/chat/completions")
        expect(body).not.toHaveProperty("max_completion_tokens")
        expect(body).not.toHaveProperty("context_length")
        if (output) expect(body.max_tokens).toBe(output)
        else expect(body).not.toHaveProperty("max_tokens")
        expect(limits?.contextWindow).toBe(window)
        expect(limits?.maxTokens).toBe(output)
    })
})
