import type { UiAskUseMcpServer, UiMessage } from "@shared/ExtensionMessage"
import type { McpServer } from "@shared/mcp"
import { ChevronRightIcon, ServerIcon } from "lucide-react"
import McpResponseDisplay from "@/components/mcp/chat-display/McpResponseDisplay"
import McpToolRequest from "@/components/mcp/chat-display/McpToolRequest"
import McpResourceRow from "@/components/mcp/configuration/tabs/installed/server-row/McpResourceRow"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { findMatchingResourceOrTemplate, getMcpServerDisplayName } from "@/utils/mcp"
import { ChatUiText } from "./chat-view/components/ChatUiText"
import { collectMcpResponses, isMcpRunning } from "./chat-view/utils/messageUtils"
import { StatusRail, statusTone, ToolStatusIcon, toolDetail, toolHeader, toolRow, toolToggle } from "./ToolPresentation"

interface McpCallRowProps {
    message: UiMessage
    messages: readonly UiMessage[]
    isExpanded: boolean
    onToggleExpand: () => void
}

function McpResourceRequest({
    request,
    server,
    hasResponse,
}: {
    request: UiAskUseMcpServer
    server?: McpServer
    hasResponse: boolean
}) {
    const uri = request.uri || ""
    const resource = findMatchingResourceOrTemplate(uri, server?.resources, server?.resourceTemplates) || {
        name: "",
        mimeType: "",
        description: "",
    }
    return (
        <div
            className={cn(
                "themed-scrollbar min-h-0 overflow-y-auto overscroll-x-contain px-2.5 py-2",
                hasResponse && "max-h-[30vh] shrink-0",
            )}
            data-testid="mcp-request-body">
            <McpResourceRow item={{ ...resource, uri }} />
        </div>
    )
}

/**
 * Approval stays visible. After approval the reader can fold a running call;
 * the conversation owns that choice across renders and tab changes.
 *
 * The card is capped at 60vh. With a response the request keeps at most 30vh so the
 * response always has room, and each part scrolls inside its own area.
 */
const McpCallRow = ({ message, messages, isExpanded, onToggleExpand }: McpCallRowProps) => {
    const { t } = useUiTranslation()
    const { mcpMarketplaceCatalog, mcpServers } = useExtensionState()
    let request: UiAskUseMcpServer
    try {
        request = JSON.parse(message.text || "{}")
    } catch {
        return null
    }
    if (!request?.serverName) return null
    const server = mcpServers.find((item) => item.name === request.serverName)
    const name = getMcpServerDisplayName(request.serverName, mcpMarketplaceCatalog)
    const responses = collectMcpResponses(messages, message.ts)
    const responseTexts = responses.flatMap((response) => response.responses)
    const hasResponse = responses.length > 0
    const isFinal = hasResponse && !message.partial
    const status = isFinal
        ? responses.some((response) => response.isError)
            ? "failed"
            : "completed"
        : isMcpRunning(messages, message.ts)
          ? "running"
          : "pending"
    const heading = t(`chatRows.mcp.heading.${status}`, { server: "{server}" })
    const canToggle = status !== "pending" || message.type === "say"
    const showCard = !canToggle || isExpanded
    const toolDescription =
        request.type === "use_mcp_tool" ? server?.tools?.find((tool) => tool.name === request.toolName)?.description || "" : ""

    return (
        <div className={toolRow} data-status={status} data-testid="mcp-call">
            {showCard && <StatusRail status={status} testId="mcp-accent" />}
            <div className={cn(toolHeader, showCard && "bg-foreground/5")}>
                <button
                    aria-expanded={canToggle ? isExpanded : undefined}
                    aria-label={canToggle ? t(isExpanded ? "chatRows.mcp.collapseCall" : "chatRows.mcp.expandCall") : undefined}
                    className={cn(toolToggle, "wrap-anywhere", !canToggle && "cursor-default")}
                    data-testid={canToggle ? "mcp-call-toggle" : undefined}
                    disabled={!canToggle}
                    onClick={onToggleExpand}
                    type="button">
                    <span className={cn("inline-flex shrink-0 items-center gap-1 leading-6", statusTone(status))}>
                        <ServerIcon aria-hidden="true" className="size-4" />
                        <ToolStatusIcon status={status} />
                        {t(`chatRows.common.status.${status}`)}
                    </span>
                    <span className="ph-no-capture min-w-0 leading-6">
                        <span className="font-medium leading-6" data-testid="mcp-call-heading">
                            <ChatUiText
                                slots={{
                                    server: (
                                        <code className="rounded-sm bg-code px-1 font-[inherit] text-[color:var(--mcp-server-name)]">
                                            {name}
                                        </code>
                                    ),
                                }}
                                text={heading}
                            />
                        </span>
                        {!showCard && <span className="ml-1 leading-6 text-description">{request.toolName ?? request.uri}</span>}
                    </span>
                    {canToggle && (
                        <ChevronRightIcon aria-hidden="true" className={cn("size-3.5 shrink-0", isExpanded && "rotate-90")} />
                    )}
                </button>
            </div>
            {showCard && (
                <div className={cn(toolDetail, "flex max-h-[60vh] flex-col overflow-hidden")} data-testid="mcp-request-card">
                    {request.type === "use_mcp_tool" && (
                        <McpToolRequest
                            argumentsJson={request.arguments}
                            description={toolDescription}
                            hasResponse={hasResponse}
                            toolName={request.toolName || ""}
                        />
                    )}
                    {request.type === "access_mcp_resource" && (
                        <McpResourceRequest hasResponse={hasResponse} request={request} server={server} />
                    )}
                    {hasResponse && (
                        <div className="flex min-h-0 flex-col" data-testid="mcp-response-group">
                            <McpResponseDisplay embedded responseText={responseTexts.join("\n\n")} />
                        </div>
                    )}
                </div>
            )}
        </div>
    )
}

export default McpCallRow
