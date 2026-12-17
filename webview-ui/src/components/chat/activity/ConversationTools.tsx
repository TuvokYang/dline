import { isMcpRequest } from "@shared/chat/mcpResponseRows"
import type { UiMessage } from "@shared/ExtensionMessage"
import type { LoadCapabilityPayload } from "@shared/load-capabilities"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import type { ChatState } from "../chat-view/types/chatTypes"
import { readLoadCapability } from "../chat-view/utils/foldContext"
import { readTool, resolveMessageRowExpanded, toggleMessageRowExpansion } from "../chat-view/utils/messageUtils"
import LoadCapabilityRow from "../LoadCapabilityRow"
import McpCallRow from "../McpCallRow"

type ConversationTool = { message: UiMessage; payload?: LoadCapabilityPayload }

/** Only the loaded conversation owns these rows; they are not cancellable task activities. */
export function conversationTools(messages: readonly UiMessage[]): ConversationTool[] {
    const rows: ConversationTool[] = []
    for (const message of messages) {
        if (isMcpRequest(message)) {
            rows.push({ message })
            continue
        }
        const tool = readTool(message)
        const payload = tool && readLoadCapability(tool)
        if (payload) rows.push({ message, payload })
    }
    return rows
}

export function ConversationTools({
    messages,
    tools,
    chatState,
}: {
    messages: readonly UiMessage[]
    tools: ConversationTool[]
    chatState: Pick<ChatState, "expandedRows" | "setExpandedRows">
}) {
    const { t } = useUiTranslation()
    const { expandedRows, setExpandedRows } = chatState
    return (
        <section className="space-y-2" data-testid="conversation-tools">
            <h3 className="text-xs font-medium text-description">{t("chatRows.activity.conversation")}</h3>
            {tools.map(({ message, payload }) => {
                const ts = message.ts
                const props = {
                    isExpanded: resolveMessageRowExpanded(message, expandedRows, messages),
                    onToggleExpand: () => setExpandedRows((rows) => toggleMessageRowExpansion(message, rows, messages)),
                }
                return payload ? (
                    <LoadCapabilityRow key={ts} payload={payload} {...props} />
                ) : (
                    <McpCallRow key={ts} message={message} messages={messages} {...props} />
                )
            })}
        </section>
    )
}
