import { Anthropic } from "@anthropic-ai/sdk"
import { readLocalUsageSnapshot } from "@core/metrics/LocalUsageSnapshot"
import { moonshotBaseUrl, moonshotBilling } from "@shared/providers/moonshot-endpoint"
import { resolveRuntimeModel } from "@shared/providers/profile-model-info"
import { shouldVisitLoopbackUrlDirectly } from "@utils/e2e-loopback-visit"
import OpenAI from "openai"
import type { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"
import { z } from "zod"
import { buildExternalBasicHeaders } from "@/services/EnvUtils"
import { ModelInfo, moonshotDefaultModelId, moonshotModels } from "@/shared/api"
import { ClineStorageMessage } from "@/shared/messages/content"
import { createOpenAIClient, fetch, providerFetch } from "@/shared/net"
import { ApiFormat } from "@/shared/proto/dline/models/metadata"
import { prioritizeApiFormat, resolveApiFormat } from "@/shared/providers/api-format"
import { type AccountUsage, ApiHandler, ApiHandlerContext, type ApiRequestOptions } from "../ApiHandler"
import { withRetry } from "../retry"
import { getOpenAIChatOutputLimitError } from "../stream/OutputLimitExceededError"
import { sanitizeAnthropicMessages } from "../transform/anthropic-format"
import { convertToOpenAiMessages } from "../transform/openai-format"
import { convertToOpenAIResponsesTools, projectToOpenAIResponsesInput } from "../transform/openai-response-format"
import { ApiStream } from "../transform/stream"
import { getOpenAIToolParams, ToolCallProcessor } from "../transform/tool-call-processor"
import { chatReasoningTokens, splitInclusiveInputUsage } from "../transform/usage-normalization"
import { convertOpenAIToolsToAnthropicTools, handleAnthropicMessagesApiStreamResponse } from "../utils/messages_api_support"
import { handleResponsesApiStreamResponse } from "../utils/responses_api_support"
import { encodeOpenAIChatReasoning, resolveOpenAIReasoningEffort } from "./openai/reasoning"

/** The SDK's closed effort union; the model-declared level is validated before it reaches this cast. */
type ChatReasoningEffort = NonNullable<OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"]>
type ResponsesReasoningEffort = NonNullable<NonNullable<OpenAI.Responses.ResponseCreateParams["reasoning"]>["effort"]>

// Kimi's Chat Completions usage reports cache reads at the top level of `usage`.
interface MoonshotUsage extends OpenAI.CompletionUsage {
    cached_tokens?: number
}

const balanceResponse = z.object({
    code: z.literal(0),
    status: z.literal(true),
    data: z.object({
        available_balance: z.number().finite(),
        cash_balance: z.number().finite(),
        voucher_balance: z.number().finite().nonnegative(),
    }),
})
const BALANCE_TIMEOUT_MS = 15_000

function billingTarget(profile: ApiHandlerContext["profile"]) {
    if (process.env.E2E_TEST !== "true") return moonshotBilling(profile)
    // Tests may use only their own explicitly selected loopback gateway, never redirect a live Profile's key.
    const mock = process.env.DLINE_E2E_MOONSHOT_BASE_URL
    if (!mock || mock !== profile.baseUrl || !shouldVisitLoopbackUrlDirectly(mock, process.env)) return undefined
    return { url: `${mock}/users/me/balance`, currency: profile.moonshot?.moonshotApiLine === "china" ? "CNY" : "USD" }
}

export class MoonshotHandler extends ApiHandler {
    private balanceController?: AbortController
    private client: OpenAI | undefined
    private anthropicClient: Anthropic | undefined
    private requestController: AbortController | undefined

    constructor(private ctx: ApiHandlerContext) {
        super()
    }

    override getProviderId(): string {
        return this.ctx.profile.provider
    }

    private get config() {
        return this.ctx.profile.moonshot
    }
    private get apiKey() {
        return this.ctx.profile.apiKey
    }

    private getOpenAiBaseUrl(): string {
        return moonshotBaseUrl(this.ctx.profile)
    }

    /** Kimi serves Anthropic Messages under `<root>/anthropic`, while the profile base URL points at `<root>/v1`. */
    private getAnthropicBaseUrl(): string {
        const baseUrl = this.getOpenAiBaseUrl().replace(/\/+$/, "")
        if (baseUrl.endsWith("/anthropic")) return baseUrl
        return `${baseUrl.replace(/\/v1$/, "")}/anthropic`
    }

    private ensureClient(): OpenAI {
        if (!this.client) {
            if (!this.apiKey) {
                throw new Error("Moonshot API key is required")
            }
            try {
                this.client = createOpenAIClient({
                    baseURL: this.getOpenAiBaseUrl(),
                    apiKey: this.apiKey,
                    timeout: this.ctx.requestTimeoutMs,
                })
            } catch (error) {
                throw new Error(`Error creating Moonshot client: ${error.message}`)
            }
        }
        return this.client
    }

    private ensureAnthropicClient(): Anthropic {
        if (!this.anthropicClient) {
            if (!this.apiKey) {
                throw new Error("Moonshot API key is required")
            }
            this.anthropicClient = new Anthropic({
                baseURL: this.getAnthropicBaseUrl(),
                apiKey: this.apiKey,
                defaultHeaders: buildExternalBasicHeaders(),
                fetch: providerFetch,
                timeout: this.ctx.requestTimeoutMs,
                maxRetries: 0,
            })
        }
        return this.anthropicClient
    }

    /** Expose the negotiated protocol so routing judges the same wire format. */
    override getSelectedApiFormat(): ApiFormat {
        return resolveApiFormat(this.config?.apiFormat, this.getBaseModel().info, ApiFormat.OPENAI_CHAT)
    }

    private getBaseModel(): { id: string; info: ModelInfo } {
        return resolveRuntimeModel(this.ctx.profile, { models: moonshotModels, defaultModelId: moonshotDefaultModelId })
    }

    getModel(): { id: string; info: ModelInfo } {
        const model = this.getBaseModel()
        return {
            ...model,
            info: prioritizeApiFormat(model.info, this.getSelectedApiFormat()),
        }
    }

    private resolveMaxOutputTokens(model: { info: ModelInfo }, options: ApiRequestOptions | undefined) {
        return options?.generation?.purpose === "compaction"
            ? options.generation.maxOutputTokens
            : model.info.capabilities?.maxTokens
    }

    @withRetry()
    async *createMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools?: OpenAITool[],
        options?: ApiRequestOptions,
    ): ApiStream {
        this.requestController?.abort()
        const requestController = new AbortController()
        this.requestController = requestController
        try {
            switch (this.getSelectedApiFormat()) {
                case ApiFormat.OPENAI_RESPONSES:
                    yield* this.createResponsesMessage(systemPrompt, messages, tools, options, requestController.signal)
                    break
                case ApiFormat.ANTHROPIC_CHAT:
                    yield* this.createAnthropicMessage(systemPrompt, messages, tools, options, requestController.signal)
                    break
                default:
                    yield* this.createChatMessage(systemPrompt, messages, tools, options, requestController.signal)
            }
        } finally {
            if (this.requestController === requestController) {
                this.requestController = undefined
            }
        }
    }

    override abort(): void {
        this.requestController?.abort()
        this.balanceController?.abort()
        this.balanceController = undefined
    }

    override async getAccountUsage(): Promise<AccountUsage | undefined> {
        const key = this.apiKey?.trim()
        const billing = billingTarget(this.ctx.profile)
        if (!key || !billing) return undefined

        this.balanceController?.abort()
        const controller = new AbortController()
        this.balanceController = controller
        const timeoutMs = Math.min(this.ctx.requestTimeoutMs ?? BALANCE_TIMEOUT_MS, BALANCE_TIMEOUT_MS)
        const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutMs))
        const { currency } = billing
        try {
            const response = await fetch(billing.url, {
                headers: { ...buildExternalBasicHeaders(), Authorization: `Bearer ${key}` },
                signal: controller.signal,
                redirect: "error",
            })
            if (!response.ok) {
                await response.body?.cancel().catch(() => undefined)
                const lastError = `Moonshot balance request failed (HTTP ${response.status})`
                return response.status === 401 || response.status === 403
                    ? { currency, isAvailable: false, lastError: `${lastError}. Check the API key and region.` }
                    : { currency, lastError }
            }
            const parsed = balanceResponse.safeParse(await response.json())
            if (!parsed.success) return { currency, lastError: "Invalid Moonshot balance response" }
            const balance = parsed.data.data
            // Cash can be negative; the provider's available balance is not always cash plus vouchers.
            return {
                currency,
                remainingBalance: balance.available_balance,
                toppedUpBalance: balance.cash_balance,
                grantedBalance: balance.voucher_balance,
                isAvailable: balance.available_balance > 0,
                local: await readLocalUsageSnapshot(this.ctx.profile.id),
            }
        } catch {
            if (this.balanceController !== controller) return undefined
            return {
                currency,
                lastError: controller.signal.aborted ? "Moonshot balance request timed out" : "Moonshot balance request failed",
            }
        } finally {
            clearTimeout(timeout)
            if (this.balanceController === controller) this.balanceController = undefined
        }
    }

    /** Used by the shared retry decorator to make backoff cancellation-aware. */
    getRetrySignal(): AbortSignal | undefined {
        return this.requestController?.signal
    }

    private async *createChatMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools: OpenAITool[] | undefined,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): ApiStream {
        const client = this.ensureClient()
        const model = this.getModel()
        const maxOutputTokens = this.resolveMaxOutputTokens(model, options)
        const openAiMessages: OpenAI.Chat.ChatCompletionMessageParam[] = [
            { role: "system", content: systemPrompt },
            ...convertToOpenAiMessages(messages),
        ]
        const chatReasoning = encodeOpenAIChatReasoning(model.info.capabilities, this.config?.reasoning)
        const sentAtMs = Date.now()
        const stream = await client.chat.completions.create(
            {
                model: model.id,
                messages: openAiMessages,
                ...(maxOutputTokens ? { max_tokens: maxOutputTokens } : {}),
                ...(chatReasoning.reasoning_effort
                    ? { reasoning_effort: chatReasoning.reasoning_effort as ChatReasoningEffort }
                    : {}),
                stream: true,
                stream_options: { include_usage: true },
                ...getOpenAIToolParams(tools),
            },
            { signal },
        )

        const toolCallProcessor = new ToolCallProcessor()

        for await (const chunk of stream) {
            const delta = chunk.choices?.[0]?.delta
            if (delta?.content) {
                yield {
                    type: "text",
                    text: delta.content,
                }
            }

            if (delta?.tool_calls) {
                yield* toolCallProcessor.processToolCallDeltas(delta.tool_calls)
            }

            if (delta && "reasoning_content" in delta && delta.reasoning_content) {
                yield {
                    type: "reasoning",
                    reasoning: (delta.reasoning_content as string | undefined) || "",
                }
            }

            if (chunk.usage) {
                const usage = chunk.usage as MoonshotUsage
                const inputUsage = splitInclusiveInputUsage({
                    totalInputTokens: usage.prompt_tokens,
                    cacheReadTokens: usage.cached_tokens,
                })
                const thoughtsTokenCount = chatReasoningTokens(usage)
                const tokens = {
                    ...inputUsage,
                    outputTokens: usage.completion_tokens || 0,
                    ...(thoughtsTokenCount === undefined ? {} : { thoughtsTokenCount }),
                }
                const cost = ApiHandler.calculateUsageCost(model.info.pricing, tokens, sentAtMs)
                yield {
                    type: "usage",
                    ...tokens,
                    ...(cost.kind === "calculated" ? { totalCost: cost.amount, currency: cost.currency } : {}),
                }
            }

            const outputLimitError = getOpenAIChatOutputLimitError(chunk.choices?.[0]?.finish_reason)
            if (outputLimitError) {
                throw outputLimitError
            }
        }
    }

    private async *createResponsesMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools: OpenAITool[] | undefined,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): ApiStream {
        const client = this.ensureClient()
        const model = this.getModel()
        const maxOutputTokens = this.resolveMaxOutputTokens(model, options)
        const responseTools: OpenAI.Responses.Tool[] = convertToOpenAIResponsesTools(tools) ?? []
        const effort = resolveOpenAIReasoningEffort(model.info.capabilities, this.config?.reasoning)
        const params: OpenAI.Responses.ResponseCreateParamsStreaming = {
            model: model.id,
            instructions: systemPrompt,
            input: projectToOpenAIResponsesInput(messages),
            stream: true,
            ...(responseTools.length ? { tools: responseTools } : {}),
            ...(effort && effort !== "none" ? { reasoning: { effort: effort as ResponsesReasoningEffort } } : {}),
            ...(typeof maxOutputTokens === "number" && maxOutputTokens > 0 ? { max_output_tokens: maxOutputTokens } : {}),
        }
        const sentAtMs = Date.now()
        const stream = await client.responses.create(params, { signal })
        yield* handleResponsesApiStreamResponse(stream, model.info, sentAtMs)
    }

    private async *createAnthropicMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools: OpenAITool[] | undefined,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): ApiStream {
        const client = this.ensureAnthropicClient()
        const model = this.getModel()
        const supportsPromptCache = model.info.capabilities?.supportsPromptCache ?? false
        const maxOutputTokens = this.resolveMaxOutputTokens(model, options)
        const effort = resolveOpenAIReasoningEffort(model.info.capabilities, this.config?.reasoning)
        const request = {
            model: model.id,
            max_tokens: maxOutputTokens ?? 8192,
            system: [
                {
                    type: "text" as const,
                    text: systemPrompt,
                    ...(supportsPromptCache ? { cache_control: { type: "ephemeral" as const } } : {}),
                },
            ],
            messages: sanitizeAnthropicMessages(messages, supportsPromptCache),
            tools: convertOpenAIToolsToAnthropicTools(tools),
            stream: true as const,
            ...(effort && effort !== "none" ? { output_config: { effort } } : {}),
        }
        const sentAtMs = Date.now()
        const stream = await client.messages.create(request as Anthropic.MessageCreateParamsStreaming, { signal })
        yield* handleAnthropicMessagesApiStreamResponse(stream, undefined, { pricing: model.info.pricing, sentAtMs })
    }
}
