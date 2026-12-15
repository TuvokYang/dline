import { EmptyRequest } from "@shared/proto/dline/common"
import { McpServers, ToggleMcpServerRequest } from "@shared/proto/dline/mcp"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import React, { useEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import { useWindowSize } from "react-use"
import PopupModalContainer from "@/components/common/PopupModalContainer"
import { Switch } from "@/components/ui/switch"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useTaskCapabilityToggles } from "@/hooks/useTaskCapabilityToggles"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { McpServiceClient } from "@/services/grpc-client"
import { getMcpServerDisplayName } from "@/utils/mcp"

const ServersToggleModal: React.FC = () => {
    const { t } = useUiTranslation()
    const { mcpEnabled, mcpMarketplaceCatalog, mcpServers, navigateToMcp, remoteConfigSettings, setMcpServers } =
        useExtensionState()
    const capabilityScope = useTaskCapabilityToggles()
    const [isVisible, setIsVisible] = useState(false)
    const [hasWorkspace, setHasWorkspace] = useState<boolean>()
    const buttonRef = useRef<HTMLDivElement>(null)
    const modalRef = useRef<HTMLDivElement>(null)
    const { width: viewportWidth, height: viewportHeight } = useWindowSize()
    const [arrowPosition, setArrowPosition] = useState(0)
    const [menuPosition, setMenuPosition] = useState(0)
    const toggleServer = (serverName: string, enabled: boolean) => {
        McpServiceClient.toggleMcpServer(
            ToggleMcpServerRequest.create({
                serverName,
                disabled: !enabled,
            }),
        )
            .then((response) => setMcpServers(convertProtoMcpServersToMcpServers(response.mcpServers)))
            .catch((error) => console.error("Failed to toggle MCP server:", error))
    }

    useEffect(() => {
        if (isVisible) {
            let current = true
            McpServiceClient.getLatestMcpServers(EmptyRequest.create({}))
                .then((response: McpServers) => {
                    if (current) {
                        setHasWorkspace(response.hasWorkspace)
                        const mcpServers = convertProtoMcpServersToMcpServers(response.mcpServers)
                        setMcpServers(mcpServers)
                        void capabilityScope.reconcile({
                            mcpServers: Object.fromEntries(mcpServers.map((server) => [server.name, server.disabled !== true])),
                        })
                    }
                })
                .catch((error) => {
                    console.error("Failed to fetch MCP servers:", error)
                })
            return () => {
                current = false
            }
        }
    }, [isVisible, setMcpServers, capabilityScope.reconcile])

    // Close modal when clicking outside
    useEffect(() => {
        if (!isVisible) return
        const dismissOutside = (event: PointerEvent) => {
            if (
                event.target instanceof Node &&
                !buttonRef.current?.contains(event.target) &&
                !modalRef.current?.contains(event.target)
            ) {
                setIsVisible(false)
            }
        }
        document.addEventListener("pointerdown", dismissOutside)
        return () => document.removeEventListener("pointerdown", dismissOutside)
    }, [isVisible])

    // Calculate positions for modal and arrow
    useEffect(() => {
        if (isVisible && buttonRef.current) {
            const buttonRect = buttonRef.current.getBoundingClientRect()
            const buttonCenter = buttonRect.left + buttonRect.width / 2
            const rightPosition = document.documentElement.clientWidth - buttonCenter - 5

            setArrowPosition(rightPosition)
            setMenuPosition(buttonRect.top + 1)
        }
    }, [isVisible])

    if (mcpEnabled === false) {
        return null
    }

    return (
        <div className="inline-flex min-w-0 max-w-full shrink-0 items-center">
            <div className="inline-flex w-full items-center" ref={buttonRef}>
                <Tooltip>
                    {!isVisible && <TooltipContent>{t("chatRows.menu.servers.manage")}</TooltipContent>}
                    <TooltipTrigger asChild>
                        <button
                            aria-label={isVisible ? t("chatRows.menu.servers.hide") : t("chatRows.menu.servers.show")}
                            className="chat-input-control-outline inline-flex size-[18.5px] shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-foreground shadow-none transition-colors duration-150 hover:bg-toolbar-hover focus-visible:bg-toolbar-hover"
                            onClick={() => {
                                if (!isVisible) setHasWorkspace(undefined)
                                setIsVisible(!isVisible)
                            }}
                            type="button">
                            <i className="codicon codicon-server" style={{ fontSize: "12.5px" }} />
                        </button>
                    </TooltipTrigger>
                </Tooltip>
            </div>

            {isVisible &&
                createPortal(
                    <PopupModalContainer $arrowPosition={arrowPosition} $menuPosition={menuPosition} ref={modalRef}>
                        <div className="flex-shrink-0 px-3 pt-2">
                            <div className="flex justify-between items-center mb-2.5">
                                <div className="m-0 text-sm font-medium">{t("chatRows.menu.servers.title")}</div>
                                <VSCodeButton
                                    appearance="icon"
                                    aria-label={t("chatRows.menu.servers.settings")}
                                    onClick={() => {
                                        setIsVisible(false)
                                        navigateToMcp("configure")
                                    }}>
                                    <span className="codicon codicon-gear text-[10px]" />
                                </VSCodeButton>
                            </div>
                        </div>

                        <div className="flex-1 overflow-y-auto px-3 pb-3" style={{ minHeight: 0 }}>
                            {mcpServers.length === 0 && (
                                <div className="my-5 text-center text-description">{t("capabilities.mcp.noInstalled")}</div>
                            )}
                            {mcpServers.map((server) => {
                                const globalFallback = !capabilityScope.isTaskScoped && hasWorkspace === false
                                const connectionDisabled = server.connectionDisabled ?? server.disabled === true
                                const connectionLocked = !globalFallback && connectionDisabled
                                const name = server.displayName ?? getMcpServerDisplayName(server.name, mcpMarketplaceCatalog)
                                const included = capabilityScope.snapshot?.mcpServers[server.name] ?? !server.disabled
                                const checked = globalFallback ? !connectionDisabled : !connectionLocked && included
                                const required =
                                    globalFallback &&
                                    remoteConfigSettings?.remoteMCPServers?.some(
                                        (remote) => remote.alwaysEnabled && readServerUrl(server.config) === remote.url,
                                    )
                                return (
                                    <div
                                        className="mb-2.5 flex items-center gap-4 bg-code-block-background p-2"
                                        key={server.name}>
                                        <span className="flex-1 break-all">{name}</span>
                                        <div title={connectionLocked ? t("capabilities.mcp.connectionDisabled") : undefined}>
                                            <Switch
                                                aria-label={t("capabilities.mcp.enable", { name })}
                                                checked={checked}
                                                disabled={
                                                    connectionLocked ||
                                                    required ||
                                                    (!capabilityScope.isTaskScoped && hasWorkspace === undefined) ||
                                                    (globalFallback && server.source === "workspace")
                                                }
                                                onCheckedChange={(enabled) => {
                                                    if (capabilityScope.isTaskScoped) {
                                                        void capabilityScope.updateToggle("mcpServers", server.name, enabled)
                                                    } else {
                                                        toggleServer(server.name, enabled)
                                                    }
                                                }}
                                            />
                                        </div>
                                        <div
                                            className={cn("ml-0.5 size-2 rounded-full", {
                                                "bg-success": server.status === "connected",
                                                "bg-warning": server.status === "connecting",
                                                "bg-error": server.status === "disconnected",
                                            })}
                                        />
                                    </div>
                                )
                            })}
                        </div>
                    </PopupModalContainer>,
                    document.body,
                )}
        </div>
    )
}

function readServerUrl(config: string): string | undefined {
    try {
        return JSON.parse(config).url
    } catch {
        return undefined
    }
}

export default ServersToggleModal
