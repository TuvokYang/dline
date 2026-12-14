import OpenAI from "openai"
import { ModelInfo } from "@/shared/api"
import { ServerTool } from "@/shared/proto/dline/models/metadata"
import { Logger } from "@/shared/services/Logger"
import { ApiHandler } from "../ApiHandler"
import { RetriableError } from "../retry"
import { OutputLimitExceededError } from "../stream/OutputLimitExceededError"
import { createResponsesWebSearchReplay } from "../transform/openai-response-format"
import { createResponsesRegistry, createResponsesToolChunk } from "../transform/responses-identity-registry"
import { ResponsesSummaryText } from "../transform/responses-summary-text"
import { normalizeResponsesStopReason } from "../transform/stop-reason"
import type { ApiRawStreamServerToolChunk, ApiServerToolPhase, ApiStreamUsageChunk } from "../transform/stream"

interface ResponsesInputTokenDetails {
    readonly cache_write_tokens?: number | null
    readonly cache_miss_tokens?: number | null
}

/** Read official Responses cache-write usage while retaining compatible-provider fallback support. */
export function getResponsesCacheWriteTokens(details: ResponsesInputTokenDetails | null | undefined): number {
    return details?.cache_write_tokens ?? details?.cache_miss_tokens ?? 0
}

function createImageGenerationChunk(
    functionId: string,
    phase: ApiServerToolPhase,
    payload?: Pick<ApiRawStreamServerToolChunk, "input" | "result" | "error">,
): ApiRawStreamServerToolChunk {
    return {
        type: "server_tool",
        function_id: functionId,
        provider_metadata: { item_id: functionId },
        tool: ServerTool.IMAGE_GENERATION,
        phase,
        ...payload,
    }
}

function imageGenerationResult(item: any): unknown {
    if (typeof item?.result !== "string" || item.result.length === 0) return undefined
    return {
        b64Json: item.result,
        ...(typeof item.revised_prompt === "string" ? { revisedPrompt: item.revised_prompt } : {}),
    }
}

/** Normalize OpenAI Responses hosted image generation without exposing partial image bytes. */
export function mapResponsesImageGenerationEvent(event: any): ApiRawStreamServerToolChunk | undefined {
    if (event?.type === "response.output_item.added" || event?.type === "response.output_item.done") {
        const item = event.item
        if (item?.type !== "image_generation_call" || typeof item.id !== "string" || item.id.length === 0) return undefined
        if (event.type === "response.output_item.added") {
            return createImageGenerationChunk(item.id, "started")
        }
        return item.status === "failed"
            ? createImageGenerationChunk(item.id, "failed", { error: { code: "provider_error" } })
            : createImageGenerationChunk(item.id, "completed", { result: imageGenerationResult(item) })
    }

    if (
        event?.type !== "response.image_generation_call.in_progress" &&
        event?.type !== "response.image_generation_call.generating" &&
        event?.type !== "response.image_generation_call.completed" &&
        event?.type !== "response.image_generation_call.partial_image"
    ) {
        return undefined
    }
    const functionId = event.item_id
    if (typeof functionId !== "string" || functionId.length === 0) return undefined
    if (event.type === "response.image_generation_call.partial_image") {
        if (typeof event.partial_image_b64 !== "string" || event.partial_image_b64.length === 0) return undefined
        return createImageGenerationChunk(functionId, "preview", {
            result: {
                partialImageB64: event.partial_image_b64,
                sequence: Number.isSafeInteger(event.partial_image_index) ? event.partial_image_index : 0,
            },
        })
    }
    return createImageGenerationChunk(functionId, "in_progress")
}

function createWebSearchChunk(
    functionId: string,
    phase: ApiServerToolPhase,
    payload?: Pick<ApiRawStreamServerToolChunk, "input" | "result" | "error" | "replay">,
): ApiRawStreamServerToolChunk {
    return {
        type: "server_tool",
        function_id: functionId,
        provider_metadata: { item_id: functionId },
        tool: ServerTool.WEB_SEARCH,
        phase,
        ...payload,
    }
}

/** Normalize the provider-native Responses hosted Web Search lifecycle. */
export function mapResponsesWebSearchEvent(event: any): ApiRawStreamServerToolChunk | undefined {
    if (event?.type === "response.output_item.added" || event?.type === "response.output_item.done") {
        const item = event.item
        if (item?.type !== "web_search_call" || typeof item.id !== "string" || item.id.length === 0) {
            return undefined
        }
        if (event.type === "response.output_item.added") {
            return createWebSearchChunk(item.id, "started", { input: item.action })
        }
        // The finished item is the call record later requests send back; Codex keeps failed calls too.
        const replay = createResponsesWebSearchReplay(item)
        return item.status === "failed"
            ? createWebSearchChunk(item.id, "failed", { error: item.action, ...(replay ? { replay } : {}) })
            : createWebSearchChunk(item.id, "completed", {
                  result: {
                      action: item.action,
                      ...(Array.isArray(item.results) ? { results: item.results } : {}),
                  },
                  ...(replay ? { replay } : {}),
              })
    }

    if (
        event?.type !== "response.web_search_call.in_progress" &&
        event?.type !== "response.web_search_call.searching" &&
        event?.type !== "response.web_search_call.completed"
    ) {
        return undefined
    }

    const functionId = event.item_id
    if (typeof functionId !== "string" || functionId.length === 0) {
        return undefined
    }
    const phase: ApiServerToolPhase =
        event.type === "response.web_search_call.in_progress"
            ? "in_progress"
            : event.type === "response.web_search_call.searching"
              ? "searching"
              : "completed"
    return createWebSearchChunk(functionId, phase)
}

// Type that represents the OpenAI ResponseStream with its private properties
// The #private property issue can be resolved by using the AsyncIterable interface
export async function* handleResponsesApiStreamResponse(
    stream: AsyncIterable<OpenAI.Responses.ResponseStreamEvent> & { _request_id?: string | null },
    modelInfo: ModelInfo,
    sentAtMs: number,
    /**
     * Read the amount the gateway itself charged from the raw usage event.
     *
     * A gateway that reports its own charge is authoritative: a price table
     * cannot see peak-hour, long-context, or discount pricing. An absent amount
     * falls back to the model declaration. Currency must belong to that amount.
     */
    readReportedCost?: (usage: unknown) => Pick<ApiStreamUsageChunk, "totalCost" | "currency"> | undefined,
) {
    const identityRegistry = createResponsesRegistry("responses-api-support")
    const summaryText = new ResponsesSummaryText()
    const streamedArgumentItems = new Set<string>()
    const emittedArgumentSnapshots = new Set<string>()
    const completedArgumentItems = new Set<string>()
    const pendingArgumentSnapshots = new Map<string, string>()
    let sawTerminalEvent = false
    let emittedContent = false
    let streamError: string | undefined

    /**
     * Build the error that reports a stream which never reached a terminal event.
     *
     * A retry replays the whole request, so it is only safe before any content
     * reached the caller. Once text or tool arguments have been yielded, a retry
     * would append the same output twice; that case is reported as a plain failure.
     */
    const interruptionError = (message: string): Error => (emittedContent ? new Error(message) : new RetriableError(message))

    /**
     * Project one terminal Responses payload into the unified usage chunk.
     *
     * Reading the payload rather than the event type is what keeps a billed
     * response from losing its tokens: the same usage shape arrives on completed,
     * incomplete and failed responses, and gateways differ on which of those they
     * populate. A turn that stopped early still consumed its input.
     */
    const emitUsage = (response: OpenAI.Responses.Response): ApiStreamUsageChunk | undefined => {
        const usage = response.usage
        if (!usage) return undefined
        const inputTokens = usage.input_tokens || 0
        const outputTokens = usage.output_tokens || 0
        const cacheReadTokens = usage.input_tokens_details?.cached_tokens || 0
        const cacheWriteTokens = getResponsesCacheWriteTokens(usage.input_tokens_details)
        const reasoningTokens = usage.output_tokens_details?.reasoning_tokens || 0
        // Responses `output_tokens` already includes `reasoning_tokens`.
        const reportedCost = readReportedCost?.(usage)
        const nonCachedInputTokens = Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens)
        const cost =
            reportedCost?.totalCost !== undefined
                ? undefined
                : ApiHandler.calculateUsageCost(
                      modelInfo.pricing,
                      {
                          inputTokens: nonCachedInputTokens,
                          outputTokens,
                          cacheWriteTokens,
                          cacheReadTokens,
                          thoughtsTokenCount: reasoningTokens,
                      },
                      sentAtMs,
                  )
        const amount =
            reportedCost?.totalCost !== undefined
                ? reportedCost
                : cost?.kind === "calculated"
                  ? { totalCost: cost.amount, currency: cost.currency }
                  : undefined
        const stopReason = normalizeResponsesStopReason(response.status, response.incomplete_details?.reason)
        return {
            type: "usage",
            inputTokens: nonCachedInputTokens,
            outputTokens: outputTokens,
            cacheWriteTokens: cacheWriteTokens,
            cacheReadTokens: cacheReadTokens,
            thoughtsTokenCount: reasoningTokens,
            ...amount,
            provider_metadata: { response_id: response.id },
            ...(stopReason ? { stopReason } : {}),
        } as const
    }

    try {
        // Process the response stream
        for await (const chunk of stream) {
            // Events that put model output in front of the caller. A retry replays the
            // whole request, so the interruption is only retryable before any of them.
            if (
                chunk.type === "response.output_text.delta" ||
                chunk.type === "response.reasoning_text.delta" ||
                chunk.type === "response.reasoning_summary_text.delta" ||
                chunk.type === "response.reasoning_summary_part.added" ||
                chunk.type === "response.function_call_arguments.delta" ||
                chunk.type === "response.function_call_arguments.done" ||
                chunk.type === "response.output_item.done"
            ) {
                emittedContent = true
            }
            const imageGenerationChunk = mapResponsesImageGenerationEvent(chunk)
            if (imageGenerationChunk) {
                yield imageGenerationChunk
            }
            const webSearchChunk = mapResponsesWebSearchEvent(chunk)
            if (webSearchChunk) {
                yield webSearchChunk
            }

            // Handle different event types from Responses API.
            // Compatible gateways and aborted streams can emit output_item events
            // without an item payload; guard every access instead of crashing on
            // "Cannot read properties of undefined (reading 'type')".
            if (chunk.type === "response.output_item.added") {
                const item = chunk.item
                if (!item) continue
                if (item.type === "function_call" && item.id) {
                    identityRegistry.registerItem({
                        itemId: item.id,
                        functionId: item.call_id,
                        name: item.name,
                    })
                    if (item.arguments) {
                        pendingArgumentSnapshots.set(item.id, item.arguments)
                    }
                }
                if (item.type === "reasoning" && item.encrypted_content && item.id) {
                    // An in-progress reasoning item may carry incomplete encrypted_content. Keep it
                    // for interrupted-stream recovery, but mark it so the consumer refreshes the
                    // same item instead of appending another block.
                    yield {
                        type: "reasoning",
                        provider_metadata: { response_id: item.id },
                        reasoning: "",
                        redacted_data: item.encrypted_content,
                        redacted_phase: "partial",
                    } as const
                }
            }
            if (chunk.type === "response.output_item.done") {
                const item = chunk.item
                if (!item) continue
                if (item.type === "function_call" && item.id) {
                    const identity = identityRegistry.registerItem({
                        itemId: item.id,
                        functionId: item.call_id,
                        name: item.name,
                    })
                    const completedArguments = item.arguments || pendingArgumentSnapshots.get(item.id)
                    if (completedArguments && !streamedArgumentItems.has(item.id) && !emittedArgumentSnapshots.has(item.id)) {
                        emittedArgumentSnapshots.add(item.id)
                        yield createResponsesToolChunk(identity, completedArguments, "delta")
                    }
                    if (!completedArgumentItems.has(item.id)) {
                        completedArgumentItems.add(item.id)
                        yield createResponsesToolChunk(identity, undefined, "completed")
                    }
                    pendingArgumentSnapshots.delete(item.id)
                }
                if (item.type === "reasoning") {
                    yield {
                        type: "reasoning",
                        provider_metadata: { response_id: item.id },
                        details: item.summary,
                        reasoning: "",
                    } as const
                    // The completed item carries the authoritative encrypted payload that a
                    // subsequent request must replay.
                    if (item.encrypted_content && item.id) {
                        yield {
                            type: "reasoning",
                            provider_metadata: { response_id: item.id },
                            reasoning: "",
                            redacted_data: item.encrypted_content,
                            redacted_phase: "final",
                        } as const
                    }
                }
            }
            if (chunk.type === "response.reasoning_summary_part.added") {
                const part = chunk.part
                if (!part) continue
                yield {
                    type: "reasoning",
                    provider_metadata: { response_id: chunk.item_id },
                    reasoning: summaryText.append(part.text, chunk.item_id, chunk.summary_index),
                } as const
            }
            if (chunk.type === "response.reasoning_summary_text.delta") {
                yield {
                    type: "reasoning",
                    provider_metadata: { response_id: chunk.item_id },
                    reasoning: summaryText.append(chunk.delta, chunk.item_id, chunk.summary_index),
                } as const
            }
            if (chunk.type === "response.reasoning_summary_part.done") {
                const part = chunk.part
                if (!part) continue
                yield {
                    type: "reasoning",
                    provider_metadata: { response_id: chunk.item_id },
                    details: part,
                    reasoning: "",
                } as const
            }
            if (chunk.type === "response.output_text.delta") {
                // Handle text content deltas
                if (chunk.delta) {
                    yield {
                        type: "text",
                        provider_metadata: { response_id: chunk.item_id },
                        text: chunk.delta,
                    } as const
                }
            }
            if (chunk.type === "response.reasoning_text.delta") {
                // Handle reasoning content deltas
                if (chunk.delta) {
                    yield {
                        type: "reasoning",
                        provider_metadata: { response_id: chunk.item_id },
                        reasoning: chunk.delta,
                    } as const
                }
            }
            if (chunk.type === "response.function_call_arguments.delta") {
                const identity = identityRegistry.requireItem(chunk.item_id)
                streamedArgumentItems.add(chunk.item_id)
                pendingArgumentSnapshots.delete(chunk.item_id)
                if (chunk.delta) {
                    yield createResponsesToolChunk(identity, chunk.delta, "delta")
                }
            }
            if (chunk.type === "response.function_call_arguments.done") {
                if (chunk.item_id && chunk.arguments) {
                    const identity = identityRegistry.requireItem(chunk.item_id)
                    if (!streamedArgumentItems.has(chunk.item_id) && !emittedArgumentSnapshots.has(chunk.item_id)) {
                        emittedArgumentSnapshots.add(chunk.item_id)
                        yield createResponsesToolChunk(identity, chunk.arguments, "delta")
                    }
                    if (!completedArgumentItems.has(chunk.item_id)) {
                        completedArgumentItems.add(chunk.item_id)
                        yield createResponsesToolChunk(identity, undefined, "completed")
                    }
                    pendingArgumentSnapshots.delete(chunk.item_id)
                }
            }

            if (chunk.type === "response.incomplete") {
                sawTerminalEvent = true
                // Report the tokens the turn consumed before deciding whether the
                // reason stops it. Every incomplete reason is terminal, so a reason
                // without a dedicated branch must not fall through unhandled.
                const usageChunk = emitUsage(chunk.response)
                if (usageChunk) yield usageChunk
                if (chunk.response?.incomplete_details?.reason === "max_output_tokens") {
                    throw new OutputLimitExceededError("openai_responses", "max_output_tokens")
                }
            }

            if (chunk.type === "error") {
                // A bare error event has no response payload, so it cannot carry usage. It
                // is recorded rather than raised here because a gateway may follow it with
                // a response.failed that carries the attributable failure and its usage.
                // Compatible gateways nest the detail under `error` rather than the SDK shape.
                const detail = (chunk as { error?: { code?: string | null; message?: string } }).error
                const code = chunk.code ?? detail?.code ?? "unknown"
                const message = chunk.message ?? detail?.message ?? "no error details"
                streamError ??= `Responses stream error: ${code}: ${message}`
            }

            if (chunk.type === "response.failed") {
                sawTerminalEvent = true
                // A failed response is billed for what it consumed, and the payload can
                // still carry that usage. Report it before the failure ends the stream.
                const usageChunk = emitUsage(chunk.response)
                if (usageChunk) yield usageChunk
                // Preserve the provider envelope so upper retry and diagnostics layers
                // can classify the failure without parsing a flattened message string.
                const failure = chunk.response?.error
                const failureMessage = failure
                    ? `${failure.code ?? "unknown"}: ${failure.message}`
                    : "response.failed without error details"
                const responseError = new Error(`Responses API request failed: ${failureMessage}`) as Error & {
                    code?: string
                    request_id?: string
                    response_id?: string
                    details?: unknown
                }
                responseError.name = "ResponsesApiError"
                responseError.code = failure?.code ?? undefined
                responseError.request_id = stream._request_id ?? undefined
                responseError.response_id = chunk.response?.id
                responseError.details = failure
                throw responseError
            }

            if (chunk.type === "response.completed") {
                for (const [itemId, argumentsText] of pendingArgumentSnapshots) {
                    if (streamedArgumentItems.has(itemId) || emittedArgumentSnapshots.has(itemId)) continue
                    const identity = identityRegistry.requireItem(itemId)
                    emittedArgumentSnapshots.add(itemId)
                    yield createResponsesToolChunk(identity, argumentsText, "delta")
                    if (!completedArgumentItems.has(itemId)) {
                        completedArgumentItems.add(itemId)
                        yield createResponsesToolChunk(identity, undefined, "completed")
                    }
                }
                pendingArgumentSnapshots.clear()
            }

            if (chunk.type === "response.completed") {
                sawTerminalEvent = true
                const usageChunk = emitUsage(chunk.response)
                if (usageChunk) yield usageChunk
            }
        }
        if (streamError !== undefined && !sawTerminalEvent) {
            // No terminal response followed the error event, so the recorded message is
            // the only account of why the turn stopped. A stream that simply ends without
            // any terminal event stays silent: compatible gateways do that on a normal
            // close, so treating it as a failure would reject their valid responses.
            throw interruptionError(streamError)
        }
    } catch (error) {
        Logger.error(
            `[ResponsesStream] stream processing failed: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`,
        )
        throw error
    }
}
