import { MistralModelId, ModelInfo, mistralDefaultModelId, mistralModels } from "@shared/api"
import { resolveRuntimeModel } from "@shared/providers/profile-model-info"
import type { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"
import { buildExternalBasicHeaders } from "@/services/EnvUtils"
import { ClineStorageMessage } from "@/shared/messages/content"
import { providerFetch } from "@/shared/net"
import { ApiHandler, ApiHandlerContext } from "../ApiHandler"
import { withRetry } from "../retry"
import { convertToMistralMessages, type MistralMessage } from "../transform/mistral-format"
import type { ApiStream } from "../transform/stream"

const DEFAULT_BASE_URL = "https://api.mistral.ai/v1"

/** One streamed delta: text may be a plain string or Mistral's text parts. */
interface MistralDelta {
    content?: string | Array<{ type?: string; text?: string }>
    tool_calls?: Array<{ id?: string; function?: { name?: string; arguments?: unknown } }>
}

interface MistralStreamChunk {
    choices?: Array<{ delta?: MistralDelta }>
    usage?: { prompt_tokens?: number; completion_tokens?: number } | null
}

/**
 * Mistral chat completions over its documented HTTP stream.
 *
 * The vendor SDK was only ever a transport for this one request shape, and its
 * package barrel also loads an optional voice transport whose native modules do
 * not belong in an extension bundle. Speaking the wire format directly keeps the
 * provider independent of that package.
 */
export class MistralHandler extends ApiHandler {
    constructor(private ctx: ApiHandlerContext) {
        super()
    }

    private get apiKey() {
        return this.ctx.profile.apiKey
    }

    private get endpoint(): string {
        const base = (this.ctx.profile.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, "")
        return `${base}/chat/completions`
    }

    @withRetry()
    async *createMessage(systemPrompt: string, messages: ClineStorageMessage[], tools?: OpenAITool[]): ApiStream {
        if (!this.apiKey) {
            throw new Error("Mistral API key is required")
        }
        const model = this.getModel()
        const nativeToolsOn = (tools?.length ?? 0) > 0
        // A model that rejects a forced choice fails the whole request rather than
        // degrading to an automatic one.
        const forcedToolUseOn = model.info.capabilities?.supportsForcedToolUse !== false
        const sentAtMs = Date.now()
        const conversation: MistralMessage[] = [{ role: "system", content: systemPrompt }, ...convertToMistralMessages(messages)]

        const response = await providerFetch(this.endpoint, {
            method: "POST",
            headers: {
                ...buildExternalBasicHeaders(),
                Authorization: `Bearer ${this.apiKey}`,
                "Content-Type": "application/json",
                Accept: "text/event-stream",
            },
            body: JSON.stringify({
                model: model.id,
                temperature: 0,
                messages: conversation,
                stream: true,
                ...(nativeToolsOn ? { tools, tool_choice: forcedToolUseOn ? "any" : "auto" } : {}),
            }),
        })
        if (!response.ok) {
            const detail = await response.text().catch(() => "")
            throw new Error(
                `Mistral API error: ${response.status} ${response.statusText}${detail ? ` - ${detail.slice(0, 500)}` : ""}`,
            )
        }
        if (!response.body) {
            throw new Error("Mistral API returned no response body")
        }
        yield* this.readStream(response.body, model.info, sentAtMs)
    }

    /** Decode one SSE body; each `data:` line is one streamed chunk. */
    private async *readStream(body: ReadableStream<Uint8Array>, info: ModelInfo, sentAtMs: number): ApiStream {
        const reader = body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        try {
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                buffer += decoder.decode(value, { stream: true })
                let newline = buffer.indexOf("\n")
                while (newline >= 0) {
                    const line = buffer.slice(0, newline).replace(/\r$/, "")
                    buffer = buffer.slice(newline + 1)
                    newline = buffer.indexOf("\n")
                    if (!line.startsWith("data:")) continue
                    const payload = line.slice(5).trim()
                    if (!payload) continue
                    if (payload === "[DONE]") return
                    const chunk = JSON.parse(payload) as MistralStreamChunk
                    yield* this.decodeChunk(chunk, info, sentAtMs)
                }
            }
        } finally {
            await reader.cancel().catch(() => undefined)
        }
    }

    private async *decodeChunk(chunk: MistralStreamChunk, info: ModelInfo, sentAtMs: number): ApiStream {
        const delta = chunk.choices?.[0]?.delta
        if (delta?.tool_calls) {
            for (const toolCall of delta.tool_calls) {
                if (!toolCall.id) throw new Error("Mistral tool call is missing function identity")
                const args = toolCall.function?.arguments
                yield {
                    type: "tool_calls",
                    function_id: toolCall.id,
                    argumentsMode: "snapshot",
                    tool_call: {
                        function: {
                            name: toolCall.function?.name,
                            arguments: typeof args === "string" ? args : JSON.stringify(args ?? {}),
                        },
                    },
                }
            }
        } else if (delta?.content) {
            const content =
                typeof delta.content === "string"
                    ? delta.content
                    : delta.content.map((part) => (part.type === "text" ? (part.text ?? "") : "")).join("")
            if (content) yield { type: "text", text: content }
        }

        if (chunk.usage) {
            const tokens = {
                inputTokens: chunk.usage.prompt_tokens || 0,
                outputTokens: chunk.usage.completion_tokens || 0,
            }
            const cost = ApiHandler.calculateUsageCost(info.pricing, tokens, sentAtMs)
            yield {
                type: "usage",
                ...tokens,
                ...(cost.kind === "calculated" ? { totalCost: cost.amount, currency: cost.currency } : {}),
            }
        }
    }

    getModel(): { id: MistralModelId; info: ModelInfo } {
        const model = resolveRuntimeModel(this.ctx.profile, { models: mistralModels, defaultModelId: mistralDefaultModelId })
        return { id: model.id as MistralModelId, info: model.info }
    }
}
