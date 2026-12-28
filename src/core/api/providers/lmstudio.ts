import { type ModelInfo } from "@shared/api"
import { resolveRuntimeModel } from "@shared/providers/profile-model-info"
import OpenAI from "openai"
import type { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"
import { ClineStorageMessage } from "@/shared/messages/content"
import { createOpenAIClient } from "@/shared/net"
import { ApiHandler, type ApiHandlerContext } from "../ApiHandler"
import { withRetry } from "../retry"
import { convertToOpenAiMessages } from "../transform/openai-format"
import type { ApiStream } from "../transform/stream"
import { getOpenAIToolParams, ToolCallProcessor } from "../transform/tool-call-processor"
import { splitInclusiveInputUsage } from "../transform/usage-normalization"

export class LmStudioHandler extends ApiHandler {
    private client: OpenAI | undefined

    constructor(private ctx: ApiHandlerContext) {
        super()
    }

    private get baseUrl() {
        return this.ctx.profile.baseUrl
    }

    private ensureClient(): OpenAI {
        if (!this.client) {
            try {
                this.client = createOpenAIClient({
                    // Docs on the new v0 api endpoint: https://lmstudio.ai/docs/app/api/endpoints/rest
                    baseURL: new URL("api/v0", this.baseUrl || "http://localhost:1234").toString(),
                    apiKey: "noop",
                })
            } catch (error) {
                throw new Error(`Error creating LM Studio client: ${error.message}`)
            }
        }
        return this.client
    }

    @withRetry({ retryAllErrors: true })
    async *createMessage(systemPrompt: string, messages: ClineStorageMessage[], tools?: OpenAITool[]): ApiStream {
        const client = this.ensureClient()
        const openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ]

        try {
            const model = this.getModel()
            const maxTokens = model.info.capabilities?.maxTokens
            const sentAtMs = Date.now()
            const stream = await client.chat.completions.create({
                model: model.id,
                messages: openAiMessages,
                stream: true,
                stream_options: { include_usage: true },
                // The v0 server loads context separately. Only the generation limit belongs in chat requests.
                ...(maxTokens && maxTokens > 0 ? { max_tokens: maxTokens } : {}),
                ...getOpenAIToolParams(tools),
            })

            const toolCallProcessor = new ToolCallProcessor()

            for await (const chunk of stream) {
                const choice = chunk.choices?.[0]
                const delta = choice?.delta
                if (delta?.content) {
                    yield {
                        type: "text",
                        text: delta.content,
                    }
                }
                if (delta && "reasoning_content" in delta && delta.reasoning_content) {
                    yield {
                        type: "reasoning",
                        reasoning: (delta.reasoning_content as string | undefined) || "",
                    }
                }

                if (delta?.tool_calls) {
                    yield* toolCallProcessor.processToolCallDeltas(delta.tool_calls)
                }

                if (chunk.usage) {
                    const inputUsage = splitInclusiveInputUsage({
                        totalInputTokens: chunk.usage.prompt_tokens,
                        cacheReadTokens: chunk.usage.prompt_tokens_details?.cached_tokens,
                    })
                    const tokens = { ...inputUsage, outputTokens: chunk.usage.completion_tokens || 0 }
                    const cost = ApiHandler.calculateUsageCost(model.info.pricing, tokens, sentAtMs)
                    yield {
                        type: "usage",
                        ...tokens,
                        ...(cost.kind === "calculated" ? { totalCost: cost.amount, currency: cost.currency } : {}),
                    }
                }
            }
        } catch {
            // LM Studio doesn't return an error code/body for now
            throw new Error(
                "Please check the LM Studio developer logs to debug what went wrong. You may need to load the model with a larger context length to work with Cline's prompts. Alternatively, try enabling Compact Prompt in your settings when working with a limited context window.",
            )
        }
    }

    getModel(): { id: string; info: ModelInfo } {
        return resolveRuntimeModel(this.ctx.profile)
    }
}
