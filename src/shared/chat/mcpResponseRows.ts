import type { UiMessage } from "../ExtensionMessage"

export function mcpStartMessage(requestTs: number, timeoutSeconds: number): string {
    return JSON.stringify({ requestTs, timeoutSeconds })
}

/** Only legacy empty markers rely on adjacency; a structured marker belongs to exactly one request. */
export function mcpStartFor(messages: readonly UiMessage[], index: number, requestTs: number) {
    const marker = messages[index]
    if (marker?.say !== "mcp_server_request_started") return undefined
    if (!marker.text) {
        if (messages[nearestPriorMcpRequestIndex(messages, index)]?.ts !== requestTs) return undefined
        return { startedAt: marker.ts, timeoutSeconds: undefined }
    }
    try {
        const start: { requestTs?: unknown; timeoutSeconds?: unknown } | null = JSON.parse(marker.text)
        if (start?.requestTs !== requestTs) return undefined
        const { timeoutSeconds } = start
        if (typeof timeoutSeconds !== "number" || !Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return undefined
        return { startedAt: marker.ts, timeoutSeconds }
    } catch {
        return undefined
    }
}

export interface ParsedMcpServerResponse {
    requestTs?: number
    responses: string[]
    isError?: boolean
}

export function parseMcpServerResponse(text: string | undefined): ParsedMcpServerResponse {
    const fallback = { responses: [text || ""] }
    if (!text) return fallback
    try {
        const parsed = JSON.parse(text) as Partial<ParsedMcpServerResponse> & { type?: string }
        if (
            parsed.type === "mcp_server_response" &&
            typeof parsed.requestTs === "number" &&
            Array.isArray(parsed.responses) &&
            parsed.responses.every((response) => typeof response === "string")
        ) {
            return {
                requestTs: parsed.requestTs,
                responses: parsed.responses,
                ...(typeof parsed.isError === "boolean" ? { isError: parsed.isError } : {}),
            }
        }
    } catch {
        // Legacy rows persist the response as plain text.
    }
    return fallback
}

export function isMcpRequest(message: UiMessage): boolean {
    return message.ask === "use_mcp_server" || message.say === "use_mcp_server"
}

export function parseMcpToolRequest(message: UiMessage): { serverName: string; toolName: string } | undefined {
    if (!isMcpRequest(message)) return undefined
    try {
        const parsed = JSON.parse(message.text ?? "") as { type?: unknown; serverName?: unknown; toolName?: unknown } | null
        if (parsed?.type === "use_mcp_tool" && typeof parsed.serverName === "string" && typeof parsed.toolName === "string") {
            return { serverName: parsed.serverName, toolName: parsed.toolName }
        }
    } catch {
        // Incomplete request rows cannot identify a tool call yet.
    }
    return undefined
}

export function nearestPriorMcpRequestIndex(messages: readonly UiMessage[], responseIndex: number): number {
    for (let index = responseIndex - 1; index >= 0; index--) {
        if (isMcpRequest(messages[index])) return index
    }
    return -1
}

/** Whether an MCP response row is drawn inside its request's card rather than on its own. */
export function isAttachedMcpResponse(messages: readonly UiMessage[], responseIndex: number): boolean {
    const response = parseMcpServerResponse(messages[responseIndex]?.text)
    if (response.requestTs !== undefined) {
        if (messages.some((message) => message.ts === response.requestTs && isMcpRequest(message))) return true
    }
    return nearestPriorMcpRequestIndex(messages, responseIndex) !== -1
}
