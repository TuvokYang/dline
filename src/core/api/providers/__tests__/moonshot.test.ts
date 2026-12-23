import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { expect } from "chai"
import type OpenAI from "openai"
import { afterEach, describe, it, vi } from "vitest"
import type { ClineStorageMessage } from "@/shared/messages/content"
import { moonshotModels } from "../models/moonshot"
import { MoonshotHandler } from "../moonshot"

const TOOLS: OpenAI.Chat.ChatCompletionTool[] = [
    {
        type: "function",
        function: {
            name: "read_file",
            description: "Read a file",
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

interface MoonshotTestConfig {
    apiFormat?: ApiFormat
    moonshotApiLine?: string
    reasoning?: { enableThinking?: boolean; effort?: string }
}

function makeProfile(config: MoonshotTestConfig = {}, overrides: Partial<{ modelId: string; baseUrl: string }> = {}) {
    return ApiProfile.create({
        provider: "moonshot",
        apiKey: "test-api-key",
        modelId: "kimi-k3.1-pro",
        ...overrides,
        moonshot: {
            moonshotApiLine: config.moonshotApiLine ?? "",
            apiFormat: config.apiFormat,
            reasoning: config.reasoning,
        },
    })
}

async function collect(
    handler: MoonshotHandler,
    messages: ClineStorageMessage[] = [{ role: "user", content: "hi" }],
    tools?: OpenAI.Chat.ChatCompletionTool[],
): Promise<any[]> {
    const chunks: any[] = []
    for await (const chunk of handler.createMessage("system prompt", messages, tools)) {
        chunks.push(chunk)
    }
    return chunks
}

describe("MoonshotHandler", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("sends the K3 default effort and output limit on Chat Completions", async () => {
        const handler = new MoonshotHandler({ profile: makeProfile(), mode: "act" })
        const create = vi.fn().mockResolvedValue(createStream())
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create } },
        })

        await collect(handler, undefined, TOOLS)

        const request = create.mock.calls[0]?.[0]
        expect(request.model).to.equal("kimi-k3.1-pro")
        expect(request.max_tokens).to.equal(128_000)
        expect(request.reasoning_effort).to.equal("max")
        expect(request.stream).to.equal(true)
        expect(request.stream_options).to.deep.equal({ include_usage: true })
        expect(request.messages?.[0]).to.deep.equal({ role: "system", content: "system prompt" })
        expect(request.tools?.[0]?.function?.name).to.equal("read_file")
    })

    it("sends the configured reasoning effort instead of the model default", async () => {
        const handler = new MoonshotHandler({ profile: makeProfile({ reasoning: { effort: "low" } }), mode: "act" })
        const create = vi.fn().mockResolvedValue(createStream())
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create } },
        })

        await collect(handler)

        expect(create.mock.calls[0]?.[0]?.reasoning_effort).to.equal("low")
    })

    it("reports cached input, reasoning and cost from a Chat Completions stream", async () => {
        const handler = new MoonshotHandler({ profile: makeProfile(), mode: "act" })
        const create = vi.fn().mockResolvedValue(
            createStream([
                { choices: [{ delta: { reasoning_content: "thinking" } }] },
                { choices: [{ delta: { content: "hello" } }] },
                {
                    choices: [{ delta: {}, finish_reason: "stop" }],
                    usage: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 40 },
                },
            ]),
        )
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create } },
        })

        const chunks = await collect(handler)

        expect(chunks.filter((chunk) => chunk.type === "reasoning").map((chunk) => chunk.reasoning)).to.deep.equal(["thinking"])
        expect(chunks.filter((chunk) => chunk.type === "text").map((chunk) => chunk.text)).to.deep.equal(["hello"])
        const usage = chunks.find((chunk) => chunk.type === "usage")
        expect(usage.inputTokens).to.equal(60)
        expect(usage.cacheReadTokens).to.equal(40)
        expect(usage.outputTokens).to.equal(20)
        expect(usage.totalCost).to.be.closeTo(0.0001, 1e-9)
        expect(usage.currency).to.equal("USD")
    })

    it("uses the Responses protocol with converted input, tools and effort", async () => {
        const handler = new MoonshotHandler({
            profile: makeProfile({ apiFormat: ApiFormat.OPENAI_RESPONSES, reasoning: { effort: "high" } }),
            mode: "act",
        })
        const responsesCreate = vi.fn().mockResolvedValue(
            createStream([
                { type: "response.output_text.delta", item_id: "msg_1", delta: "hi" },
                {
                    type: "response.completed",
                    response: { id: "resp_1", status: "completed", usage: { input_tokens: 30, output_tokens: 5 } },
                },
            ]),
        )
        const chatCreate = vi.fn()
        vi.spyOn(handler as unknown as { ensureClient: () => unknown }, "ensureClient").mockReturnValue({
            chat: { completions: { create: chatCreate } },
            responses: { create: responsesCreate },
        })

        const chunks = await collect(handler, undefined, TOOLS)

        expect(chatCreate.mock.calls).to.have.length(0)
        const request = responsesCreate.mock.calls[0]?.[0]
        expect(request).to.deep.include({
            model: "kimi-k3.1-pro",
            stream: true,
            instructions: "system prompt",
            max_output_tokens: 128_000,
        })
        expect(request.reasoning).to.deep.equal({ effort: "high" })
        expect(request.tools).to.deep.equal([
            {
                type: "function",
                name: "read_file",
                description: "Read a file",
                parameters: { type: "object", properties: {} },
                strict: false,
            },
        ])
        expect(request.input).to.deep.equal([{ role: "user", content: [{ type: "input_text", text: "hi" }] }])
        expect(chunks.some((chunk) => chunk.type === "text" && chunk.text === "hi")).to.equal(true)
        expect(chunks.find((chunk) => chunk.type === "usage")?.inputTokens).to.equal(30)
    })

    it("uses the Anthropic Messages protocol with system cache control, effort and converted tools", async () => {
        const handler = new MoonshotHandler({
            profile: makeProfile({ apiFormat: ApiFormat.ANTHROPIC_CHAT }),
            mode: "act",
        })
        const messagesCreate = vi
            .fn()
            .mockResolvedValue(
                createStream([{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hi" } }]),
            )
        ;(handler as unknown as { anthropicClient?: unknown }).anthropicClient = {
            messages: { create: messagesCreate },
        }

        const chunks = await collect(handler, undefined, TOOLS)

        const request = messagesCreate.mock.calls[0]?.[0]
        expect(request.model).to.equal("kimi-k3.1-pro")
        expect(request.max_tokens).to.equal(128_000)
        expect(request.stream).to.equal(true)
        expect(request.system).to.deep.equal([{ type: "text", text: "system prompt", cache_control: { type: "ephemeral" } }])
        expect(request.tools).to.deep.equal([
            { name: "read_file", description: "Read a file", input_schema: { type: "object", properties: {} } },
        ])
        expect(request.output_config).to.deep.equal({ effort: "max" })
        expect(request.thinking).to.equal(undefined)
        expect(chunks.some((chunk) => chunk.type === "text" && chunk.text === "hi")).to.equal(true)
    })

    it("targets the regional OpenAI and Anthropic endpoints", () => {
        const international = new MoonshotHandler({ profile: makeProfile(), mode: "act" })
        expect((international as unknown as { ensureClient: () => { baseURL?: string } }).ensureClient().baseURL).to.equal(
            "https://api.moonshot.ai/v1",
        )
        expect(
            (international as unknown as { ensureAnthropicClient: () => { baseURL?: string } }).ensureAnthropicClient().baseURL,
        ).to.equal("https://api.moonshot.ai/anthropic")

        const china = new MoonshotHandler({ profile: makeProfile({ moonshotApiLine: "china" }), mode: "act" })
        expect((china as unknown as { ensureClient: () => { baseURL?: string } }).ensureClient().baseURL).to.equal(
            "https://api.moonshot.cn/v1",
        )
        expect(
            (china as unknown as { ensureAnthropicClient: () => { baseURL?: string } }).ensureAnthropicClient().baseURL,
        ).to.equal("https://api.moonshot.cn/anthropic")
    })

    it("derives the Anthropic endpoint from a custom base url that carries /v1", () => {
        const handler = new MoonshotHandler({
            profile: makeProfile({}, { baseUrl: "https://proxy.example.com/v1" }),
            mode: "act",
        })

        expect((handler as unknown as { ensureClient: () => { baseURL?: string } }).ensureClient().baseURL).to.equal(
            "https://proxy.example.com/v1",
        )
        expect(
            (handler as unknown as { ensureAnthropicClient: () => { baseURL?: string } }).ensureAnthropicClient().baseURL,
        ).to.equal("https://proxy.example.com/anthropic")
    })

    it("selects, prioritizes and validates the configured API format", () => {
        const defaultHandler = new MoonshotHandler({ profile: makeProfile(), mode: "act" })
        expect(defaultHandler.getSelectedApiFormat()).to.equal(ApiFormat.OPENAI_CHAT)
        expect(defaultHandler.getModel().info.apiFormats?.[0]).to.equal(ApiFormat.OPENAI_CHAT)

        const responses = new MoonshotHandler({
            profile: makeProfile({ apiFormat: ApiFormat.OPENAI_RESPONSES }),
            mode: "act",
        })
        expect(responses.getSelectedApiFormat()).to.equal(ApiFormat.OPENAI_RESPONSES)
        expect(responses.getModel().info.apiFormats?.[0]).to.equal(ApiFormat.OPENAI_RESPONSES)

        const unsupported = new MoonshotHandler({
            profile: makeProfile({ apiFormat: ApiFormat.GEMINI_CHAT }),
            mode: "act",
        })
        expect(unsupported.getSelectedApiFormat()).to.equal(ApiFormat.OPENAI_CHAT)
    })
})

describe("Moonshot model catalog", () => {
    it("declares only the served K3 models with all three protocols and tool support", () => {
        expect(Object.keys(moonshotModels).sort()).to.deep.equal(["kimi-k3", "kimi-k3.1-pro", "kimi-k3.1-pro-highspeed"])

        for (const model of Object.values(moonshotModels)) {
            expect(model.capabilities?.supportsTools).to.equal(true)
            expect(model.capabilities?.thinking).to.deep.equal({
                supported: true,
                mode: "effort",
                effortLevels: ["low", "high", "max"],
                defaultEnabled: true,
                defaultEffort: "max",
                canDisable: false,
            })
            expect(model.apiFormats).to.deep.equal([ApiFormat.OPENAI_CHAT, ApiFormat.OPENAI_RESPONSES, ApiFormat.ANTHROPIC_CHAT])
        }
        expect(moonshotModels["kimi-k2-thinking"]).to.equal(undefined)
    })
})
