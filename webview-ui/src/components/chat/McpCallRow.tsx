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
import { RunTiming, timedHeader } from "./activity/RunTiming"
import { ChatUiText } from "./chat-view/components/ChatUiText"
import { mcpCallState } from "./chat-view/utils/messageUtils"
import { ToolBody } from "./ToolBody"
import {
    StatusLabel,
    StatusRail,
    statusTone,
    ToolStatusIcon,
    toolDetail,
    toolHeader,
    toolIcon,
    toolRow,
    toolToggle,
} from "./ToolPresentation"

interface McpCallRowProps {
    activity?: boolean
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
            className={cn("themed-scrollbar px-2.5 my-2", hasResponse ? "tool-request" : "tool-result")}
            data-testid="mcp-request-body">
            <McpResourceRow item={{ ...resource, uri }} />
        </div>
    )
}

/**
 * Approval stays visible. After approval the reader can fold a running call;
 * the conversation owns that choice across renders and tab changes.
 *
 * Requests without a response can use the whole detail area, including during approval.
 */
const McpCallRow = ({ activity, message, messages, isExpanded, onToggleExpand }: McpCallRowProps) => {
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
    const { responses, status, timing } = mcpCallState(messages, message)
    const timed = activity && timing
    const responseTexts = responses.flatMap((response) => response.responses)
    const hasResponse = responses.length > 0
    const heading = t(`chatRows.mcp.heading.${status}`, { server: "{server}" })
    const canToggle = status !== "pending" || message.type === "say"
    const showCard = !canToggle || isExpanded
    const toolDescription =
        request.type === "use_mcp_tool" ? server?.tools?.find((tool) => tool.name === request.toolName)?.description || "" : ""

    return (
        <div
            className={cn(toolRow, "chat-output-stack overflow-y-auto", timed && "@container")}
            data-status={status}
            data-testid="mcp-call">
            {(activity || showCard) && <StatusRail status={status} testId="mcp-accent" />}
            <div className={cn(toolHeader, "shrink-0", timed && [timedHeader, "items-start"], showCard && "bg-foreground/5")}>
                <button
                    aria-expanded={canToggle ? isExpanded : undefined}
                    aria-label={canToggle ? t(isExpanded ? "chatRows.mcp.collapseCall" : "chatRows.mcp.expandCall") : undefined}
                    className={cn(toolToggle, "wrap-anywhere", !canToggle && "cursor-default")}
                    data-testid={canToggle ? "mcp-call-toggle" : undefined}
                    disabled={!canToggle}
                    onClick={onToggleExpand}
                    type="button">
                    <span className={cn("inline-flex shrink-0 items-center gap-1 leading-6", statusTone(status))}>
                        <ServerIcon aria-hidden="true" className={toolIcon} />
                        <ToolStatusIcon status={status} />
                        <StatusLabel label={t(`chatRows.common.status.${status}`)} status={status} />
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
                {timed && <RunTiming active={status === "running"} kind="mcp" {...timed} />}
            </div>
            {showCard && (
                <ToolBody className={toolDetail} testId="mcp-request-card">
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
                        <div className="tool-result flex min-h-12 flex-col" data-testid="mcp-response-group">
                            <McpResponseDisplay embedded responseText={responseTexts.join("\n\n")} rowTs={message.ts} />
                        </div>
                    )}
                </ToolBody>
            )}
        </div>
    )
}

export default McpCallRow
