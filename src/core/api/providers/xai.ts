import { ModelInfo, xaiDefaultModelId, xaiModels } from "@shared/api"
import { ApiFormat, ServerTool } from "@shared/proto/dline/models/metadata"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { prioritizeApiFormat, resolveApiFormat } from "@shared/providers/api-format"
import { resolveRuntimeModel } from "@shared/providers/profile-model-info"
import OpenAI from "openai"
import type { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"
import { ClineError } from "@/services/error"
import { ClineStorageMessage, type HostedToolReplayProtocol } from "@/shared/messages/content"
import { createOpenAIClient } from "@/shared/net"
import { ApiHandler, ApiHandlerContext, type ApiRequestOptions } from "../ApiHandler"
import { withRetry } from "../retry"
import { getOpenAIChatOutputLimitError } from "../stream/OutputLimitExceededError"
import { convertToOpenAiMessages } from "../transform/openai-format"
import {
    convertToOpenAIResponsesInput,
    convertToOpenAIResponsesTools,
    declaredResponsesHostedToolNames,
} from "../transform/openai-response-format"
import { normalizeOpenAIFinishReason } from "../transform/stop-reason"
import { ApiStream, type ApiStreamUsageChunk } from "../transform/stream"
import { getOpenAIToolParams, ToolCallProcessor } from "../transform/tool-call-processor"
import { chatReasoningTokens, splitInclusiveInputUsage } from "../transform/usage-normalization"
import { handleResponsesApiStreamResponse } from "../utils/responses_api_support"
import { encodeOpenAIChatReasoning, encodeOpenAIResponsesReasoning } from "./openai/reasoning"

const XAI_DEFAULT_BASE_URL = "https://api.x.ai/v1"

/** 1 USD = 10,000,000,000 ticks (10^10), per https://docs.x.ai/developers/cost-tracking. */
const XAI_USD_TICKS_PER_DOLLAR = 10_000_000_000
const XAI_NANO_USD_PER_DOLLAR = 1_000_000_000

/** The SDK's closed effort union; model-declared levels are validated before reaching this cast. */
type ChatReasoningEffort = NonNullable<OpenAI.Chat.ChatCompletionCreateParams["reasoning_effort"]>

interface XaiChatUsage extends OpenAI.Completions.CompletionUsage {
    cost_in_usd_ticks?: number | null
    cost_in_nano_usd?: number | null
    prompt_cache_miss_tokens?: number
}

/**
 * Read the authoritative per-request USD charge xAI reports in `usage`.
 *
 * `cost_in_usd_ticks` is returned on every Responses and Chat Completions payload
 * and covers long-context tiering, prompt-cache discounts and server-side tools.
 * Returning `undefined` when absent lets the caller fall back to the local price table.
 */
export function readXaiReportedCost(usage: unknown): Pick<ApiStreamUsageChunk, "totalCost" | "currency"> | undefined {
    if (typeof usage !== "object" || usage === null) return undefined
    const record = usage as { cost_in_usd_ticks?: unknown; cost_in_nano_usd?: unknown }
    if (
        typeof record.cost_in_usd_ticks === "number" &&
        Number.isFinite(record.cost_in_usd_ticks) &&
        record.cost_in_usd_ticks >= 0
    ) {
        return { totalCost: record.cost_in_usd_ticks / XAI_USD_TICKS_PER_DOLLAR, currency: "USD" }
    }
    if (typeof record.cost_in_nano_usd === "number" && Number.isFinite(record.cost_in_nano_usd) && record.cost_in_nano_usd >= 0) {
        return { totalCost: record.cost_in_nano_usd / XAI_NANO_USD_PER_DOLLAR, currency: "USD" }
    }
    return undefined
}

function readHeaderValue(headers: unknown, name: string): string | undefined {
    if (!headers || typeof headers !== "object") return undefined
    if ("get" in headers && typeof (headers as { get?: unknown }).get === "function") {
        const value = (headers as { get: (key: string) => string | null }).get(name)
        return typeof value === "string" && value.trim() ? value.trim() : undefined
    }
    const target = name.toLowerCase()
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (key.toLowerCase() === target && typeof value === "string" && value.trim()) {
            return value.trim()
        }
    }
    return undefined
}

export function sanitizeXaiErrorMessage(message: string, secrets: readonly (string | undefined)[] = []): string {
    let cleaned = message
        .replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]")
        .replace(
            /(\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|authorization)\b(?:["']?\s*[:=]\s*["']?))([^"'&,\s}\]]+)/gi,
            "$1[REDACTED]",
        )
    for (const secret of secrets) {
        if (secret && secret.length >= 6) {
            cleaned = cleaned.replaceAll(secret, "[REDACTED]")
        }
    }
    return cleaned
}

export interface XaiProtocolOptions {
    readonly providerId: string
    readonly config: ApiProfile["xai"]
    readonly models: Record<string, ModelInfo>
    readonly defaultModelId: string
    /** API-key profiles report USD charges; subscription profiles omit per-task USD costs. */
    readonly includeUsageCost: boolean
}

export interface XaiStatusErrorMapping {
    readonly code?: string
    readonly message: string
    readonly details?: Record<string, unknown>
}

/**
 * Shared xAI Responses API + Chat Completions protocol handler.
 *
 * Mirrors the OpenAiProtocolHandler / AzureOpenAiHandler split: subclasses own
 * authentication, endpoint selection, subscription usage and provider-specific
 * error messaging while sharing request encoding, streaming, hosted web search
 * replay and token normalization.
 */
export abstract class XaiProtocolHandler extends ApiHandler {
    protected requestController: AbortController | undefined

    constructor(
        protected readonly ctx: ApiHandlerContext,
        protected readonly protocolOptions: XaiProtocolOptions,
    ) {
        super()
    }

    override getProviderId(): string {
        return this.ctx.profile.provider || this.protocolOptions.providerId
    }

    protected get providerConfig(): ApiProfile["xai"] {
        return this.protocolOptions.config
    }

    /** Expose the negotiated protocol so routing and prompt projection judge the same wire format. */
    override getSelectedApiFormat(): ApiFormat {
        return resolveApiFormat(this.providerConfig?.apiFormat, this.getBaseModel().info, ApiFormat.OPENAI_RESPONSES)
    }

    override supportsServerTool(tool: ServerTool): boolean {
        return tool === ServerTool.WEB_SEARCH && this.getSelectedApiFormat() === ApiFormat.OPENAI_RESPONSES
    }

    /** Hosted Web Search calls ran on Responses go back verbatim; Chat Completions has none to replay. */
    override getHostedToolReplayProtocol(): HostedToolReplayProtocol | undefined {
        return this.getSelectedApiFormat() === ApiFormat.OPENAI_RESPONSES ? "openai_responses" : undefined
    }

    protected getBaseModel(): { id: string; info: ModelInfo } {
        return resolveRuntimeModel(this.ctx.profile, {
            models: this.protocolOptions.models,
            defaultModelId: this.protocolOptions.defaultModelId,
        })
    }

    getModel(): { id: string; info: ModelInfo } {
        const model = this.getBaseModel()
        return {
            ...model,
            info: prioritizeApiFormat(model.info, this.getSelectedApiFormat()),
        }
    }

    protected resolveMaxOutputTokens(model: { info: ModelInfo }, options: ApiRequestOptions | undefined): number | undefined {
        const limit =
            options?.generation?.purpose === "compaction"
                ? options.generation.maxOutputTokens
                : model.info.capabilities?.maxTokens
        return typeof limit === "number" && Number.isFinite(limit) && limit > 0 ? limit : undefined
    }

    protected resolveTemperature(model: { info: ModelInfo }): number | undefined {
        const temperature = model.info.capabilities?.temperature
        return typeof temperature === "number" && Number.isFinite(temperature) ? temperature : undefined
    }

    protected resolvePromptCacheKey(options: ApiRequestOptions | undefined): string | undefined {
        return options?.taskNamespace || this.ctx.ulid || undefined
    }

    protected async *streamProtocolMessage(
        client: OpenAI,
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools: OpenAITool[] | undefined,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): ApiStream {
        if (this.getSelectedApiFormat() === ApiFormat.OPENAI_RESPONSES) {
            yield* this.streamResponsesMessage(client, systemPrompt, messages, tools, options, signal)
        } else {
            yield* this.streamChatMessage(client, systemPrompt, messages, tools, options, signal)
        }
    }

    private async *streamResponsesMessage(
        client: OpenAI,
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools: OpenAITool[] | undefined,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): ApiStream {
        const model = this.getModel()
        const hostedWebSearch = options?.serverTools?.includes(ServerTool.WEB_SEARCH) === true
        const replayHostedTools = declaredResponsesHostedToolNames(options?.serverTools)
        const { input } = convertToOpenAIResponsesInput(messages, {
            usePreviousResponseId: false,
            replayHostedTools,
        })
        const localTools = hostedWebSearch
            ? tools?.filter((tool) => tool.type !== "function" || tool.function.name !== "web_search")
            : tools
        const responseTools: OpenAI.Responses.Tool[] = convertToOpenAIResponsesTools(localTools) ?? []
        if (hostedWebSearch) {
            responseTools.push({ type: "web_search" })
        }
        const reasoning = encodeOpenAIResponsesReasoning(model.info.capabilities, this.providerConfig?.reasoning)
        const reasoningActive = model.info.capabilities?.supportsReasoning !== false && reasoning?.effort !== "none"
        // xAI Responses API rejects OpenAI-only web_search_call.* include values;
        // inline url_citation annotations are returned by default.
        const include: OpenAI.Responses.ResponseIncludable[] = []
        if (reasoningActive) {
            include.push("reasoning.encrypted_content")
        }
        const maxOutputTokens = this.resolveMaxOutputTokens(model, options)
        const temperature = this.resolveTemperature(model)
        const promptCacheKey = this.resolvePromptCacheKey(options)

        const params: OpenAI.Responses.ResponseCreateParamsStreaming = {
            model: model.id,
            instructions: systemPrompt,
            input,
            stream: true,
            store: false,
            ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
            ...(responseTools.length ? { tools: responseTools } : {}),
            ...(include.length ? { include } : {}),
            ...(reasoning ? { reasoning } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
            ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
        }

        const sentAtMs = Date.now()
        const stream = await client.responses.create(params, { signal })
        const usageModelInfo = this.protocolOptions.includeUsageCost ? model.info : { ...model.info, pricing: undefined }
        const costReader = this.protocolOptions.includeUsageCost ? readXaiReportedCost : undefined
        yield* handleResponsesApiStreamResponse(stream, usageModelInfo, sentAtMs, costReader)
    }

    private async *streamChatMessage(
        client: OpenAI,
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools: OpenAITool[] | undefined,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): ApiStream {
        const model = this.getModel()
        const maxOutputTokens = this.resolveMaxOutputTokens(model, options)
        const temperature = this.resolveTemperature(model)
        const promptCacheKey = this.resolvePromptCacheKey(options)
        const chatReasoning = encodeOpenAIChatReasoning(model.info.capabilities, this.providerConfig?.reasoning)

        const requestParams: OpenAI.Chat.ChatCompletionCreateParamsStreaming & { prompt_cache_key?: string } = {
            model: model.id,
            messages: [{ role: "system", content: systemPrompt }, ...convertToOpenAiMessages(messages)],
            stream: true,
            stream_options: { include_usage: true },
            ...(maxOutputTokens !== undefined ? { max_completion_tokens: maxOutputTokens } : {}),
            ...(temperature !== undefined ? { temperature } : {}),
            ...(chatReasoning.reasoning_effort
                ? { reasoning_effort: chatReasoning.reasoning_effort as ChatReasoningEffort }
                : {}),
            ...(promptCacheKey ? { prompt_cache_key: promptCacheKey } : {}),
            ...getOpenAIToolParams(tools),
        }

        const sentAtMs = Date.now()
        const stream = await client.chat.completions.create(requestParams, { signal })
        const toolCallProcessor = new ToolCallProcessor()
        let stopReason: ReturnType<typeof normalizeOpenAIFinishReason>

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

            stopReason = normalizeOpenAIFinishReason(chunk.choices?.[0]?.finish_reason) ?? stopReason

            if (chunk.usage) {
                const usage = chunk.usage as XaiChatUsage
                const inputUsage = splitInclusiveInputUsage({
                    totalInputTokens: usage.prompt_tokens,
                    cacheReadTokens: usage.prompt_tokens_details?.cached_tokens,
                    cacheWriteTokens: usage.prompt_cache_miss_tokens,
                })
                const thoughtsTokenCount = chatReasoningTokens(usage)
                const rawCompletionTokens = usage.completion_tokens || 0
                // xAI Chat Completions historically reports `completion_tokens` excluding
                // `reasoning_tokens` (`prompt + completion + reasoning === total`), whereas
                // Dline's canonical `outputTokens` includes `thoughtsTokenCount`.
                const completionExcludesReasoning =
                    thoughtsTokenCount !== undefined &&
                    thoughtsTokenCount > 0 &&
                    typeof usage.total_tokens === "number" &&
                    usage.prompt_tokens + rawCompletionTokens + thoughtsTokenCount === usage.total_tokens
                const outputTokens = completionExcludesReasoning ? rawCompletionTokens + thoughtsTokenCount : rawCompletionTokens
                const tokens = {
                    ...inputUsage,
                    outputTokens,
                    ...(thoughtsTokenCount === undefined ? {} : { thoughtsTokenCount }),
                }
                let amount: Pick<ApiStreamUsageChunk, "totalCost" | "currency"> | undefined
                if (this.protocolOptions.includeUsageCost) {
                    const reportedCost = readXaiReportedCost(usage)
                    const cost =
                        reportedCost?.totalCost !== undefined
                            ? undefined
                            : ApiHandler.calculateUsageCost(model.info.pricing, tokens, sentAtMs)
                    amount =
                        reportedCost?.totalCost !== undefined
                            ? reportedCost
                            : cost?.kind === "calculated"
                              ? { totalCost: cost.amount, currency: cost.currency }
                              : undefined
                }
                yield {
                    type: "usage",
                    ...tokens,
                    ...amount,
                    ...(stopReason ? { stopReason } : {}),
                }
            }

            const outputLimitError = getOpenAIChatOutputLimitError(chunk.choices?.[0]?.finish_reason)
            if (outputLimitError) {
                throw outputLimitError
            }
        }
    }

    override abort(): void {
        this.requestController?.abort()
    }

    /** Used by the shared retry decorator to make backoff cancellation-aware. */
    getRetrySignal(): AbortSignal | undefined {
        return this.requestController?.signal
    }

    protected getRedactedSecrets(): readonly (string | undefined)[] {
        return []
    }

    protected sanitizeError(message: string): string {
        return sanitizeXaiErrorMessage(message, this.getRedactedSecrets())
    }

    protected mapStatusError(status: number, message: string, retryAfter?: string): XaiStatusErrorMapping | undefined {
        if (status === 401) {
            return {
                code: "unauthorized",
                message: message || "Invalid xAI API key. Verify your key in the xAI Console.",
            }
        }
        if (status === 403) {
            const lower = message.toLowerCase()
            const isCredits = lower.includes("credit") || lower.includes("balance") || lower.includes("billing")
            return {
                code: isCredits ? "insufficient_credits" : "forbidden",
                message: message || "xAI refused the request. Check team permissions, credits, and model access.",
                ...(isCredits ? { details: { current_balance: 0 } } : {}),
            }
        }
        if (status === 404) {
            return {
                code: "not_found",
                message: message || "xAI model or endpoint not found. Verify the selected model and base URL.",
            }
        }
        if (status === 429) {
            const suffix = retryAfter ? ` (retry-after: ${retryAfter})` : ""
            return {
                code: "rate_limit_exceeded",
                message: (message || "xAI rate limit reached. Please retry later.") + suffix,
            }
        }
        return undefined
    }

    /**
     * Map xAI HTTP errors (https://docs.x.ai/developers/debugging) into sanitized ClineError.
     * Raw headers and request payloads are intentionally stripped so credentials never leak.
     */
    override parseError(error: any, modelId?: string): ClineError {
        const status = error?.status ?? error?.statusCode ?? error?.response?.status
        const rawMessage =
            typeof error?.message === "string" && error.message.trim() ? error.message : typeof error === "string" ? error : ""
        const message = this.sanitizeError(rawMessage)
        const requestId =
            error?.requestID ??
            error?.request_id ??
            readHeaderValue(error?.headers, "x-request-id") ??
            readHeaderValue(error?.response?.headers, "x-request-id")
        const retryAfter =
            readHeaderValue(error?.headers, "retry-after") ?? readHeaderValue(error?.response?.headers, "retry-after")
        const providerId = this.protocolOptions.providerId

        if (typeof status === "number") {
            const mapped = this.mapStatusError(status, message, retryAfter)
            if (mapped) {
                return new ClineError(
                    {
                        ...(mapped.code ? { code: mapped.code } : {}),
                        message: mapped.message,
                        status,
                        ...(mapped.details ? { details: mapped.details } : {}),
                        ...(requestId ? { request_id: requestId } : {}),
                    },
                    modelId,
                    providerId,
                )
            }
        }

        const fallbackMessage =
            message || (typeof status === "number" ? `Request failed with status ${status}.` : this.sanitizeError(String(error)))
        return new ClineError(
            {
                code: typeof error?.code === "string" ? error.code : status && status >= 500 ? "provider_error" : undefined,
                message: fallbackMessage,
                ...(typeof status === "number" ? { status } : {}),
                ...(requestId ? { request_id: requestId } : {}),
            },
            modelId,
            providerId,
        )
    }
}

export class XAIHandler extends XaiProtocolHandler {
    private client: OpenAI | undefined

    constructor(ctx: ApiHandlerContext) {
        super(ctx, {
            providerId: "xai",
            config: ctx.profile.xai,
            models: xaiModels,
            defaultModelId: xaiDefaultModelId,
            includeUsageCost: true,
        })
    }

    private get apiKey() {
        return this.ctx.profile.apiKey
    }
    private get baseUrl() {
        return this.ctx.profile.baseUrl
    }

    protected override getRedactedSecrets(): readonly (string | undefined)[] {
        return [this.apiKey]
    }

    private ensureClient(): OpenAI {
        if (!this.client) {
            if (!this.apiKey) {
                throw new Error("xAI API key is required")
            }
            try {
                this.client = createOpenAIClient({
                    baseURL: this.baseUrl || XAI_DEFAULT_BASE_URL,
                    apiKey: this.apiKey,
                    timeout: this.ctx.requestTimeoutMs,
                })
            } catch (error) {
                const detail = this.sanitizeError(error instanceof Error ? error.message : String(error))
                throw new Error(`Error creating xAI client: ${detail}`)
            }
        }
        return this.client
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
            const client = this.ensureClient()
            yield* this.streamProtocolMessage(client, systemPrompt, messages, tools, options, requestController.signal)
        } finally {
            if (this.requestController === requestController) {
                this.requestController = undefined
            }
        }
    }
}
