import { DEFAULT_MCP_TIMEOUT_SECONDS, McpServer } from "@shared/mcp"
import { StringRequest } from "@shared/proto/dline/common"
import {
    McpServers,
    ToggleMcpServerRequest,
    ToggleToolAutoApproveRequest,
    UpdateMcpTimeoutRequest,
} from "@shared/proto/dline/mcp"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { VSCodeCheckbox, VSCodePanels, VSCodePanelTab, VSCodePanelView } from "@vscode/webview-ui-toolkit/react"
import { KeyRoundIcon, RefreshCcwIcon, Trash2Icon } from "lucide-react"
import { type FormEvent, useState } from "react"
import { LocalizedDropdown, LocalizedOption } from "@/components/common/LocalizedDropdown"
import { Button } from "@/components/ui/button"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import type { useTaskCapabilityToggles } from "@/hooks/useTaskCapabilityToggles"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { McpServiceClient } from "@/services/grpc-client"
import { getMcpServerDisplayName } from "@/utils/mcp"
import McpPromptRow from "./McpPromptRow"
import McpResourceRow from "./McpResourceRow"
import McpToolRow from "./McpToolRow"
import { resolveStatus, ServerStatus } from "./ServerStatus"

const TIMEOUT_OPTIONS = [
    { value: "30", labelKey: "capabilities.mcp.timeout.30" },
    { value: "60", labelKey: "capabilities.mcp.timeout.60" },
    { value: "300", labelKey: "capabilities.mcp.timeout.300" },
    { value: "600", labelKey: "capabilities.mcp.timeout.600" },
    { value: "1800", labelKey: "capabilities.mcp.timeout.1800" },
    { value: "3600", labelKey: "capabilities.mcp.timeout.3600" },
] as const

const ServerRow = ({
    server,
    isExpandable = true,
    hasTrashIcon = true,
    chatScope,
}: {
    server: McpServer
    chatScope?: {
        hasWorkspace?: boolean
        task?: Pick<ReturnType<typeof useTaskCapabilityToggles>, "snapshot" | "updateToggle">
    }
    isExpandable?: boolean
    hasTrashIcon?: boolean
}) => {
    const { t } = useUiTranslation()
    const { mcpEnabled, mcpMarketplaceCatalog, setMcpServers, remoteConfigSettings } = useExtensionState()

    const [isExpanded, setIsExpanded] = useState(false)
    const [isDeleting, setIsDeleting] = useState(false)
    const [isRestarting, setIsRestarting] = useState(false)
    const [isClearingVariables, setIsClearingVariables] = useState(false)
    const [pendingToggle, setPendingToggle] = useState<boolean>()
    const [toggleFailed, setToggleFailed] = useState(false)
    const isWorkspaceServer = server.source === "workspace"
    const canConnect = !(server.connectionDisabled ?? server.disabled)
    // Only the global settings row (or a window with no workspace) owns the connection.
    const task = chatScope?.task
    const global = !isWorkspaceServer && !task && (!chatScope || chatScope.hasWorkspace === false)
    const included = task?.snapshot?.mcpServers[server.name] ?? !server.disabled
    const checked = global ? canConnect : canConnect && included
    const idle = server.status === "disconnected" && !server.error && (mcpEnabled === false || server.disabled === true)
    const showActions = !chatScope || checked
    const needsAuth =
        server.oauthRequired &&
        (server.oauthAuthStatus === "unauthenticated" || server.oauthAuthStatus === "reauthentication-required")
    const status = isRestarting ? "connecting" : idle ? "idle" : server.status
    const connecting = status === "connecting"
    const showErrorActions = showActions && Boolean(server.error || needsAuth)
    const serverDisplayName = server.displayName ?? getMcpServerDisplayName(server.name, mcpMarketplaceCatalog)
    // Only servers that reference ${env:...} can have saved variable values to clear.
    const hasEnvironmentReferences = server.config.includes("${env:")

    // Check if user is managed by remote config and if this server is remote-managed.
    // Remote MCP servers from enterprise config are always URL-based (SSE/HTTP).
    // stdio-based local servers are never in remoteMCPServers, so URL matching is sufficient.
    const isRemoteManagedServer = (() => {
        const remoteMCPServers = remoteConfigSettings?.remoteMCPServers
        if (!remoteMCPServers || remoteMCPServers.length === 0) {
            return false
        }
        try {
            const serverConfig = JSON.parse(server.config)
            return remoteMCPServers.some(
                (remoteServer: { url: string }) => serverConfig.url && serverConfig.url === remoteServer.url,
            )
        } catch {
            return false
        }
    })()

    const handleRowClick = () => {
        if (!server.error && isExpandable) {
            setIsExpanded(!isExpanded)
        }
    }

    const [timeoutValue, setTimeoutValue] = useState<string>(() => {
        try {
            const config = JSON.parse(server.config)
            return config.timeout?.toString() || DEFAULT_MCP_TIMEOUT_SECONDS.toString()
        } catch {
            return DEFAULT_MCP_TIMEOUT_SECONDS.toString()
        }
    })

    const selectedTimeout = TIMEOUT_OPTIONS.find((option) => option.value === timeoutValue)

    const handleTimeoutChange = (event: Event | FormEvent<HTMLElement>) => {
        const select = event.target as HTMLSelectElement
        const value = select.value
        const num = Number.parseInt(value, 10)
        setTimeoutValue(value)

        McpServiceClient.updateMcpTimeout({
            serverName: server.name,
            timeout: num,
        } as UpdateMcpTimeoutRequest)
            .then((response: McpServers) => {
                const mcpServers = convertProtoMcpServersToMcpServers(response.mcpServers)
                setMcpServers(mcpServers)
            })
            .catch((error) => {
                console.error("Error updating MCP server timeout", error)
            })
    }

    const handleRestart = () => {
        if (!canConnect) return
        // Set local state to show "connecting" status
        setIsRestarting(true)

        // Make the gRPC call
        McpServiceClient.restartMcpServer({
            value: server.name,
        } as StringRequest)
            .then((response: McpServers) => {
                // Update with the final state from the server
                const mcpServers = convertProtoMcpServersToMcpServers(response.mcpServers)
                setMcpServers(mcpServers)
                setIsRestarting(false)
            })
            .catch((error) => {
                // Reset the restarting state
                setIsRestarting(false)
                console.error("Error restarting MCP server", error)
            })
    }

    const handleClearVariables = () => {
        setIsClearingVariables(true)
        McpServiceClient.clearMcpServerVariables({
            value: server.name,
        } as StringRequest)
            .then((response: McpServers) => {
                setMcpServers(convertProtoMcpServersToMcpServers(response.mcpServers))
                setIsClearingVariables(false)
            })
            .catch((error) => {
                setIsClearingVariables(false)
                console.error("Error clearing MCP server variables", error)
            })
    }

    const clearVariablesButton = (
        <Button
            className="max-w-full rounded-sm whitespace-normal"
            disabled={connecting || isClearingVariables}
            onClick={(e) => {
                e.stopPropagation()
                handleClearVariables()
            }}
            size="sm"
            title={t("capabilities.mcp.forgetVariables")}
            variant="secondary">
            {t(isClearingVariables ? "capabilities.mcp.clearing" : "capabilities.mcp.clearVariables")}
        </Button>
    )

    const handleDelete = () => {
        setIsDeleting(true)
        McpServiceClient.deleteMcpServer({
            value: server.name,
        } as StringRequest)
            .then((response: McpServers) => {
                const mcpServers = convertProtoMcpServersToMcpServers(response.mcpServers)
                setMcpServers(mcpServers)
                setIsDeleting(false)
            })
            .catch((error) => {
                console.error("Error deleting MCP server", error)
                setIsDeleting(false)
            })
    }

    const deleteButton = !chatScope && !isRemoteManagedServer && !isWorkspaceServer && (
        <Button className="rounded-sm" disabled={isDeleting} onClick={handleDelete} size="sm" variant="danger">
            {t(isDeleting ? "capabilities.mcp.deleting" : "capabilities.mcp.delete")}
        </Button>
    )

    const handleAutoApproveChange = () => {
        if (!server.name) {
            return
        }

        McpServiceClient.toggleToolAutoApprove(
            ToggleToolAutoApproveRequest.create({
                serverName: server.name,
                toolNames: server.tools?.map((tool) => tool.name) || [],
                autoApprove: !server.tools?.every((tool) => tool.autoApprove === true),
            }),
        )
            .then((response) => {
                const mcpServers = convertProtoMcpServersToMcpServers(response.mcpServers)
                setMcpServers(mcpServers)
            })
            .catch((error) => {
                console.error("Error toggling all tools auto-approve", error)
            })
    }

    const toggleServer = async (enabled: boolean) => {
        setPendingToggle(enabled)
        setToggleFailed(false)
        try {
            if (task) {
                await task.updateToggle("mcpServers", server.name, enabled)
            } else {
                const response = await McpServiceClient.toggleMcpServer(
                    ToggleMcpServerRequest.create({ serverName: server.name, disabled: !enabled, globalSettings: global }),
                )
                setMcpServers(convertProtoMcpServersToMcpServers(response.mcpServers))
            }
        } catch {
            setToggleFailed(true)
        } finally {
            setPendingToggle(undefined)
        }
    }

    // Helper to extract server URL from config
    const getServerUrl = (server: McpServer): string | null => {
        try {
            const config = JSON.parse(server.config)
            return config.url || null
        } catch {
            return null
        }
    }

    // Check if this server is always-enabled via remote config
    const isAlwaysEnabled = (() => {
        const remoteMCPServers = remoteConfigSettings?.remoteMCPServers || []
        const serverUrl = getServerUrl(server)
        if (!serverUrl) return false

        const remoteServer = remoteMCPServers.find((remote) => remote.url === serverUrl)
        return remoteServer?.alwaysEnabled === true
    })()

    const locked = !global && !canConnect
    const required = global && isAlwaysEnabled
    const unknownScope =
        chatScope && !task && (chatScope.hasWorkspace === undefined || (!chatScope.hasWorkspace && isWorkspaceServer))
    const switchHint = required
        ? t("capabilities.mcp.required")
        : locked
          ? t("capabilities.mcp.connectionDisabled")
          : task
            ? t("capabilities.mcp.taskUse")
            : global
              ? t("capabilities.mcp.connectionUse")
              : t("capabilities.mcp.workspaceUse")

    const indicator = resolveStatus({ status, disabled: !canConnect, needsAuth: Boolean(needsAuth) })
    const statusText =
        canConnect && connecting
            ? t(indicator.labelKey)
            : showErrorActions
              ? t(needsAuth ? "capabilities.mcp.needsAuth" : "capabilities.mcp.connectionError")
              : null
    const summary = statusText && (
        <span
            className={cn("text-center text-xs [overflow-wrap:anywhere]", indicator.color)}
            role={connecting ? "status" : "alert"}>
            {statusText}
        </span>
    )
    const diagnostics = showErrorActions ? server.error : undefined
    const headerSummary = !diagnostics && summary

    return (
        <div aria-label={serverDisplayName} className="@container/server" role="group">
            <div
                className={cn(
                    "grid items-center gap-2 rounded-sm bg-code-block-background p-2",
                    headerSummary ? "grid-cols-[1fr_auto_1fr]" : "grid-cols-[1fr_auto]",
                    {
                        "rounded-b-none": isExpanded || showErrorActions,
                        "cursor-pointer": !server.error && isExpandable,
                    },
                )}
                onClick={handleRowClick}>
                <div className="flex min-w-0 items-center gap-2">
                    {!server.error && isExpandable && (
                        <span
                            className={cn("codicon", {
                                "codicon-chevron-right": !isExpanded,
                                "codicon-chevron-down": isExpanded,
                            })}
                        />
                    )}
                    <span className="whitespace-normal [overflow-wrap:anywhere]">{serverDisplayName}</span>
                </div>
                {headerSummary}
                <div className="flex items-center justify-end gap-2">
                    {/* Keep saved variables accessible even when the server cannot expand. */}
                    {showActions && hasEnvironmentReferences && (
                        <Button
                            aria-label={t("capabilities.mcp.clearVariables")}
                            disabled={connecting || isClearingVariables}
                            onClick={(e) => {
                                e.stopPropagation()
                                handleClearVariables()
                            }}
                            size="icon"
                            title={t("capabilities.mcp.clearVariables")}
                            variant="icon">
                            <KeyRoundIcon />
                        </Button>
                    )}
                    {showActions && !server.error && (
                        <Button
                            aria-label={t("capabilities.mcp.restart")}
                            disabled={connecting || !canConnect || idle}
                            onClick={(e) => {
                                e.stopPropagation()
                                handleRestart()
                            }}
                            size="icon"
                            title={t("capabilities.mcp.restart")}
                            variant="icon">
                            <RefreshCcwIcon />
                        </Button>
                    )}
                    {!server.error && hasTrashIcon && !isWorkspaceServer && (
                        <Button
                            aria-label={t("capabilities.mcp.delete")}
                            disabled={isDeleting}
                            onClick={(e) => {
                                e.stopPropagation()
                                handleDelete()
                            }}
                            size="icon"
                            title={t("capabilities.mcp.delete")}
                            variant="icon">
                            <Trash2Icon />
                        </Button>
                    )}
                    <Tooltip>
                        <TooltipTrigger asChild>
                            <div className="flex items-center gap-2">
                                <Switch
                                    aria-label={t("capabilities.mcp.enable", { name: serverDisplayName })}
                                    checked={pendingToggle ?? checked}
                                    disabled={locked || required || unknownScope || pendingToggle !== undefined}
                                    onCheckedChange={toggleServer}
                                    onClick={(event) => event.stopPropagation()}
                                />
                                {required && <i className="codicon codicon-lock text-description text-sm" />}
                            </div>
                        </TooltipTrigger>
                        <TooltipContent side="top">{switchHint}</TooltipContent>
                    </Tooltip>
                    <ServerStatus {...indicator} />
                </div>
            </div>
            {toggleFailed && <div role="alert">{t("capabilities.mcp.toggleFailed")}</div>}

            {showErrorActions ? (
                <div
                    className={cn(
                        "rounded-b-sm bg-text-block-background px-4 pb-2.5 text-sm",
                        diagnostics &&
                            "grid grid-cols-[1fr_fit-content(35%)_1fr] items-center gap-x-2 @max-[280px]/server:gap-x-0.5",
                    )}>
                    {diagnostics && (
                        <>
                            {/* Keep the disclosure on the action line and let the expanded text use the whole row. */}
                            <details className="contents text-failed-icon [overflow-wrap:anywhere] [&::details-content]:col-span-full [&::details-content]:row-start-2">
                                <summary className="w-fit cursor-pointer">{t("capabilities.diagnostics")}</summary>
                                {diagnostics}
                            </details>
                            {summary}
                        </>
                    )}
                    <div
                        className={cn(
                            "flex min-w-0 flex-wrap items-center justify-end gap-2",
                            "[&>button]:max-w-full [&>button]:whitespace-normal [&>button]:[overflow-wrap:anywhere]",
                            diagnostics &&
                                "@max-[280px]/server:gap-1 @max-[280px]/server:pr-2 @max-[280px]/server:[&>button]:px-1",
                        )}>
                        {canConnect && needsAuth && (
                            <Button
                                className="rounded-sm"
                                disabled={connecting}
                                onClick={(e) => {
                                    e.stopPropagation()
                                    void McpServiceClient.authenticateMcpServer(
                                        StringRequest.create({ value: server.name }),
                                    ).catch((error) => console.error("Error authorizing MCP server", error))
                                }}
                                size="sm"
                                variant="default">
                                {t(
                                    server.oauthAuthStatus === "reauthentication-required"
                                        ? "capabilities.mcp.reauthorize"
                                        : "capabilities.mcp.authenticate",
                                )}
                            </Button>
                        )}
                        {hasEnvironmentReferences && clearVariablesButton}
                        {deleteButton}
                        {/* Authentication state can outlive the server that asked for it, so retrying stays available. */}
                        <Button
                            className="rounded-sm"
                            disabled={!canConnect || connecting}
                            onClick={handleRestart}
                            size="sm"
                            variant="secondary">
                            {t(connecting ? "capabilities.mcp.retrying" : "capabilities.mcp.retryConnection")}
                        </Button>
                    </div>
                </div>
            ) : (
                isExpanded && (
                    <div className="bg-text-block-background p-2.5 pt-0 text-sm rounded-b-sm">
                        <VSCodePanels>
                            <VSCodePanelTab id="tools">
                                {t("capabilities.mcp.toolsCount", { count: server.tools?.length || 0 })}
                            </VSCodePanelTab>
                            <VSCodePanelTab id="resources">
                                {t("capabilities.mcp.resourcesCount", {
                                    count: [...(server.resourceTemplates || []), ...(server.resources || [])].length,
                                })}
                            </VSCodePanelTab>
                            <VSCodePanelTab id="prompts">
                                {t("capabilities.mcp.promptsCount", { count: server.prompts?.length || 0 })}
                            </VSCodePanelTab>

                            <VSCodePanelView id="tools-view">
                                {server.tools && server.tools.length > 0 ? (
                                    <div className="flex flex-col gap-2 w-full pt-2">
                                        {/* Workspace servers get the same checkboxes; their grants are the user's own and stay in this workspace's settings. */}
                                        {server.name && (
                                            <VSCodeCheckbox
                                                checked={server.tools.every((tool) => tool.autoApprove === true)}
                                                className="mb-1 text-xs"
                                                data-tool="all-tools"
                                                onChange={handleAutoApproveChange}>
                                                {t("capabilities.mcp.autoApproveAll")}
                                            </VSCodeCheckbox>
                                        )}
                                        {server.tools.map((tool) => (
                                            <McpToolRow key={tool.name} serverName={server.name} tool={tool} />
                                        ))}
                                    </div>
                                ) : (
                                    <div className="text-description py-2.5">{t("capabilities.mcp.noTools")}</div>
                                )}
                            </VSCodePanelView>

                            <VSCodePanelView id="resources-view">
                                {(server.resources && server.resources.length > 0) ||
                                (server.resourceTemplates && server.resourceTemplates.length > 0) ? (
                                    <div className="flex flex-col gap-2 w-full pt-2">
                                        {[...(server.resourceTemplates || []), ...(server.resources || [])].map((item) => (
                                            <McpResourceRow
                                                item={item}
                                                key={"uriTemplate" in item ? item.uriTemplate : item.uri}
                                            />
                                        ))}
                                    </div>
                                ) : (
                                    <div className="py-2.5 text-description">{t("capabilities.mcp.noResources")}</div>
                                )}
                            </VSCodePanelView>

                            <VSCodePanelView id="prompts-view">
                                {server.prompts && server.prompts.length > 0 ? (
                                    <div
                                        style={{
                                            display: "flex",
                                            flexDirection: "column",
                                            gap: "8px",
                                            width: "100%",
                                            paddingTop: "8px",
                                        }}>
                                        {server.prompts.map((prompt) => (
                                            <McpPromptRow key={prompt.name} prompt={prompt} serverName={server.name} />
                                        ))}
                                    </div>
                                ) : (
                                    <div
                                        style={{
                                            padding: "10px 0",
                                            color: "var(--vscode-descriptionForeground)",
                                        }}>
                                        {t("capabilities.mcp.noPrompts")}
                                    </div>
                                )}
                            </VSCodePanelView>
                        </VSCodePanels>

                        {!isWorkspaceServer && (
                            <div className="my-2.5 mx-1.5">
                                <label className="block mb-1 text-[13px]">{t("capabilities.mcp.requestTimeout")}</label>
                                <LocalizedDropdown
                                    aria-label={t("capabilities.mcp.requestTimeout")}
                                    className="w-full"
                                    onChange={handleTimeoutChange}
                                    selectedLabel={selectedTimeout === undefined ? undefined : t(selectedTimeout.labelKey)}
                                    value={timeoutValue}>
                                    {TIMEOUT_OPTIONS.map((option) => (
                                        <LocalizedOption key={option.value} label={t(option.labelKey)} value={option.value} />
                                    ))}
                                </LocalizedDropdown>
                            </div>
                        )}
                        <div className="mx-1.5 mt-1 flex flex-col gap-2">
                            <Button
                                className="rounded-sm"
                                disabled={!canConnect || idle || connecting}
                                onClick={handleRestart}
                                size="sm"
                                variant="secondary">
                                {t(connecting ? "capabilities.mcp.restarting" : "capabilities.mcp.restart")}
                            </Button>
                            {hasEnvironmentReferences && clearVariablesButton}
                            {deleteButton}
                        </div>
                    </div>
                )
            )}
        </div>
    )
}

export default ServerRow
