import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { ApiHandler, type ProviderAttemptObserver, type ProviderAttemptTerminalStatus } from "@core/api/ApiHandler"
import * as codexModels from "@core/model-registry/remote/codex-models"
import { OpenAiCodexProfileAuthRepository } from "@core/storage/secrets/OpenAiCodexProfileAuthRepository"
import { ApiFormat, type ModelCapabilities, ServerTool } from "@shared/proto/dline/models/metadata"
import { ApiProfile, ImageGenerationSource } from "@shared/proto/dline/profile"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import { OpenAiPromptCacheMode, OpenAiProviderConfig } from "@shared/proto/dline/provider/openai"
import { OpenAiCodexProviderConfig } from "@shared/proto/dline/provider/openai_codex"
import { flatMeteredPricing, readPriceSet } from "@shared/providers/pricing-shape"
import { expect } from "chai"
import OpenAI from "openai"
import should from "should"
import { afterEach, describe, it, vi } from "vitest"
import {
    OpenAiCodexOAuthStrategy,
    OpenAiCodexProfileSessionRegistry,
    openAiCodexOAuthManager,
} from "@/integrations/openai-codex/oauth"
import type { ClineAssistantToolUseBlock, ClineStorageMessage, ClineUserToolResultContentBlock } from "@/shared/messages/content"
import { mockFetchForTesting, providerFetch } from "@/shared/net"
import { OutputLimitExceededError } from "../../stream/OutputLimitExceededError"
import { openAiModels } from "../models/openai"
import { OpenAiHandler } from "../openai"
import { OpenAiCodexHandler } from "../openai-codex"

/**
 * Create an async iterable for mocked streaming responses.
 *
 * @param data Stream chunks to yield.
 * @returns Async iterable yielding provided chunks.
 */
const createAsyncIterable = (data: readonly unknown[] = []) => ({
    [Symbol.asyncIterator]: async function* () {
        yield* data
    },
})

function createProviderAttemptObserver() {
    const statuses: ProviderAttemptTerminalStatus[] = []
    let nextHandle = 0
    const observer: ProviderAttemptObserver<number> = {
        beginAttempt: () => nextHandle++,
        finishAttempt: (_handle, status) => {
            statuses.push(status)
        },
    }
    return { observer, statuses }
}

function createTransportBackedResponsesCreate() {
    return vi.fn(async (_params: OpenAI.Responses.ResponseCreateParamsStreaming, _options?: { signal?: AbortSignal }) => {
        const response = await providerFetch("https://compatible.example/v1/responses", { method: "POST" })
        const body = await response.text()
        if (!response.ok) throw Object.assign(new Error(body), { status: response.status })
        return createAsyncIterable()
    })
}

describe("OpenAiHandler", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    describe("getModel", () => {
        it("reports hosted web search unavailable for the Chat transport", () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    modelId: "chat-only-model",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })

            expect(handler.supportsServerTool(ServerTool.WEB_SEARCH)).to.equal(false)
        })
    })

    describe.each([ApiFormat.OPENAI_CHAT, ApiFormat.OPENAI_RESPONSES])("declared native reasoning %s", (apiFormat) => {
        const cases: {
            name: string
            capabilities?: ModelCapabilities
            reasoning?: ReasoningConfig
            chat?: Record<string, unknown>
            response?: Record<string, unknown>
        }[] = [
            {
                name: "missing control uses compatible effort",
                capabilities: { supportsReasoning: true },
                reasoning: { effort: "high", thinkingBudget: 1600 },
                chat: { reasoning_effort: "high" },
                response: { effort: "high", summary: "auto" },
            },
            {
                name: "nested false",
                capabilities: { thinking: { supported: false, mode: "effort", effortLevels: ["high"] } },
                reasoning: { effort: "high" },
            },
            {
                name: "coarse false",
                capabilities: { supportsReasoning: false, thinking: { supported: true, mode: "effort", effortLevels: ["high"] } },
                reasoning: { effort: "high" },
            },
            {
                name: "missing mode uses compatible effort",
                capabilities: { thinking: { supported: true, effortLevels: ["high"] } },
                reasoning: { effort: "high" },
                chat: { reasoning_effort: "high" },
                response: { effort: "high", summary: "auto" },
            },
            { name: "unknown default", capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["low"] } } },
            {
                name: "declared default",
                capabilities: {
                    thinking: {
                        supported: true,
                        mode: "effort",
                        defaultEnabled: true,
                        defaultEffort: "low",
                        effortLevels: ["low"],
                    },
                },
                chat: { reasoning_effort: "low" },
                response: { effort: "low", summary: "auto" },
            },
            {
                name: "empty list inherits level",
                capabilities: { thinking: { supported: true, mode: "effort", defaultEnabled: true, effortLevels: [] } },
                reasoning: { effort: "high" },
                response: { summary: "auto" },
            },
            {
                name: "invalid effort inherits level",
                capabilities: { thinking: { supported: true, mode: "effort", defaultEnabled: true, effortLevels: ["low"] } },
                reasoning: { effort: "high" },
                response: { summary: "auto" },
            },
            {
                name: "required stale disable",
                capabilities: { thinking: { supported: true, mode: "effort", canDisable: false, effortLevels: ["low"] } },
                reasoning: { enableThinking: false, effort: "none" },
                response: { summary: "auto" },
            },
            {
                name: "explicit disable with legal none",
                capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["none", "high"] } },
                reasoning: { enableThinking: false, effort: "high" },
                chat: { reasoning_effort: "none" },
                response: { effort: "none" },
            },
            {
                name: "no fabricated none",
                capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["high"] } },
                reasoning: { enableThinking: false },
            },
            {
                name: "legacy ultra alias",
                capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["max"] } },
                reasoning: { effort: "ultra" },
                chat: { reasoning_effort: "max" },
                response: { effort: "max", summary: "auto" },
            },
            {
                name: "declared budget caps request",
                capabilities: { thinking: { supported: true, mode: "budget", maxBudget: 1200 } },
                reasoning: { thinkingBudget: 1600, effort: "high" },
                chat: { enable_thinking: true, thinking_budget: 1200 },
            },
            {
                name: "declared positive minimum",
                capabilities: { thinking: { supported: true, mode: "budget", minBudget: 17, maxBudget: 101 } },
                reasoning: { thinkingBudget: 3 },
                chat: { enable_thinking: true, thinking_budget: 17 },
            },
            {
                name: "invalid minimum range",
                capabilities: { thinking: { supported: true, mode: "budget", minBudget: 17, maxBudget: 11 } },
                reasoning: { thinkingBudget: 30 },
            },
            {
                name: "budget mode has no invented maximum",
                capabilities: { thinking: { supported: true, mode: "budget" } },
                reasoning: { thinkingBudget: 40000 },
                chat: { enable_thinking: true, thinking_budget: 40000 },
            },
            {
                name: "budget zero disables",
                capabilities: { thinking: { supported: true, mode: "budget" } },
                reasoning: { thinkingBudget: 0 },
                chat: { enable_thinking: false },
            },
            {
                name: "negative budget",
                capabilities: { thinking: { supported: true, mode: "budget" } },
                reasoning: { thinkingBudget: -1 },
            },
            {
                name: "fractional budget",
                capabilities: { thinking: { supported: true, mode: "budget" } },
                reasoning: { thinkingBudget: 2.5 },
            },
            {
                name: "budget does not grant effort mode",
                capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["high"] } },
                reasoning: { thinkingBudget: 1600 },
            },
        ]
        it.each(cases)("encodes $name from effective metadata", async ({ capabilities, reasoning, chat, response }) => {
            const modelId = "gpt-5-misleading-private-alias"
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    modelId,
                    modelInfo: { id: modelId, capabilities },
                    openai: { apiFormat, reasoning },
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
                responses: { create },
            })
            for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
            }
            const body = create.mock.calls[0][0]
            expect(body.model).to.equal(modelId)
            expect(body.enable_thinking).to.equal(apiFormat === ApiFormat.OPENAI_CHAT ? chat?.enable_thinking : undefined)
            expect(body.thinking_budget).to.equal(apiFormat === ApiFormat.OPENAI_CHAT ? chat?.thinking_budget : undefined)
            expect(body.reasoning_effort).to.equal(apiFormat === ApiFormat.OPENAI_CHAT ? chat?.reasoning_effort : undefined)
            expect(body.reasoning).to.deep.equal(apiFormat === ApiFormat.OPENAI_RESPONSES ? response : undefined)
        })
        it("uses compatible controls rather than relabeling stale model metadata", async () => {
            const modelId = "gpt-private-alias"
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    modelId,
                    modelInfo: {
                        id: "other-model",
                        capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["max"] } },
                    },
                    openai: { apiFormat, reasoning: { effort: "high" } },
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
                responses: { create },
            })
            for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
            }
            const body = create.mock.calls[0][0]
            expect(body.model).to.equal(modelId)
            expect(body.reasoning_effort).to.equal(apiFormat === ApiFormat.OPENAI_CHAT ? "high" : undefined)
            expect(body.reasoning).to.deep.equal(
                apiFormat === ApiFormat.OPENAI_RESPONSES ? { effort: "high", summary: "auto" } : undefined,
            )
            expect(handler.getModel().info.capabilities?.thinking?.effortLevels).to.deep.equal([
                "none",
                "minimal",
                "low",
                "medium",
                "high",
                "xhigh",
                "max",
                "ultra",
            ])
        })
    })

    it.each([
        { modelId: "gpt-5.4", config: undefined, expected: { effort: "none" } },
        { modelId: "gpt-5.4", config: { enableThinking: true }, expected: { effort: "xhigh", summary: "auto" } },
        { modelId: "gpt-5.6-sol", config: { effort: "max" }, expected: { effort: "max", summary: "auto" } },
        { modelId: "gpt-6.1-sol", config: undefined, expected: { effort: "xhigh", summary: "auto" } },
        { modelId: "gpt-6.2-sol", config: undefined, expected: { effort: "xhigh", summary: "auto" } },
        { modelId: "gpt-6.2-sol", config: { effort: "high" }, expected: { effort: "high", summary: "auto" } },
        { modelId: "gpt-5.5-pro", config: { enableThinking: false }, expected: { summary: "auto" } },
        {
            modelId: "gpt-6.3-astra",
            config: { persistentDeadline: "24h" },
            expected: { experimental: { persistent: { deadline: "24h" } } },
        },
    ])("encodes the bundled $modelId default or legal preference in a real Responses request", async ({
        modelId,
        config,
        expected,
    }) => {
        const handler = new OpenAiHandler({
            profile: ApiProfile.create({
                provider: "openai",
                modelId,
                modelInfo: openAiModels[modelId],
                openai: { apiFormat: ApiFormat.OPENAI_RESPONSES, reasoning: config },
            }),
            mode: "act",
        })
        const create = vi.fn().mockResolvedValue(createAsyncIterable())
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({ responses: { create } })
        for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
        }
        expect(create.mock.calls[0][0].reasoning).to.deep.equal(expected)
    })

    it("runs persistent reasoning in the background with the hosted clock", async () => {
        const handler = new OpenAiHandler({
            profile: ApiProfile.create({
                provider: "openai",
                modelId: "gpt-6.3-astra",
                modelInfo: openAiModels["gpt-6.3-astra"],
                openai: { apiFormat: ApiFormat.OPENAI_RESPONSES, reasoning: { persistentDeadline: "24h" } },
            }),
            mode: "act",
        })
        const create = vi.fn().mockResolvedValue(createAsyncIterable())
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({ responses: { create } })
        for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
        }
        const body = create.mock.calls[0][0]
        expect(body.background).to.equal(true)
        expect(body.tools).to.deep.include({ type: "clock" })
        // The provider rejects effort alongside persistent reasoning.
        expect(body.reasoning.effort).to.equal(undefined)
    })

    it("keeps the standard effort request out of background mode", async () => {
        const handler = new OpenAiHandler({
            profile: ApiProfile.create({
                provider: "openai",
                modelId: "gpt-6.3-astra",
                modelInfo: openAiModels["gpt-6.3-astra"],
                openai: { apiFormat: ApiFormat.OPENAI_RESPONSES, reasoning: { effort: "high" } },
            }),
            mode: "act",
        })
        const create = vi.fn().mockResolvedValue(createAsyncIterable())
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({ responses: { create } })
        for await (const _chunk of handler.createMessage("system", [{ role: "user", content: "hi" }])) {
        }
        const body = create.mock.calls[0][0]
        expect(body.background).to.equal(undefined)
        expect(body.tools ?? []).to.not.deep.include({ type: "clock" })
        expect(body.reasoning).to.deep.equal({ effort: "high", summary: "auto" })
    })

    describe("createMessage", () => {
        it("disables SDK retries so Dline owns the retry policy", () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "custom-openai-compatible-model",
                }),
                mode: "act",
            })

            const client = (handler as unknown as { ensureClient: () => OpenAI }).ensureClient()

            expect(client.maxRetries).to.equal(0)
        })

        it("uses custom Profile overrides in model metadata and the Chat request", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "custom-openai-compatible-model",
                    openai: OpenAiProviderConfig.create({
                        capabilities: {
                            maxTokens: 12_345,
                            supportsPromptCache: true,
                            temperature: 0.7,
                        },
                        pricing: flatMeteredPricing(0.5, 1.5),
                    }),
                }),
                mode: "act",
            })
            const model = handler.getModel()
            expect(model.id).to.equal("custom-openai-compatible-model")
            expect(model.info.id).to.equal("custom-openai-compatible-model")
            expect(model.info.capabilities).to.include({ maxTokens: 12_345, supportsPromptCache: true, temperature: 0.7 })
            expect(readPriceSet(model.info.pricing?.strategy?.flat?.prices).inputPrice).to.equal(0.5)

            const create = vi.fn().mockResolvedValue(createAsyncIterable())

            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: {
                    completions: {
                        create,
                    },
                },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            const requestBody = create.mock.calls[0]?.[0] as Record<string, unknown> | undefined
            should(requestBody?.max_tokens).equal(12_345)
            should(requestBody?.temperature).equal(0.7)
        })

        it("uses the request-scoped compaction cap for Chat completions", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "custom-openai-compatible-model",
                    openai: OpenAiProviderConfig.create({ capabilities: { maxTokens: 12_345 } }),
                }),
                mode: "act",
                workspaceId: "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ulid: "task-compaction",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }], undefined, {
                generation: { purpose: "compaction", maxOutputTokens: 30_000 },
            } as any)) {
            }

            const requestBody = create.mock.calls[0]?.[0] as Record<string, unknown> | undefined
            const requestOptions = create.mock.calls[0]?.[1] as { headers?: Record<string, string> }
            expect(requestBody?.max_tokens).to.equal(30_000)
            expect(requestOptions.headers).to.deep.equal({
                "session-id": "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "thread-id": "task-compaction",
                "x-client-request-id": "task-compaction",
            })
        })

        it("emits a completed tool-call boundary only for compaction Chat requests", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "custom-openai-compatible-model",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(
                createAsyncIterable([
                    {
                        choices: [
                            {
                                index: 0,
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: "call_summary",
                                            type: "function",
                                            function: { name: "summarize_task", arguments: '{"context":"Completed summary"}' },
                                        },
                                    ],
                                },
                                finish_reason: null,
                            },
                        ],
                    },
                    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
                ]),
            )
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            const chunks = []
            for await (const chunk of handler.createMessage(
                "system prompt",
                [{ role: "user", content: "Summarize" }],
                undefined,
                {
                    generation: { purpose: "compaction", maxOutputTokens: 30_000 },
                },
            )) {
                chunks.push(chunk)
            }

            expect(chunks).to.have.length(2)
            expect(chunks[0]).to.deep.include({ function_id: "call_summary", tool_index: 0 })
            expect(chunks[1]).to.deep.include({ function_id: "call_summary", phase: "completed", tool_index: 0 })
        })

        it("does not add a completion chunk to ordinary Chat tool calls", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "custom-openai-compatible-model",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(
                createAsyncIterable([
                    {
                        choices: [
                            {
                                index: 0,
                                delta: {
                                    tool_calls: [
                                        {
                                            index: 0,
                                            id: "call_qna",
                                            type: "function",
                                            function: { name: "qna_respond", arguments: '{"response":"Continue"}' },
                                        },
                                    ],
                                },
                                finish_reason: null,
                            },
                        ],
                    },
                    { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
                ]),
            )
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            const chunks = []
            for await (const chunk of handler.createMessage("system prompt", [{ role: "user", content: "Continue" }])) {
                chunks.push(chunk)
            }

            expect(chunks).to.have.length(1)
            expect(chunks[0]).to.deep.include({ function_id: "call_qna", tool_index: 0 })
            expect(chunks[0]).not.to.have.property("phase")
        })

        it("throws a typed output-limit error for Chat finish_reason length", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "custom-openai-compatible-model",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi
                .fn()
                .mockResolvedValue(createAsyncIterable([{ choices: [{ delta: {}, finish_reason: "length", index: 0 }] }]))
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            let caught: unknown
            try {
                for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
                }
            } catch (error) {
                caught = error
            }

            expect(caught).to.be.instanceOf(OutputLimitExceededError)
            expect(caught).to.deep.include({ protocol: "openai_chat", reason: "length" })
        })

        it("passes explicitly enabled service tier and ultra effort to an OpenAI-compatible endpoint", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-compatible",
                    openai: OpenAiProviderConfig.create({
                        serviceTier: "priority",
                        serviceTierEnabled: true,
                        capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["ultra"] } },
                        reasoning: { enableThinking: true, effort: "ultra" },
                    }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            const requestBody = create.mock.calls[0]?.[0] as Record<string, unknown>
            expect(requestBody.service_tier).to.equal("priority")
            expect(requestBody.reasoning_effort).to.equal("ultra")
            expect(requestBody.prompt_cache_key).to.be.a("string").and.not.equal("")
            expect(requestBody.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(requestBody.messages)).not.to.contain("prompt_cache_breakpoint")
        })

        it("suppresses a configured service tier unless the Profile explicitly enables Service Tier", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-compatible",
                    openai: OpenAiProviderConfig.create({ serviceTier: "priority" }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            const requestBody = create.mock.calls[0]?.[0] as Record<string, unknown>
            expect(requestBody).not.to.have.property("service_tier")
        })

        it("adds a stable Chat cache key while suppressing explicit controls across dynamic suffixes", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            for await (const _chunk of handler.createMessage("frozen system prompt", [
                { role: "user", content: "dynamic environment A" },
            ])) {
            }
            for await (const _chunk of handler.createMessage("frozen system prompt", [
                { role: "user", content: "dynamic environment B" },
            ])) {
            }

            const firstRequest = create.mock.calls[0]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            const secondRequest = create.mock.calls[1]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            expect(firstRequest.prompt_cache_key).to.be.a("string").and.not.equal("")
            expect(secondRequest.prompt_cache_key).to.equal(firstRequest.prompt_cache_key)
            expect(firstRequest.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(firstRequest.messages)).not.to.contain("prompt_cache_breakpoint")
            expect(JSON.stringify(firstRequest.messages.at(-1))).to.contain("dynamic environment A")
            expect(JSON.stringify(secondRequest.messages.at(-1))).to.contain("dynamic environment B")
        })

        it("keeps the complete prior Chat request as an exact prefix when another turn is appended", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    baseUrl: "https://compatible.example/v1",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            const firstHistory: ClineStorageMessage[] = [
                { role: "user", content: "first user turn" },
                { role: "assistant", content: "first assistant turn" },
                { role: "user", content: "second user turn" },
            ]
            const secondHistory: ClineStorageMessage[] = [
                ...firstHistory,
                { role: "assistant", content: "second assistant turn" },
                { role: "user", content: "third user turn" },
            ]

            for await (const _chunk of handler.createMessage("frozen system prompt", firstHistory)) {
            }
            for await (const _chunk of handler.createMessage("frozen system prompt", secondHistory)) {
            }

            const firstRequest = create.mock.calls[0]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            const secondRequest = create.mock.calls[1]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            expect(JSON.stringify(firstRequest.messages)).not.to.contain("cache_control")
            expect(JSON.stringify(secondRequest.messages)).not.to.contain("cache_control")
            expect(secondRequest.prompt_cache_key).to.equal(firstRequest.prompt_cache_key)
            expect(secondRequest.messages.slice(0, firstRequest.messages.length)).to.deep.equal(firstRequest.messages)
        })

        it("retries Chat once with automatic caching when an opted-in endpoint rejects explicit controls", async () => {
            const config = OpenAiProviderConfig.create({
                apiFormat: ApiFormat.OPENAI_CHAT,
                promptCacheMode: OpenAiPromptCacheMode.OPENAI_PROMPT_CACHE_MODE_EXPLICIT,
            })
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    baseUrl: "https://compatible.example/v1",
                    modelId: "gpt-5.6-sol",
                    openai: config,
                }),
                mode: "act",
                workspaceId: "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ulid: "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            })
            const protocolError = Object.assign(new Error("prompt_cache_breakpoint is not supported on this model"), {
                status: 400,
            })
            const create = vi.fn().mockRejectedValueOnce(protocolError).mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            expect(create.mock.calls).to.have.length(2)
            const explicitRequest = create.mock.calls[0]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            const fallbackRequest = create.mock.calls[1]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            const explicitOptions = create.mock.calls[0]?.[1] as { headers?: Record<string, string> }
            const fallbackOptions = create.mock.calls[1]?.[1] as { headers?: Record<string, string> }
            expect(explicitOptions.headers).to.deep.equal({
                "session-id": "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "thread-id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
                "x-client-request-id": "01ARZ3NDEKTSV4RRFFQ69G5FAV",
            })
            expect(fallbackOptions.headers).to.deep.equal(explicitOptions.headers)
            expect(explicitRequest.prompt_cache_options).to.deep.equal({ mode: "explicit" })
            expect(JSON.stringify(explicitRequest.messages)).to.contain("prompt_cache_breakpoint")
            expect(fallbackRequest.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(fallbackRequest.messages)).not.to.contain("prompt_cache_breakpoint")
            expect(fallbackRequest.prompt_cache_key).to.equal(explicitRequest.prompt_cache_key)
        })

        it("keeps automatic Chat caching for older models while adding a stable key", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    baseUrl: "https://compatible.example/v1",
                    modelId: "gpt-5.5-test",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            const request = create.mock.calls[0]?.[0] as OpenAI.Chat.ChatCompletionCreateParamsStreaming
            expect(request.prompt_cache_key).to.be.a("string").and.not.equal("")
            expect(request.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(request.messages)).not.to.contain("prompt_cache_breakpoint")
        })

        it("classifies official Chat cache write tokens separately from cached and uncached input", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(
                createAsyncIterable([
                    {
                        choices: [],
                        usage: {
                            prompt_tokens: 2_000,
                            completion_tokens: 300,
                            prompt_tokens_details: { cached_tokens: 1_200, cache_write_tokens: 400 },
                        },
                    },
                ]),
            )
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            const chunks = []
            for await (const chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
                chunks.push(chunk)
            }

            const usage = chunks.find((chunk) => chunk.type === "usage")
            expect(usage).to.include({
                inputTokens: 400,
                outputTokens: 300,
                cacheReadTokens: 1_200,
                cacheWriteTokens: 400,
            })
        })

        it("reports an OpenAI-compatible prompt's cached share as cache reads, not input, and its reasoning share", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "compatible-model",
                    baseUrl: "https://llm.example.test/v1",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_CHAT }),
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(
                createAsyncIterable([
                    {
                        choices: [],
                        usage: {
                            prompt_tokens: 1_000,
                            completion_tokens: 120,
                            prompt_tokens_details: { cached_tokens: 800 },
                            completion_tokens_details: { reasoning_tokens: 90 },
                        },
                    },
                ]),
            )
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            const chunks = []
            for await (const chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
                chunks.push(chunk)
            }

            const usage = chunks.find((chunk) => chunk.type === "usage")
            expect(usage).to.include({
                inputTokens: 200,
                cacheReadTokens: 800,
                outputTokens: 120,
                thoughtsTokenCount: 90,
            })
        })

        it("retries an OpenAI Responses 502 before the stream starts", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
            })
            const responsesCreate = createTransportBackedResponsesCreate()
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })
            const transport = vi
                .fn<typeof globalThis.fetch>()
                .mockResolvedValueOnce(new Response("502 status code (no body)", { status: 502 }))
                .mockResolvedValueOnce(new Response("", { status: 200 }))
            const { observer, statuses } = createProviderAttemptObserver()

            await mockFetchForTesting(transport, async () => {
                const stream = ApiHandler.bindProviderAttemptScope(
                    handler.createMessage("system prompt", [{ role: "user", content: "Hello" }]),
                    observer,
                )
                for await (const _chunk of stream) {
                }
            })

            expect(responsesCreate.mock.calls).to.have.length(2)
            expect(transport.mock.calls).to.have.length(2)
            expect(statuses).to.deep.equal(["failed", "completed"])
        })

        it("does not retry an OpenAI Responses 400 before the stream starts", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
            })
            const protocolError = Object.assign(
                new Error("No tool call found for function call output with call_id fc_compaction."),
                { status: 400 },
            )
            const responsesCreate = vi.fn().mockRejectedValue(protocolError)
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            let caught: unknown
            try {
                for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
                }
            } catch (error) {
                caught = error
            }

            expect(caught).to.equal(protocolError)
            expect(responsesCreate.mock.calls).to.have.length(1)
        })

        it("does not retry a Responses error after streaming has started", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
            })
            const streamError = Object.assign(new Error("502 while streaming"), { status: 502 })
            const responsesCreate = vi.fn().mockResolvedValue({
                async *[Symbol.asyncIterator]() {
                    yield { type: "response.output_text.delta", delta: "partial" }
                    throw streamError
                },
            })
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            const chunks: unknown[] = []
            let caught: unknown
            try {
                for await (const chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
                    chunks.push(chunk)
                }
            } catch (error) {
                caught = error
            }

            expect(chunks).to.deep.equal([{ type: "text", text: "partial", provider_metadata: { response_id: undefined } }])
            expect(caught).to.equal(streamError)
            expect(responsesCreate.mock.calls).to.have.length(1)
        })

        it("adds a stable Responses cache key while suppressing explicit controls across dynamic suffixes", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
                workspaceId: "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ulid: "task-001",
            })
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage("frozen system prompt", [
                { role: "user", content: "dynamic environment A" },
            ])) {
            }
            for await (const _chunk of handler.createMessage("frozen system prompt", [
                { role: "user", content: "dynamic environment B" },
            ])) {
            }

            const firstRequest = responsesCreate.mock.calls[0]?.[0] as OpenAI.Responses.ResponseCreateParamsStreaming
            const secondRequest = responsesCreate.mock.calls[1]?.[0] as OpenAI.Responses.ResponseCreateParamsStreaming
            expect(firstRequest.instructions).to.equal("frozen system prompt")
            expect(firstRequest.prompt_cache_key).to.be.a("string").and.not.equal("")
            expect(secondRequest.prompt_cache_key).to.equal(firstRequest.prompt_cache_key)
            expect(firstRequest.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(firstRequest.input)).not.to.contain("prompt_cache_breakpoint")
            expect(JSON.stringify(firstRequest.input?.[0])).to.contain("dynamic environment A")
            expect(JSON.stringify(secondRequest.input?.[0])).to.contain("dynamic environment B")
        })

        it("keeps automatic Responses caching for models below GPT-5.6 while adding a stable key", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.5-test",
                    openai: OpenAiProviderConfig.create({
                        apiFormat: ApiFormat.OPENAI_RESPONSES,
                        capabilities: { supportsPromptCache: true },
                    }),
                }),
                mode: "act",
            })
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            const request = responsesCreate.mock.calls[0]?.[0] as OpenAI.Responses.ResponseCreateParamsStreaming
            expect(request.instructions).to.equal("system prompt")
            expect(request.prompt_cache_key).to.be.a("string").and.not.equal("")
            expect(request.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(request.input)).not.to.contain("prompt_cache_breakpoint")
            expect(request.input?.[0]).to.deep.equal({
                role: "user",
                content: [{ type: "input_text", text: "Hello" }],
            })
        })

        it("retries Responses once with automatic caching when an opted-in endpoint rejects explicit controls", async () => {
            const config = OpenAiProviderConfig.create({
                apiFormat: ApiFormat.OPENAI_RESPONSES,
                promptCacheMode: OpenAiPromptCacheMode.OPENAI_PROMPT_CACHE_MODE_EXPLICIT,
            })
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    baseUrl: "https://compatible.example/v1",
                    modelId: "gpt-5.6-compatible",
                    openai: config,
                }),
                mode: "act",
                workspaceId: "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ulid: "task-001",
            })
            const responsesCreate = createTransportBackedResponsesCreate()
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })
            const transport = vi
                .fn<typeof globalThis.fetch>()
                .mockResolvedValueOnce(new Response("Unknown parameter: prompt_cache_options", { status: 400 }))
                .mockResolvedValueOnce(new Response("", { status: 200 }))
            const { observer, statuses } = createProviderAttemptObserver()

            await mockFetchForTesting(transport, async () => {
                const stream = ApiHandler.bindProviderAttemptScope(
                    handler.createMessage("system prompt", [{ role: "user", content: "Hello" }]),
                    observer,
                )
                for await (const _chunk of stream) {
                }
            })

            expect(responsesCreate.mock.calls).to.have.length(2)
            expect(transport.mock.calls).to.have.length(2)
            expect(statuses).to.deep.equal(["failed", "completed"])
            const explicitRequest = responsesCreate.mock.calls[0]?.[0] as OpenAI.Responses.ResponseCreateParamsStreaming
            const fallbackRequest = responsesCreate.mock.calls[1]?.[0] as OpenAI.Responses.ResponseCreateParamsStreaming
            const explicitOptions = responsesCreate.mock.calls[0]?.[1] as { headers?: Record<string, string> }
            const fallbackOptions = responsesCreate.mock.calls[1]?.[1] as { headers?: Record<string, string> }
            expect(explicitOptions.headers).to.deep.equal({
                "session-id": "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "thread-id": "task-001",
                "x-client-request-id": "task-001",
            })
            expect(fallbackOptions.headers).to.deep.equal(explicitOptions.headers)
            expect(explicitRequest.instructions).to.equal(undefined)
            expect(explicitRequest.prompt_cache_options).to.deep.equal({ mode: "explicit" })
            expect(explicitRequest.prompt_cache_key).to.match(/^dline_cache_[0-9a-f]{32}$/)
            expect(explicitRequest.input?.[0]).to.deep.equal({
                type: "message",
                role: "developer",
                content: [
                    {
                        type: "input_text",
                        text: "system prompt",
                        prompt_cache_breakpoint: { mode: "explicit" },
                    },
                ],
            })
            expect(fallbackRequest.instructions).to.equal("system prompt")
            expect(fallbackRequest.prompt_cache_options).to.equal(undefined)
            expect(JSON.stringify(fallbackRequest.input)).not.to.contain("prompt_cache_breakpoint")
            expect(fallbackRequest.prompt_cache_key).to.equal(explicitRequest.prompt_cache_key)
        })

        it("routes an OpenAI-compatible profile to the Responses endpoint", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-compatible-responses",
                    openai: OpenAiProviderConfig.create({
                        apiEndpoint: "responses",
                        serviceTier: "priority",
                        serviceTierEnabled: true,
                        reasoning: { enableThinking: true, effort: "high" },
                        capabilities: {
                            maxTokens: 16_384,
                            thinking: { supported: true, mode: "effort", effortLevels: ["high"] },
                        },
                    }),
                }),
                mode: "act",
            })
            const chatCreate = vi.fn()
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create: chatCreate } },
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            expect(chatCreate.mock.calls).to.have.length(0)
            expect(responsesCreate.mock.calls).to.have.length(1)
            const requestBody = responsesCreate.mock.calls[0]?.[0] as Record<string, unknown>
            expect(requestBody.instructions).to.equal("system prompt")
            expect(requestBody.prompt_cache_key).to.be.a("string").and.not.equal("")
            expect(requestBody.prompt_cache_options).to.equal(undefined)
            expect(requestBody.service_tier).to.equal("priority")
            expect(requestBody).not.to.have.property("max_output_tokens")
            expect(requestBody.reasoning).to.deep.equal({ effort: "high", summary: "auto" })
        })

        it("omits max_output_tokens from request-scoped compaction Responses", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-compatible-responses",
                    openai: OpenAiProviderConfig.create({
                        apiEndpoint: "responses",
                        capabilities: { maxTokens: 16_384 },
                    }),
                }),
                mode: "act",
                workspaceId: "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                ulid: "task-compaction",
            })
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }], undefined, {
                generation: { purpose: "compaction", maxOutputTokens: 30_000 },
            } as any)) {
            }

            const requestBody = responsesCreate.mock.calls[0]?.[0] as Record<string, unknown>
            const requestOptions = responsesCreate.mock.calls[0]?.[1] as { headers?: Record<string, string> }
            expect(requestBody).not.to.have.property("max_output_tokens")
            expect(requestOptions.headers).to.deep.equal({
                "session-id": "dline_workspace_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
                "thread-id": "task-compaction",
                "x-client-request-id": "task-compaction",
            })
        })

        it("projects hosted web search exactly once and removes the local function declaration", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-compatible-responses",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
            })
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })
            const tools: OpenAI.Chat.ChatCompletionTool[] = [
                {
                    type: "function",
                    function: { name: "web_search", description: "Local search", parameters: { type: "object" } },
                },
                {
                    type: "function",
                    function: { name: "read_file", description: "Read a file", parameters: { type: "object" } },
                },
            ]

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Search" }], tools, {
                serverTools: [ServerTool.WEB_SEARCH],
            })) {
            }

            const request = responsesCreate.mock.calls[0]?.[0]
            const requestTools = request?.tools
            expect(requestTools).to.deep.equal([
                {
                    type: "function",
                    name: "read_file",
                    description: "Read a file",
                    parameters: { type: "object" },
                    strict: true,
                },
                { type: "web_search" },
            ])
            expect(request?.include).to.deep.equal(["web_search_call.results", "web_search_call.action.sources"])
            expect(handler.supportsServerTool(ServerTool.WEB_SEARCH)).to.equal(true)
        })

        it("replays a stored hosted web_search_call only while the request still declares hosted Web Search", async () => {
            const createHandler = (apiFormat: ApiFormat) =>
                new OpenAiHandler({
                    profile: ApiProfile.create({
                        provider: "openai",
                        apiKey: "test-api-key",
                        modelId: "gpt-compatible-responses",
                        openai: OpenAiProviderConfig.create({ apiFormat }),
                    }),
                    mode: "act",
                })
            const handler = createHandler(ApiFormat.OPENAI_RESPONSES)
            const responsesCreate = vi.fn().mockImplementation(async () => createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })
            const webSearchCall = {
                type: "web_search_call",
                id: "ws_1",
                status: "completed",
                action: { type: "search", query: "Dline" },
            }
            const history: ClineStorageMessage[] = [
                { role: "user", content: "Search" },
                {
                    role: "assistant",
                    content: [
                        { type: "hosted_tool", protocol: "openai_responses", blocks: [webSearchCall] },
                        { type: "text", text: "Found it." },
                    ],
                },
                { role: "user", content: "Continue" },
            ]

            for (const serverTools of [[ServerTool.WEB_SEARCH], []]) {
                for await (const _chunk of handler.createMessage("system prompt", history, [], { serverTools })) {
                }
            }

            const [declared, undeclared] = responsesCreate.mock.calls.map((call) => call[0]?.input as any[])
            expect(declared.filter((item) => item.type === "web_search_call")).to.deep.equal([webSearchCall])
            expect(undeclared.some((item) => item.type === "web_search_call")).to.equal(false)
            expect(handler.getHostedToolReplayProtocol()).to.equal("openai_responses")
            expect(createHandler(ApiFormat.OPENAI_CHAT).getHostedToolReplayProtocol()).to.equal(undefined)
        })

        it("keeps generate_image local and does not project Hosted image options into the main Responses request", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-compatible-responses",
                    usedFor: ["image"],
                    imageSource: ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED,
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
            })
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage(
                "system prompt",
                [{ role: "user", content: "Generate an owl" }],
                [
                    {
                        type: "function",
                        function: { name: "generate_image", description: "Local image", parameters: { type: "object" } },
                    },
                ],
                {
                    serverTools: [ServerTool.IMAGE_GENERATION],
                    imageGeneration: {
                        partialImages: 2,
                        size: { width: 2048, height: 1152 },
                        references: [
                            {
                                artifactId: `image:sha256:${"a".repeat(64)}`,
                                mimeType: "image/png",
                                base64: "reference-image-base64",
                            },
                        ],
                    },
                },
            )) {
            }

            const request = responsesCreate.mock.calls[0]?.[0]
            expect(request?.store).to.equal(false)
            expect(request?.tools).to.deep.equal([
                {
                    type: "function",
                    name: "generate_image",
                    description: "Local image",
                    parameters: { type: "object" },
                    strict: true,
                },
            ])
            expect(JSON.stringify(request?.input)).not.to.contain("reference-image-base64")
            expect(handler.supportsServerTool(ServerTool.IMAGE_GENERATION)).to.equal(false)
            expect(handler.getImageGenerationSource()).to.equal(ImageGenerationSource.IMAGE_GENERATION_SOURCE_HOSTED)
        })

        it("keeps local web search as a function when no hosted tool was selected", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-compatible-responses",
                    openai: OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
                }),
                mode: "act",
            })
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage(
                "system prompt",
                [{ role: "user", content: "Search" }],
                [
                    {
                        type: "function",
                        function: { name: "web_search", description: "Local search", parameters: { type: "object" } },
                    },
                ],
            )) {
            }

            expect(responsesCreate.mock.calls[0]?.[0]?.tools).to.deep.equal([
                {
                    type: "function",
                    name: "web_search",
                    description: "Local search",
                    parameters: { type: "object" },
                    strict: true,
                },
            ])
        })

        it("routes the unified OpenAI profile from its typed API format", async () => {
            const config = OpenAiProviderConfig.create({ apiFormat: ApiFormat.OPENAI_RESPONSES })
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-5.6-sol",
                    modelInfo: {
                        id: "gpt-5.6-sol",
                        apiFormats: [ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT],
                    },
                    openai: config,
                }),
                mode: "act",
            })
            const chatCreate = vi.fn()
            const responsesCreate = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create: chatCreate } },
                responses: { create: responsesCreate },
            })

            for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
            }

            expect(chatCreate.mock.calls).to.have.length(0)
            expect(responsesCreate.mock.calls).to.have.length(1)
        })

        it.each([
            "chat_completions",
            "responses",
        ] as const)("aborts an in-flight OpenAI-compatible %s request", async (apiEndpoint) => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "gpt-compatible-abort",
                    openai: OpenAiProviderConfig.create({ apiEndpoint }),
                }),
                mode: "act",
            })
            let releaseStream: (() => void) | undefined
            const streamGate = new Promise<void>((resolve) => {
                releaseStream = resolve
            })
            const stream = {
                [Symbol.asyncIterator]: async function* () {
                    await streamGate
                },
            }
            let requestSignal: AbortSignal | undefined
            const create = vi.fn().mockImplementation((_body, options) => {
                requestSignal = options?.signal
                return Promise.resolve(stream)
            })
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
                responses: { create },
            })
            const request = (async () => {
                for await (const _chunk of handler.createMessage("system prompt", [{ role: "user", content: "Hello" }])) {
                }
            })()
            await vi.waitFor(() => expect(create.mock.calls).to.have.length(1))

            ;(handler as unknown as { abort?: () => void }).abort?.()
            releaseStream?.()
            await request

            expect(requestSignal).not.to.equal(undefined)
            expect(requestSignal?.aborted).to.equal(true)
        })

        it("uses the Lite o1 message transform and suppresses native tool schemas", async () => {
            const handler = new OpenAiHandler({
                profile: ApiProfile.create({
                    provider: "openai",
                    apiKey: "test-api-key",
                    modelId: "openai/o1-preview",
                }),
                mode: "act",
            })
            const create = vi.fn().mockResolvedValue(createAsyncIterable())
            vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
                chat: { completions: { create } },
            })

            const messages: ClineStorageMessage[] = [
                {
                    role: "assistant",
                    content: [
                        {
                            type: "tool_use",
                            function_id: "call_read",
                            dline_tid: "tid_read",
                            name: "read_file",
                            input: { path: "README.md" },
                        } as ClineAssistantToolUseBlock,
                    ],
                },
                {
                    role: "user",
                    content: [
                        {
                            type: "tool_result",
                            function_id: "call_read",
                            dline_tid: "tid_read",
                            content: "file contents",
                        } as ClineUserToolResultContentBlock,
                    ],
                },
            ]
            const tools: OpenAI.Chat.ChatCompletionTool[] = [
                {
                    type: "function",
                    function: { name: "read_file", description: "Read a file", parameters: { type: "object" } },
                },
            ]

            for await (const _chunk of handler.createMessage("LITE PROFILE PROMPT", messages, tools)) {
            }

            const requestBody = create.mock.calls[0]?.[0] as OpenAI.Chat.ChatCompletionCreateParams
            const assistantMessage = requestBody.messages[1] as OpenAI.Chat.ChatCompletionAssistantMessageParam
            expect(requestBody.messages[0]).to.deep.equal({ role: "user", content: "LITE PROFILE PROMPT" })
            expect(assistantMessage.role).to.equal("assistant")
            expect(assistantMessage.content).to.contain("Tool Call: read_file")
            expect(assistantMessage).not.to.have.property("tool_calls")
            expect(requestBody.messages[2]).to.deep.equal({ role: "user", content: "file contents" })
            expect(requestBody).not.to.have.property("tools")
            expect(JSON.stringify(requestBody)).not.to.contain("Instructions for Formulating Your Response")
        })
    })
})

describe("OpenAiCodexHandler request configuration", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("uses the account's persistent preset and keeps the deadline through a tool continuation", async () => {
        const id = "gpt-6.3-astra"
        const start = Date.parse("2026-12-15T01:00:00Z")
        const handler = new OpenAiCodexHandler({
            profile: ApiProfile.create({
                id: "codex-persistent",
                provider: "openai-codex",
                modelId: id,
                openaiCodex: { reasoning: { effort: "persistent" } },
            }),
            mode: "act",
        })
        vi.spyOn(openAiCodexOAuthManager, "getCredentialContext").mockResolvedValue({
            accessToken: "test-token",
            accountId: "test-account",
            expires: start + 60_000,
        })
        vi.spyOn(codexModels, "discoverCodexModels").mockResolvedValue({
            [id]: {
                id,
                capabilities: {
                    thinking: { supported: true, mode: "effort", persistentSupported: true, persistentBudgetSeconds: 3600 },
                },
            },
        })
        const create = vi.fn((_body: OpenAI.Responses.ResponseCreateParamsStreaming) => createAsyncIterable())
        Object.assign(handler, { client: { responses: { create } } })
        const user: ClineStorageMessage = { role: "user", content: "Verify the result" }
        const call: ClineStorageMessage = {
            role: "assistant",
            content: [{ type: "tool_use", function_id: "call_1", dline_tid: "check-1", name: "check_result", input: {} }],
        }
        const result: ClineStorageMessage = {
            role: "user",
            content: [{ type: "tool_result", function_id: "call_1", dline_tid: "check-1", content: "OK" }],
        }

        for (const messages of [[user], [user, call, result]]) {
            for await (const _chunk of handler.createMessage("system", messages, undefined, { workStartedAt: start })) {
                // Consume the stream so the handler sends its actual request.
            }
        }

        expect(create.mock.calls).to.have.length(2)
        for (const [body] of create.mock.calls) {
            expect(body.reasoning).to.deep.equal({ effort: "disabled" })
            expect(body.store).to.equal(false)
            expect(body.include).to.deep.equal(["reasoning.encrypted_content"])
            expect(JSON.stringify(body.input)).to.include("2026-12-15 02:00:00 UTC")
        }
        expect(create.mock.calls[1][0].input).to.deep.include({ type: "function_call_output", call_id: "call_1", output: "OK" })

        vi.mocked(codexModels.discoverCodexModels).mockResolvedValue({ [id]: { id } })
        let rejected: unknown
        try {
            for await (const _chunk of handler.createMessage("system", [user], undefined, { workStartedAt: start })) {
            }
        } catch (error) {
            rejected = error
        }
        expect(rejected).to.have.property("status", 400)
        expect(create.mock.calls).to.have.length(2)
    })
    it("adds service tier to the shared SDK and fallback request body", () => {
        const handler = new OpenAiCodexHandler({
            profile: ApiProfile.create({
                id: "codex-service-tier",
                provider: "openai-codex",
                modelId: "gpt-5.6-sol",
                openaiCodex: OpenAiCodexProviderConfig.create({ serviceTier: "scale" }),
            }),
            mode: "act",
        })

        const body = (
            handler as unknown as {
                buildRequestBody: (...args: unknown[]) => Record<string, unknown>
            }
        ).buildRequestBody({ id: "gpt-5.6-sol", info: {} }, [], "system")

        expect(body.service_tier).to.equal("scale")
    })

    it("suppresses service tier when the Codex Profile disables Service Tier", () => {
        const handler = new OpenAiCodexHandler({
            profile: ApiProfile.create({
                id: "codex-service-tier-disabled",
                provider: "openai-codex",
                modelId: "gpt-5.6-sol",
                openaiCodex: OpenAiCodexProviderConfig.create({ serviceTier: "scale", serviceTierEnabled: false }),
            }),
            mode: "act",
        })

        const body = (
            handler as unknown as {
                buildRequestBody: (...args: unknown[]) => Record<string, unknown>
            }
        ).buildRequestBody({ id: "gpt-5.6-sol", info: {} }, [], "system")

        expect(body).not.to.have.property("service_tier")
    })
})

describe("OpenAiCodexHandler account usage", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("maps the short and weekly Codex quota windows", async () => {
        vi.spyOn(openAiCodexOAuthManager, "getCredentialContext").mockResolvedValue({
            accessToken: "access-token",
            accountId: "account-123",
            expires: 1_900_000_000_000,
        })
        const request = vi
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    rate_limit: {
                        primary_window: {
                            used_percent: 25,
                            limit_window_seconds: 18_000,
                            reset_at: 1_800_000_000,
                        },
                        secondary_window: {
                            used_percent: 60,
                            limit_window_seconds: 604_800,
                            reset_at: 1_800_500_000,
                        },
                    },
                    credits: { balance: "7.50" },
                }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({ credits: [], total_count: 0 }),
            })
        const handler = new OpenAiCodexHandler({
            profile: ApiProfile.create({ id: "codex-usage", provider: "openai-codex", modelId: "gpt-5.6-sol" }),
            mode: "act",
        })

        const usage = await mockFetchForTesting(request, () => handler.getAccountUsage())

        expect(request.mock.calls).to.have.length(2)
        expect(request.mock.calls[0][0]).to.equal("https://chatgpt.com/backend-api/wham/usage")
        expect(request.mock.calls[1][0]).to.equal("https://chatgpt.com/backend-api/wham/rate-limit-reset-credits")
        for (const call of request.mock.calls) {
            expect(call[1].headers).to.include({
                Authorization: "Bearer access-token",
                "ChatGPT-Account-Id": "account-123",
            })
        }
        expect(usage).to.deep.equal({
            currency: "USD",
            remainingBalance: 7.5,
            planType: undefined,
            allowed: undefined,
            limitReached: undefined,
            quotas: [
                {
                    type: "5hour",
                    label: "5 hour",
                    shortLabel: "5h",
                    used: 25,
                    limit: 100,
                    windowSeconds: 18_000,
                    resetAt: new Date(1_800_000_000 * 1_000).toISOString(),
                },
                {
                    type: "weekly",
                    label: "7 day",
                    shortLabel: "7d",
                    used: 60,
                    limit: 100,
                    windowSeconds: 604_800,
                    resetAt: new Date(1_800_500_000 * 1_000).toISOString(),
                },
            ],
            resetCreditsAvailableCount: 0,
            resetCredits: [],
            isAvailable: true,
        })
    })

    it("preserves main Codex usage when reset-credits endpoint returns 429", async () => {
        vi.spyOn(openAiCodexOAuthManager, "getCredentialContext").mockResolvedValue({
            accessToken: "access-token",
            accountId: "account-123",
            expires: 1_900_000_000_000,
        })
        const request = vi
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    plan_type: "prolite",
                    rate_limit: {
                        allowed: true,
                        limit_reached: false,
                        primary_window: {
                            used_percent: 14,
                            limit_window_seconds: 18_000,
                            reset_at: 1_800_000_000,
                        },
                        secondary_window: {
                            used_percent: 30,
                            limit_window_seconds: 604_800,
                            reset_at: 1_800_500_000,
                        },
                    },
                    rate_limit_reset_credits: { available_count: 1 },
                }),
            })
            .mockResolvedValueOnce({
                ok: false,
                status: 429,
                body: { cancel: vi.fn().mockResolvedValue(undefined) },
            })
        const handler = new OpenAiCodexHandler({
            profile: ApiProfile.create({ id: "codex-usage-429", provider: "openai-codex", modelId: "gpt-5.6-sol" }),
            mode: "act",
        })

        const usage = await mockFetchForTesting(request, () => handler.getAccountUsage())

        expect(usage).to.deep.include({
            planType: "prolite",
            allowed: true,
            limitReached: false,
            resetCreditsAvailableCount: 1,
            isAvailable: true,
        })
        expect(usage?.quotas).to.have.length(2)
    })

    it("reads upstream available_count and consume code/numeric windows_reset", async () => {
        vi.spyOn(openAiCodexOAuthManager, "getCredentialContext").mockResolvedValue({
            accessToken: "access-token",
            accountId: "account-123",
            expires: 1_900_000_000_000,
        })
        const request = vi
            .fn()
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    plan_type: "promax",
                    rate_limit: {
                        primary_window: { used_percent: 10, limit_window_seconds: 18_000, reset_at: 1_800_000_000 },
                    },
                }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    credits: [{ id: "credit-1", expires_at: "2026-12-31T00:00:00Z" }],
                    available_count: 2,
                }),
            })
            .mockResolvedValueOnce({
                ok: true,
                status: 200,
                json: async () => ({
                    code: "reset",
                    windows_reset: 2,
                }),
            })
        const handler = new OpenAiCodexHandler({
            profile: ApiProfile.create({ id: "codex-usage-v2", provider: "openai-codex", modelId: "gpt-5.6-sol" }),
            mode: "act",
        })

        const usage = await mockFetchForTesting(request, () => handler.getAccountUsage())
        const consumed = await mockFetchForTesting(request, () => handler.consumeAccountUsageResetCredit("credit-1"))

        expect(usage?.resetCreditsAvailableCount).to.equal(2)
        expect(usage?.resetCredits).to.have.length(1)
        expect(consumed).to.deep.equal({ outcome: "reset", quotaTypesReset: [] })
    })

    it("clears expired Codex credentials and requires re-authentication on terminal refresh error codes", async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "dline-codex-refresh-"))
        try {
            const nowMs = 1_796_600_000_000
            const repository = new OpenAiCodexProfileAuthRepository({ secretsDir: tempDir })
            const strategy = new OpenAiCodexOAuthStrategy({
                now: () => nowMs,
                fetchImpl: (async () =>
                    new Response(JSON.stringify({ error: { code: "refresh_token_expired", message: "expired" } }), {
                        status: 401,
                        headers: { "Content-Type": "application/json" },
                    })) as typeof fetch,
            })
            const sessions = new OpenAiCodexProfileSessionRegistry({ repository, strategy, now: () => nowMs })
            await sessions.saveCredential("profile-expired", {
                access_token: "stale-access",
                refresh_token: "stale-refresh",
                expires: nowMs - 60_000,
                accountType: "plus",
            })

            expect(await sessions.getAuthStatus("profile-expired")).to.equal("refreshable-expired")
            expect(await sessions.getCredentialContext("profile-expired")).to.equal(null)
            expect(await sessions.getAuthStatus("profile-expired")).to.equal("reauthentication-required")
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true })
        }
    })

    it("refreshes using JWT exp fallback and updates plan type from the refreshed token", async () => {
        const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "dline-codex-refresh-jwt-"))
        try {
            const nowMs = 1_796_600_000_000
            const jwtPayload = Buffer.from(
                JSON.stringify({
                    exp: Math.floor(nowMs / 1_000) + 3_600,
                    "https://api.openai.com/auth": {
                        chatgpt_account_id: "acct-pro100",
                        chatgpt_plan_type: "prolite",
                    },
                }),
            ).toString("base64url")
            const refreshedJwt = `hdr.${jwtPayload}.sig`

            const repository = new OpenAiCodexProfileAuthRepository({ secretsDir: tempDir })
            const strategy = new OpenAiCodexOAuthStrategy({
                now: () => nowMs,
                fetchImpl: (async () =>
                    new Response(
                        JSON.stringify({
                            access_token: refreshedJwt,
                            refresh_token: "new-refresh",
                        }),
                        { status: 200, headers: { "Content-Type": "application/json" } },
                    )) as typeof fetch,
            })
            const sessions = new OpenAiCodexProfileSessionRegistry({ repository, strategy, now: () => nowMs })
            await sessions.saveCredential("profile-upgrade", {
                access_token: "old-access",
                refresh_token: "old-refresh",
                expires: nowMs - 60_000,
                accountType: "plus",
            })

            const context = await sessions.getCredentialContext("profile-upgrade")
            const identity = await sessions.getAccountIdentity("profile-upgrade")
            const stored = await repository.read("profile-upgrade")

            expect(context?.accessToken).to.equal(refreshedJwt)
            expect(await sessions.getAuthStatus("profile-upgrade")).to.equal("authenticated")
            expect(identity?.accountType).to.equal("prolite")
            expect(stored.status).to.equal("valid")
            if (stored.status === "valid") {
                expect(strategy.describeAccount(stored.credential).planName).to.equal("Pro 100")
            }
        } finally {
            await fs.rm(tempDir, { recursive: true, force: true })
        }
    })
})
