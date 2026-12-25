import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { BaseProviderConfig, type ReasoningConfig } from "@shared/proto/dline/provider/common"
import { expect } from "chai"
import type OpenAI from "openai"
import { afterEach, describe, it, vi } from "vitest"
import { ClineErrorType } from "@/services/error"
import type { ClineStorageMessage } from "@/shared/messages/content"
import { type ApiRequestOptions, buildApiHandlerFromProfile } from "../../index"
import { OutputLimitExceededError } from "../../stream/OutputLimitExceededError"
import { xaiDefaultModelId, xaiModels } from "../models/xai"
import { readXaiReportedCost, XAIHandler } from "../xai"

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
    {
        type: "function",
        function: {
            name: "read_file",
            description: "Read a file",
            parameters: { type: "object", properties: {} },
        },
    },
    {
        type: "function",
        function: {
            name: "web_search",
            description: "Local web search",
            parameters: { type: "object", properties: {} },
        },
    },
]

function createStream(data: readonly unknown[] = []) {
    return {
        async *[Symbol.asyncIterator]() {
            yield* data
        },
    }
}

interface XaiTestConfig {
    apiFormat?: ApiFormat
    reasoning?: ReasoningConfig
    capabilities?: Partial<NonNullable<BaseProviderConfig["capabilities"]>>
}

function makeProfile(config: XaiTestConfig = {}, overrides: Partial<{ modelId: string; baseUrl: string; apiKey: string }> = {}) {
    return ApiProfile.create({
        id: "xai-test",
        provider: "xai",
        apiKey: "xai-secret-key-123456",
        modelId: "grok-4.7",
        ...overrides,
        xai: BaseProviderConfig.create({
            apiFormat: config.apiFormat,
            reasoning: config.reasoning,
            capabilities: config.capabilities as BaseProviderConfig["capabilities"],
        }),
    })
}

async function collect(
    handler: XAIHandler,
    messages: ClineStorageMessage[] = [{ role: "user", content: "hi" }],
    tools?: OpenAI.Chat.ChatCompletionTool[],
    options?: ApiRequestOptions,
): Promise<any[]> {
    const chunks: any[] = []
    for await (const chunk of handler.createMessage("system prompt", messages, tools, options)) {
        chunks.push(chunk)
    }
    return chunks
}

describe("XAIHandler", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("defaults to Responses API with encrypted reasoning replay, default high effort, and hosted web search", async () => {
        const handler = new XAIHandler({ profile: makeProfile(), mode: "act", ulid: "task-123" })
        const responsesCreate = vi.fn().mockResolvedValue(
            createStream([
                { type: "response.reasoning_summary_text.delta", item_id: "rs_1", summary_index: 0, delta: "plan" },
                { type: "response.output_text.delta", item_id: "msg_1", delta: "answer" },
                {
                    type: "response.completed",
                    response: {
                        id: "resp_1",
                        status: "completed",
                        usage: {
                            input_tokens: 1270,
                            input_tokens_details: { cached_tokens: 1152 },
                            output_tokens: 294,
                            output_tokens_details: { reasoning_tokens: 252 },
                            total_tokens: 1564,
                            cost_in_usd_ticks: 25_760_000,
                        },
                    },
                },
            ]),
        )
        const chatCreate = vi.fn()
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create: chatCreate } },
            responses: { create: responsesCreate },
        })

        const history: ClineStorageMessage[] = [
            { role: "user", content: "earlier" },
            {
                role: "assistant",
                content: [
                    { type: "redacted_thinking", data: "cipher-blob", provider_metadata: { response_id: "rs_prev" } },
                    { type: "text", text: "done", provider_metadata: { response_id: "msg_prev" } },
                ],
            },
            { role: "user", content: "follow up" },
        ]

        const chunks = await collect(handler, history, TOOLS, {
            serverTools: [ServerTool.WEB_SEARCH],
            taskNamespace: "ns-1",
        })

        expect(chatCreate.mock.calls).to.have.length(0)
        const request = responsesCreate.mock.calls[0]?.[0]
        expect(request).to.deep.include({
            model: "grok-4.7",
            instructions: "system prompt",
            stream: true,
            store: false,
            prompt_cache_key: "ns-1",
            max_output_tokens: 128_000,
        })
        expect(request.reasoning).to.deep.equal({ effort: "high", summary: "auto" })
        expect(request.include).to.deep.equal(["reasoning.encrypted_content"])
        expect(request.tools).to.deep.equal([
            {
                type: "function",
                name: "read_file",
                description: "Read a file",
                parameters: { type: "object", properties: {} },
                strict: false,
            },
            { type: "web_search" },
        ])
        expect(request.input).to.deep.include({
            id: "rs_prev",
            type: "reasoning",
            summary: [],
            encrypted_content: "cipher-blob",
        })
        expect(chunks.filter((chunk) => chunk.type === "reasoning").map((chunk) => chunk.reasoning)).to.deep.equal(["plan"])
        expect(chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.text)).to.deep.equal(["answer"])
        const usage = chunks.find((chunk) => chunk.type === "usage")
        expect(usage.inputTokens).to.equal(118)
        expect(usage.cacheReadTokens).to.equal(1152)
        expect(usage.outputTokens).to.equal(294)
        expect(usage.thoughtsTokenCount).to.equal(252)
        expect(usage.totalCost).to.be.closeTo(0.002576, 1e-9)
        expect(usage.currency).to.equal("USD")
    })

    it("falls back to banded pricing on Responses when cost_in_usd_ticks is absent and respects compaction cap", async () => {
        const handler = new XAIHandler({
            profile: makeProfile({ reasoning: { enableThinking: true, effort: "xhigh" } }),
            mode: "act",
        })
        const responsesCreate = vi.fn().mockResolvedValue(
            createStream([
                {
                    type: "response.completed",
                    response: {
                        id: "resp_2",
                        status: "completed",
                        usage: {
                            input_tokens: 250_000,
                            input_tokens_details: { cached_tokens: 50_000 },
                            output_tokens: 1_000,
                            output_tokens_details: { reasoning_tokens: 400 },
                            total_tokens: 251_000,
                        },
                    },
                },
            ]),
        )
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            responses: { create: responsesCreate },
        })

        const chunks = await collect(handler, undefined, undefined, {
            generation: { purpose: "compaction", maxOutputTokens: 16_384 },
        })

        const request = responsesCreate.mock.calls[0]?.[0]
        expect(request.reasoning).to.deep.equal({ effort: "xhigh", summary: "auto" })
        expect(request.max_output_tokens).to.equal(16_384)
        const usage = chunks.find((chunk) => chunk.type === "usage")
        // >= 200k prompt band for grok-4.7: input $4/1M, cached $1/1M, output $12/1M
        // 200k * 4/1M ($0.80) + 50k * 1/1M ($0.05) + 1k * 12/1M ($0.012) = $0.862
        expect(usage.totalCost).to.be.closeTo(0.862, 1e-9)
        expect(usage.currency).to.equal("USD")
    })

    it("allows disabling thinking on grok-4.3 while never sending effort 'none' to grok-4.7", async () => {
        const grok43 = new XAIHandler({
            profile: makeProfile({ reasoning: { enableThinking: false } }, { modelId: "grok-4.3" }),
            mode: "act",
        })
        const create43 = vi.fn().mockResolvedValue(createStream())
        vi.spyOn(grok43 as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            responses: { create: create43 },
        })
        await collect(grok43)
        expect(create43.mock.calls[0]?.[0]?.reasoning).to.deep.equal({ effort: "none" })
        expect(create43.mock.calls[0]?.[0]?.include).to.equal(undefined)

        const grok47 = new XAIHandler({
            profile: makeProfile({ reasoning: { enableThinking: false, effort: "none" } }, { modelId: "grok-4.7" }),
            mode: "act",
        })
        const create47 = vi.fn().mockResolvedValue(createStream())
        vi.spyOn(grok47 as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            responses: { create: create47 },
        })
        await collect(grok47)
        expect(create47.mock.calls[0]?.[0]?.reasoning).to.deep.equal({ summary: "auto" })
    })

    it("streams reasoning, inclusive output tokens, and authoritative cost on Chat Completions", async () => {
        const handler = new XAIHandler({
            profile: makeProfile({ apiFormat: ApiFormat.OPENAI_CHAT, reasoning: { effort: "medium" } }),
            mode: "act",
            ulid: "task-chat",
        })
        const chatCreate = vi.fn().mockResolvedValue(
            createStream([
                { choices: [{ delta: { reasoning_content: "step 1" } }] },
                { choices: [{ delta: { content: "final answer" } }] },
                {
                    choices: [{ delta: {}, finish_reason: "stop" }],
                    usage: {
                        prompt_tokens: 32,
                        completion_tokens: 9,
                        total_tokens: 135,
                        prompt_tokens_details: { cached_tokens: 6 },
                        completion_tokens_details: { reasoning_tokens: 94 },
                        cost_in_usd_ticks: 0,
                    },
                },
            ]),
        )
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create: chatCreate } },
        })

        const chunks = await collect(handler, undefined, TOOLS)

        const request = chatCreate.mock.calls[0]?.[0]
        expect(request.model).to.equal("grok-4.7")
        expect(request.reasoning_effort).to.equal("medium")
        expect(request.max_completion_tokens).to.equal(128_000)
        expect(request.prompt_cache_key).to.equal("task-chat")
        expect(request.temperature).to.equal(undefined)
        expect(chunks.filter((chunk) => chunk.type === "reasoning").map((chunk) => chunk.reasoning)).to.deep.equal(["step 1"])
        expect(chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.text)).to.deep.equal(["final answer"])
        const usage = chunks.find((chunk) => chunk.type === "usage")
        expect(usage.inputTokens).to.equal(26)
        expect(usage.cacheReadTokens).to.equal(6)
        // 32 + 9 + 94 === 135 → exclusive completion_tokens normalized to inclusive 103
        expect(usage.outputTokens).to.equal(103)
        expect(usage.thoughtsTokenCount).to.equal(94)
        expect(usage.totalCost).to.equal(0)
        expect(usage.currency).to.equal("USD")
    })

    it("throws OutputLimitExceededError on Chat Completions length truncation", async () => {
        const handler = new XAIHandler({
            profile: makeProfile({ apiFormat: ApiFormat.OPENAI_CHAT }),
            mode: "act",
        })
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: {
                completions: {
                    create: vi.fn().mockResolvedValue(createStream([{ choices: [{ delta: {}, finish_reason: "length" }] }])),
                },
            },
        })

        let caught: unknown
        try {
            await collect(handler)
        } catch (error) {
            caught = error
        }
        expect(caught).to.be.instanceOf(OutputLimitExceededError)
    })

    it("validates API format selection and gates hosted web search to Responses API", () => {
        const responses = new XAIHandler({ profile: makeProfile(), mode: "act" })
        expect(responses.getSelectedApiFormat()).to.equal(ApiFormat.OPENAI_RESPONSES)
        expect(responses.supportsServerTool(ServerTool.WEB_SEARCH)).to.equal(true)
        expect(responses.getHostedToolReplayProtocol()).to.equal("openai_responses")

        const chat = new XAIHandler({ profile: makeProfile({ apiFormat: ApiFormat.OPENAI_CHAT }), mode: "act" })
        expect(chat.getSelectedApiFormat()).to.equal(ApiFormat.OPENAI_CHAT)
        expect(chat.getModel().info.apiFormats?.[0]).to.equal(ApiFormat.OPENAI_CHAT)
        expect(chat.supportsServerTool(ServerTool.WEB_SEARCH)).to.equal(false)
        expect(chat.getHostedToolReplayProtocol()).to.equal(undefined)

        const multiAgent = new XAIHandler({
            profile: makeProfile({ apiFormat: ApiFormat.OPENAI_CHAT }, { modelId: "grok-4.20-multi-agent-0309" }),
            mode: "act",
        })
        expect(multiAgent.getSelectedApiFormat()).to.equal(ApiFormat.OPENAI_RESPONSES)
    })

    it("propagates abort() to the active request signal", async () => {
        const handler = new XAIHandler({ profile: makeProfile(), mode: "act" })
        let capturedSignal: AbortSignal | undefined
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            responses: {
                create: vi.fn().mockImplementation((_params: unknown, opts?: { signal?: AbortSignal }) => {
                    capturedSignal = opts?.signal
                    return Promise.resolve({
                        async *[Symbol.asyncIterator]() {
                            handler.abort()
                            yield { type: "response.output_text.delta", item_id: "msg_1", delta: "ok" }
                        },
                    })
                }),
            },
        })

        await collect(handler)
        expect(capturedSignal?.aborted).to.equal(true)
    })

    it("maps HTTP errors to ClineError without leaking credentials or headers", () => {
        const handler = new XAIHandler({ profile: makeProfile(), mode: "act" })

        const unauthorized = handler.parseError(
            {
                status: 401,
                message: "Invalid Authorization: Bearer xai-secret-key-123456",
                headers: { authorization: "Bearer xai-secret-key-123456", "x-request-id": "req-401" },
            },
            "grok-4.7",
        )
        expect(unauthorized.isErrorType(ClineErrorType.Auth)).to.equal(true)
        expect(unauthorized.serialize()).to.not.include("xai-secret-key-123456")
        expect(unauthorized._error.request_id).to.equal("req-401")

        const credits = handler.parseError({ status: 403, message: "Team has insufficient credits" }, "grok-4.7")
        expect(credits.isErrorType(ClineErrorType.Balance)).to.equal(true)

        const notFound = handler.parseError({ status: 404, message: "Model not found" }, "grok-4.7")
        expect(notFound._error.status).to.equal(404)
        expect(notFound._error.code).to.equal("not_found")

        const rateLimited = handler.parseError(
            { status: 429, message: "Too many requests", headers: { "retry-after": "15" } },
            "grok-4.7",
        )
        expect(rateLimited.isErrorType(ClineErrorType.RateLimit)).to.equal(true)
        expect(rateLimited.message).to.include("15")

        const serverError = handler.parseError({ status: 503, message: "Service unavailable" }, "grok-4.7")
        expect(serverError._error.status).to.equal(503)
        expect(serverError._error.code).to.equal("provider_error")
    })

    it("applies Profile capability overrides through buildApiHandlerFromProfile", () => {
        const profile = makeProfile({
            capabilities: { contextWindow: 250_000, maxTokens: 32_768 },
        })
        const handler = buildApiHandlerFromProfile({}, "act", profile)
        const model = handler.getModel()
        expect(model.id).to.equal("grok-4.7")
        expect(model.info.capabilities?.contextWindow).to.equal(250_000)
        expect(model.info.capabilities?.maxTokens).to.equal(32_768)
    })

    it("reads reported USD ticks and nano-USD costs while ignoring invalid values", () => {
        expect(readXaiReportedCost({ cost_in_usd_ticks: 50_000_000 })).to.deep.equal({ totalCost: 0.005, currency: "USD" })
        expect(readXaiReportedCost({ cost_in_nano_usd: 5_000_000 })).to.deep.equal({ totalCost: 0.005, currency: "USD" })
        expect(readXaiReportedCost({ cost_in_usd_ticks: 0 })).to.deep.equal({ totalCost: 0, currency: "USD" })
        expect(readXaiReportedCost({ cost_in_usd_ticks: -1 })).to.equal(undefined)
        expect(readXaiReportedCost({})).to.equal(undefined)
    })
})

describe("xAI model catalog", () => {
    it("declares the current Grok 4.7 through 4.20 lineup with valid limits, thinking and protocols", () => {
        expect(xaiDefaultModelId).to.equal("grok-4.7")
        expect(Object.keys(xaiModels)).to.deep.equal([
            "grok-4.7",
            "grok-4.6",
            "grok-4.5",
            "grok-4.3",
            "grok-4.20-0309-reasoning",
            "grok-4.20-0309-non-reasoning",
            "grok-4.20-multi-agent-0309",
        ])
        expect(xaiModels["grok-2"]).to.equal(undefined)
        expect(xaiModels["grok-3"]).to.equal(undefined)
        expect(xaiModels["grok-4-1-fast-reasoning"]).to.equal(undefined)

        for (const model of Object.values(xaiModels)) {
            expect(model.capabilities?.contextWindow).to.be.greaterThan(0)
            expect(model.capabilities?.maxTokens).to.be.greaterThan(0)
            expect(model.capabilities?.supportsImages).to.equal(true)
            expect(model.pricing?.strategy?.contextWindow?.bands).to.have.length(2)
        }
        expect(xaiModels["grok-4.7"].capabilities?.thinking?.canDisable).to.equal(false)
        expect(xaiModels["grok-4.3"].capabilities?.thinking?.canDisable).to.equal(true)
        expect(xaiModels["grok-4.20-multi-agent-0309"].apiFormats).to.deep.equal([ApiFormat.OPENAI_RESPONSES])
    })
})
