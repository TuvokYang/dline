import { isMcpRequest } from "@shared/chat/mcpResponseRows"
import type { UiMessage } from "@shared/ExtensionMessage"
import type { LoadCapabilityKind, LoadCapabilityPayload } from "@shared/load-capabilities"
import type { ChatState } from "../chat-view/types/chatTypes"
import { readLoadCapability } from "../chat-view/utils/foldContext"
import {
    isMcpRunning,
    mcpCallState,
    readTool,
    resolveMessageRowExpanded,
    toggleMessageRowExpansion,
} from "../chat-view/utils/messageUtils"
import LoadCapabilityRow from "../LoadCapabilityRow"
import McpCallRow from "../McpCallRow"

type ConversationTool = {
    message: UiMessage
    kind: LoadCapabilityKind
    payload?: LoadCapabilityPayload
}

/** Only the loaded conversation owns these rows; they are not cancellable task activities. */
export function conversationTools(
    messages: readonly UiMessage[],
    status: "active" | "completed" | "all" = "all",
): ConversationTool[] {
    const rows: ConversationTool[] = []
    for (const message of messages) {
        if (isMcpRequest(message)) {
            if (status === "active" && !isMcpRunning(messages, message.ts)) continue
            if (status !== "all") {
                const state = mcpCallState(messages, message).status
                if (status === "active" ? state !== "running" : state !== "completed" && state !== "failed") continue
            }
            rows.push({ message, kind: "mcp" })
            continue
        }
        const tool = readTool(message)
        const payload = tool && readLoadCapability(tool)
        if (!payload || (status !== "all" && (payload.status === "loading") !== (status === "active"))) continue
        rows.push({ message, kind: payload.kind, payload })
    }
    return rows
}

export function ConversationTools({
    messages,
    tools,
    chatState,
}: {
    messages: readonly UiMessage[]
    tools: readonly ConversationTool[]
    chatState: Pick<ChatState, "expandedRows" | "setExpandedRows">
}) {
    const { expandedRows, setExpandedRows } = chatState
    return (
        <div className="space-y-2" data-testid="conversation-tools">
            {tools.map(({ message, payload }) => {
                const ts = message.ts
                const props = {
                    isExpanded: resolveMessageRowExpanded(message, expandedRows, messages),
                    onToggleExpand: () => setExpandedRows((rows) => toggleMessageRowExpansion(message, rows, messages)),
                }
                return payload ? (
                    <LoadCapabilityRow activity key={ts} payload={payload} {...props} />
                ) : (
                    <McpCallRow activity key={ts} message={message} messages={messages} {...props} />
                )
            })}
        </div>
    )
}
