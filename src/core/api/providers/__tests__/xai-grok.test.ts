import { getModelSource } from "@core/model-registry/remote/vendors"
import { XaiGrokModelSource } from "@core/model-registry/remote/vendors/xai-grok"
import { XAI_GROK_CLI_VERSION_FLOOR, type XaiGrokRuntimeConfig } from "@integrations/xai-grok/runtime-config"
import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import type OpenAI from "openai"
import { afterEach, describe, expect, it, vi } from "vitest"
import { mockFetchForTesting } from "@/shared/net"
import { buildApiHandlerFromProfile } from "../../index"
import type { ApiStreamUsageChunk } from "../../transform/stream"
import { XaiGrokHandler } from "../xai-grok"

function createStream(data: readonly unknown[] = []) {
    return {
        async *[Symbol.asyncIterator]() {
            yield* data
        },
    }
}

const TEST_RUNTIME_CONFIG: XaiGrokRuntimeConfig = {
    apiBaseUrl: "https://cli-chat-proxy.grok.com/v1",
    billingWeeklyUrl: "https://cli-chat-proxy.grok.com/v1/billing?format=credits",
    billingMonthlyUrl: "https://cli-chat-proxy.grok.com/v1/billing",
    settingsUrl: "https://cli-chat-proxy.grok.com/v1/settings",
    cliVersion: XAI_GROK_CLI_VERSION_FLOOR,
    userAgent: "Dline/0.17.0",
}

function makeGrokProfile(overrides: Partial<ApiProfile> = {}) {
    return ApiProfile.create({
        id: "grok-sub-1",
        provider: "xai-grok",
        modelId: "grok-4.7",
        xaiGrok: BaseProviderConfig.create({
            apiFormat: ApiFormat.OPENAI_RESPONSES,
        }),
        ...overrides,
    })
}

afterEach(() => {
    vi.restoreAllMocks()
})

describe("XaiGrokHandler", () => {
    it("is created by buildApiHandlerFromProfile for provider xai-grok", () => {
        const handler = buildApiHandlerFromProfile({ ulid: "u1" }, "act", makeGrokProfile())
        expect(handler.getProviderId?.()).toBe("xai-grok")
        expect(handler.getSelectedApiFormat?.()).toBe(ApiFormat.OPENAI_RESPONSES)
        expect(handler.supportsServerTool?.(ServerTool.WEB_SEARCH)).toBe(true)
        expect(handler.supportsAccountUsagePolling).toBe(true)
    })

    it("sends cli-chat-proxy headers and omits per-task USD cost on subscription Responses streams", async () => {
        const capturedClientOpts: Array<Record<string, unknown>> = []
        const responsesCreate = vi.fn().mockResolvedValue(
            createStream([
                { type: "response.output_text.delta", item_id: "msg_1", delta: "hello" },
                {
                    type: "response.completed",
                    response: {
                        id: "resp_sub_1",
                        status: "completed",
                        usage: {
                            input_tokens: 500,
                            input_tokens_details: { cached_tokens: 100 },
                            output_tokens: 80,
                            output_tokens_details: { reasoning_tokens: 20 },
                            total_tokens: 580,
                            cost_in_usd_ticks: 99_000_000,
                        },
                    },
                },
            ]),
        )

        const handler = new XaiGrokHandler(
            { profile: makeGrokProfile(), mode: "act", ulid: "task-sub" },
            {
                runtimeConfig: TEST_RUNTIME_CONFIG,
                oauthManager: {
                    getCredentialContext: async () => ({
                        accessToken: "oauth-token-1",
                        accountId: "user-99",
                        expires: Date.now() + 3_600_000,
                    }),
                    forceRefreshCredentialContext: async () => null,
                    subscribeToRuntimeMutations: () => () => undefined,
                },
                createClient: ((opts: Record<string, unknown>) => {
                    capturedClientOpts.push(opts)
                    return {
                        responses: { create: responsesCreate },
                        chat: { completions: { create: vi.fn() } },
                    } as unknown as OpenAI
                }) as typeof import("@/shared/net").createOpenAIClient,
            },
        )

        const usageChunks: ApiStreamUsageChunk[] = []
        for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }], undefined, {
            serverTools: [ServerTool.WEB_SEARCH],
        })) {
            if (chunk.type === "usage") usageChunks.push(chunk)
        }

        const request = responsesCreate.mock.calls[0]?.[0]
        expect(request.tools).toEqual([{ type: "web_search" }])
        expect(request.include).toEqual(["reasoning.encrypted_content"])

        expect(capturedClientOpts).toHaveLength(1)
        expect(capturedClientOpts[0]).toMatchObject({
            baseURL: "https://cli-chat-proxy.grok.com/v1",
            apiKey: "oauth-token-1",
            defaultHeaders: {
                "User-Agent": "Dline/0.17.0",
                "X-XAI-Token-Auth": "xai-grok-cli",
                "x-grok-client-version": XAI_GROK_CLI_VERSION_FLOOR,
                "x-grok-client-identifier": "grok-pager",
                "x-grok-client-mode": "interactive",
                "x-authenticateresponse": "authenticate-response",
                "x-userid": "user-99",
            },
        })

        const usageChunk = usageChunks[0]
        expect(usageChunk).toMatchObject({
            type: "usage",
            inputTokens: 400,
            cacheReadTokens: 100,
            outputTokens: 80,
            thoughtsTokenCount: 20,
        })
        expect(usageChunk?.totalCost).toBeUndefined()
        expect(usageChunk?.currency).toBeUndefined()
    })

    it("refreshes the OAuth token once on 401 before first chunk and retries cleanly", async () => {
        const tokensUsed: string[] = []
        const responsesCreate = vi
            .fn()
            .mockRejectedValueOnce(Object.assign(new Error("Unauthorized"), { status: 401 }))
            .mockResolvedValueOnce(createStream([{ type: "response.output_text.delta", item_id: "msg_2", delta: "recovered" }]))
        const forceRefresh = vi.fn(async () => ({
            accessToken: "oauth-token-fresh",
            accountId: "user-99",
            expires: Date.now() + 3_600_000,
        }))

        const handler = new XaiGrokHandler(
            { profile: makeGrokProfile(), mode: "act" },
            {
                runtimeConfig: TEST_RUNTIME_CONFIG,
                oauthManager: {
                    getCredentialContext: async () => ({
                        accessToken: "oauth-token-stale",
                        accountId: "user-99",
                        expires: Date.now() + 3_600_000,
                    }),
                    forceRefreshCredentialContext: forceRefresh,
                    subscribeToRuntimeMutations: () => () => undefined,
                },
                createClient: ((opts: { apiKey?: string }) => {
                    tokensUsed.push(String(opts.apiKey))
                    return {
                        responses: { create: responsesCreate },
                        chat: { completions: { create: vi.fn() } },
                    } as unknown as OpenAI
                }) as typeof import("@/shared/net").createOpenAIClient,
            },
        )

        const texts: string[] = []
        for await (const chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
            if (chunk.type === "text") texts.push(chunk.text)
        }

        expect(forceRefresh).toHaveBeenCalledTimes(1)
        expect(tokensUsed).toEqual(["oauth-token-stale", "oauth-token-fresh"])
        expect(texts).toEqual(["recovered"])
    })

    it("maps HTTP 426 upgrade required and recognizes exhausted subscription quotas behind 429", async () => {
        const getUsage = vi.fn().mockResolvedValue({
            planType: "SuperGrok",
            windows: [
                {
                    type: "weekly" as const,
                    label: "7 day",
                    shortLabel: "7d",
                    usedPercent: 100,
                    windowSeconds: 7 * 24 * 60 * 60,
                    resetAt: "2026-12-31T00:00:00.000Z",
                },
            ],
            limitReached: true,
            allowed: false,
        })
        const handler = new XaiGrokHandler(
            { profile: makeGrokProfile(), mode: "act" },
            {
                runtimeConfig: TEST_RUNTIME_CONFIG,
                usageClient: { getUsage },
            },
        )

        const parsed426 = handler.parseError({ status: 426, message: "" }, "grok-4.7")
        expect(parsed426._error.status).toBe(426)
        expect(parsed426._error.code).toBe("upgrade_required")
        expect(parsed426.message).toContain("XAI_GROK_CLI_VERSION")

        const exhausted = await handler.recognizeUsageLimit(Object.assign(new Error("Rate limited"), { status: 429 }))
        expect(exhausted).toMatchObject({
            quotaType: "weekly",
            label: "7 day",
            resetAt: "2026-12-31T00:00:00.000Z",
        })

        getUsage.mockResolvedValueOnce({
            planType: "SuperGrok",
            windows: [{ type: "weekly" as const, label: "7 day", usedPercent: 40, windowSeconds: 604_800 }],
            limitReached: false,
            allowed: true,
        })
        const throttledOnly = await handler.recognizeUsageLimit(Object.assign(new Error("Rate limited"), { status: 429 }))
        expect(throttledOnly).toBeUndefined()
    })
})

describe("XaiGrokModelSource", () => {
    it("registers under xai-grok, sends proxy headers with 401 refresh retry, and strips pay-as-you-go pricing", async () => {
        expect(getModelSource("xai-grok")).toBeInstanceOf(XaiGrokModelSource)

        let token = "stale-token"
        const forceRefresh = vi.fn(async () => {
            token = "fresh-token"
            return {
                accessToken: token,
                accountId: "user-77",
                expires: Date.now() + 3_600_000,
            }
        })
        const source = new XaiGrokModelSource({
            runtimeConfig: TEST_RUNTIME_CONFIG,
            credentialProvider: {
                getCredentialContext: async () => ({
                    accessToken: token,
                    accountId: "user-77",
                    expires: Date.now() + 3_600_000,
                }),
                forceRefreshCredentialContext: forceRefresh,
            },
        })

        const seenUrls: string[] = []
        const seenAuth: Array<string | null> = []
        const models = await mockFetchForTesting(
            async (input: RequestInfo | URL, init?: RequestInit) => {
                seenUrls.push(String(input))
                const headers = new Headers(init?.headers)
                seenAuth.push(headers.get("authorization"))
                if (headers.get("authorization") === "Bearer stale-token") {
                    return new Response("unauthorized", { status: 401 })
                }
                expect(headers.get("x-xai-token-auth")).toBe("xai-grok-cli")
                expect(headers.get("x-userid")).toBe("user-77")
                return Response.json({
                    object: "list",
                    data: [
                        {
                            id: "grok-4.7",
                            context_length: 500_000,
                            prompt_text_token_price: 20_000,
                            completion_text_token_price: 60_000,
                            capabilities: {
                                reasoning_effort: ["low", "medium", "high", "xhigh"],
                                default_reasoning_effort: "high",
                            },
                        },
                    ],
                })
            },
            () =>
                source.fetchModels({
                    profileId: "grok-sub-1",
                    // Custom baseUrl must be ignored so OAuth Bearer tokens never leak off cli-chat-proxy.
                    baseUrl: "https://untrusted.example/v1",
                }),
        )

        expect(forceRefresh).toHaveBeenCalledTimes(1)
        expect(seenUrls).toEqual(["https://cli-chat-proxy.grok.com/v1/models", "https://cli-chat-proxy.grok.com/v1/models"])
        expect(seenAuth).toEqual(["Bearer stale-token", "Bearer fresh-token"])
        expect(models["grok-4.7"].capabilities?.contextWindow).toBe(500_000)
        expect(models["grok-4.7"].pricing).toBeUndefined()
    })

    it("lets subscription listing context_length override local seed and falls back to seed when omitted", async () => {
        const source = new XaiGrokModelSource({
            runtimeConfig: TEST_RUNTIME_CONFIG,
            credentialProvider: {
                getCredentialContext: async () => ({
                    accessToken: "fresh-token",
                    accountId: "user-77",
                    expires: Date.now() + 3_600_000,
                }),
                forceRefreshCredentialContext: async () => null,
            },
        })

        const models = await mockFetchForTesting(
            async () =>
                Response.json({
                    object: "list",
                    data: [{ id: "grok-4.7", context_length: 256_000 }, { id: "grok-4.6" }],
                }),
            () => source.fetchModels({ profileId: "grok-sub-1" }),
        )

        expect(models["grok-4.7"].capabilities?.contextWindow).toBe(256_000)
        expect(models["grok-4.6"].capabilities?.contextWindow).toBe(500_000)
    })
})
