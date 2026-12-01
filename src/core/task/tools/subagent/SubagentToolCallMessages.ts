import type { IdentityFactory } from "@core/api/transform/block-identity"
import { parseAssistantMessage, ToolUse } from "@core/assistant-message"
import type { ClineAssistantToolUseBlock, ClineUserContent } from "@shared/messages"

/**
 * Turning model output into the transcript blocks a subagent run stores.
 *
 * Which tool calls a response produced, and how each result is written back,
 * differs only in whether the Provider used native tool calling. Keeping that
 * projection here keeps the run loop about the run — one request, its tools,
 * the next request — instead of about message shapes.
 */

/** One tool call a response asked for, before admission decides its fate. */
export interface SubagentToolCall {
    function_id: string
    dline_tid: string
    provider_metadata?: { item_id?: string }
    signature?: string
    name: string
    input: unknown
    isNativeToolCall: boolean
}

/** Flatten tool input into the string parameters `ToolUse` carries. */
export function toToolUseParams(input: unknown): Partial<Record<string, string>> {
    if (!input || typeof input !== "object") {
        return {}
    }

    const params: Record<string, string> = {}
    for (const [key, value] of Object.entries(input)) {
        params[key] = typeof value === "string" ? value : JSON.stringify(value)
    }

    return params
}

function formatToolArgPreview(value: string, maxLength = 48): string {
    const normalized = value.replace(/\s+/g, " ").trim()
    if (normalized.length <= maxLength) {
        return normalized
    }
    return `${normalized.slice(0, maxLength - 3)}...`
}

/** Short one-line label for progress output, bounded so a huge argument cannot flood the UI. */
export function formatToolCallPreview(toolName: string, params: Partial<Record<string, string>>): string {
    const entries = Object.entries(params).filter(([, value]) => value !== undefined)
    const visibleEntries = entries.slice(0, 3)
    const omittedCount = Math.max(0, entries.length - visibleEntries.length)

    const args = visibleEntries
        .map(([key, value]) => `${key}=${formatToolArgPreview(value ?? "")}`)
        .concat(omittedCount > 0 ? [`...+${omittedCount}`] : [])
        .join(", ")

    return `${toolName}(${args})`
}

/** Render tool arguments the Provider sent as deltas into one string payload. */
export function normalizeToolCallArguments(argumentsPayload: unknown): string {
    if (typeof argumentsPayload === "string") {
        return argumentsPayload
    }

    try {
        return JSON.stringify(argumentsPayload ?? {})
    } catch {
        return "{}"
    }
}

/** Store a native tool call exactly as the Provider issued it. */
export function toAssistantToolUseBlock(call: SubagentToolCall): ClineAssistantToolUseBlock {
    return {
        type: "tool_use",
        function_id: call.function_id,
        dline_tid: call.dline_tid,
        provider_metadata: call.provider_metadata,
        name: call.name,
        input: call.input,
        signature: call.signature,
    }
}

/**
 * Recover tool calls a non-native response carried in its prose.
 *
 * Subagent tool identities are ephemeral: this run's transcript is never rendered
 * through the main task's presentation, so the values only have to satisfy the
 * `ToolUse` contract and stay stable within the response being parsed.
 */
export function parseNonNativeToolCalls(assistantText: string, identityFactory: IdentityFactory): SubagentToolCall[] {
    let ephemeralTs = Date.now()
    const identities = new Map<string, { function_id: string; dline_tid: string }>()
    const registry = {
        getOrCreateTsForBlock: (_key: string) => ++ephemeralTs,
        getOrCreateToolIdentityForBlock: (key: string) => {
            const existing = identities.get(key)
            if (existing) return existing
            const identity = {
                function_id: identityFactory.nextFunctionId(),
                dline_tid: identityFactory.nextTraceId(),
            }
            identities.set(key, identity)
            return identity
        },
    }
    const parsedBlocks = parseAssistantMessage(assistantText, registry)

    return parsedBlocks
        .filter((block): block is ToolUse => block.type === "tool_use")
        .filter((block) => !block.partial)
        .map((block) => ({
            function_id: block.function_id,
            dline_tid: block.dline_tid,
            name: block.name,
            input: block.params,
            signature: block.signature,
            isNativeToolCall: false,
        }))
}

/**
 * Write one tool result back into the request that will follow it.
 *
 * A native call is answered by a paired `tool_result`; a non-native one by prose
 * that names the tool, because the model never produced a native identity to pair.
 */
export function pushSubagentToolResultBlock(
    toolResultBlocks: ClineUserContent[],
    call: SubagentToolCall,
    label: string,
    content: string,
): void {
    if (call.isNativeToolCall) {
        toolResultBlocks.push({
            type: "tool_result",
            function_id: call.function_id,
            dline_tid: call.dline_tid,
            content,
        })
        return
    }

    toolResultBlocks.push({
        type: "text",
        text: `${label} Result:\n${content}`,
    })
}

/**
 * Serialize a handler's return value for the model.
 *
 * Tool handlers answer with text, content blocks, or arbitrary JSON. Text stays
 * verbatim because it is already the model-facing form; anything else is made
 * readable rather than shown as an opaque object.
 */
export function serializeToolResult(result: unknown): string {
    if (typeof result === "string") {
        return result
    }

    if (Array.isArray(result)) {
        return result
            .map((item) => {
                if (!item || typeof item !== "object") {
                    return String(item)
                }

                const maybeText = (item as { text?: string }).text
                if (typeof maybeText === "string") {
                    return maybeText
                }

                return JSON.stringify(item)
            })
            .join("\n")
    }

    return JSON.stringify(result, null, 2)
}
