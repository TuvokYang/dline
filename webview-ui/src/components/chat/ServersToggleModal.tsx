import { EmptyRequest } from "@shared/proto/dline/common"
import type { McpServers } from "@shared/proto/dline/mcp"
import { convertProtoMcpServersToMcpServers } from "@shared/proto-conversions/mcp/mcp-server-conversion"
import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import React, { useEffect, useLayoutEffect, useRef, useState } from "react"
import { createPortal } from "react-dom"
import PopupModalContainer from "@/components/common/PopupModalContainer"
import ServerRow from "@/components/mcp/configuration/tabs/installed/server-row/ServerRow"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useTaskCapabilityToggles } from "@/hooks/useTaskCapabilityToggles"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { McpServiceClient } from "@/services/grpc-client"

const ServersToggleModal: React.FC = () => {
    const { t } = useUiTranslation()
    const { mcpEnabled, mcpServers, navigateToMcp, setMcpServers } = useExtensionState()
    const capabilityScope = useTaskCapabilityToggles()
    const [isVisible, setIsVisible] = useState(false)
    const [hasWorkspace, setHasWorkspace] = useState<boolean>()
    const buttonRef = useRef<HTMLDivElement>(null)
    const modalRef = useRef<HTMLDivElement>(null)
    const [arrowPosition, setArrowPosition] = useState<number>()
    const [menuPosition, setMenuPosition] = useState(0)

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

    useLayoutEffect(() => {
        if (!isVisible || mcpEnabled === false) return
        const position = () => {
            const button = buttonRef.current?.getBoundingClientRect()
            const panel = modalRef.current?.getBoundingClientRect()
            if (!button || !panel) return
            const fromRight = panel.right - (button.left + button.width / 2)
            // The shared popup subtracts its 10px gutter. Hide the pointer if the trigger is outside the panel.
            setArrowPosition(fromRight >= 10 && fromRight <= panel.width - 10 ? fromRight + 5 : undefined)
            setMenuPosition(button.top + 1)
        }
        position()
        window.addEventListener("resize", position)
        return () => window.removeEventListener("resize", position)
    }, [isVisible, mcpEnabled])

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
                            aria-expanded={isVisible}
                            aria-haspopup="dialog"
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
                    <PopupModalContainer
                        $arrowPosition={arrowPosition ?? 0}
                        $menuPosition={menuPosition}
                        aria-label={t("chatRows.menu.servers.title")}
                        className={`mx-auto box-border max-w-[400px] ${arrowPosition === undefined ? "after:hidden" : ""}`}
                        ref={modalRef}
                        role="dialog">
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

                        <div className="min-h-0 flex-1 space-y-2.5 overflow-y-auto px-3 pb-3">
                            {mcpServers.length === 0 && (
                                <div className="my-5 text-center text-description">{t("capabilities.mcp.noInstalled")}</div>
                            )}
                            {mcpServers.map((server) => (
                                <ServerRow
                                    chatScope={{
                                        hasWorkspace,
                                        task: capabilityScope.isTaskScoped ? capabilityScope : undefined,
                                    }}
                                    hasTrashIcon={false}
                                    isExpandable={false}
                                    key={server.name}
                                    server={server}
                                />
                            ))}
                        </div>
                    </PopupModalContainer>,
                    document.body,
                )}
        </div>
    )
}

export default ServersToggleModal
