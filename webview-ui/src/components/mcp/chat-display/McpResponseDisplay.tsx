import { DEFAULT_MCP_DISPLAY_MODE } from "@shared/McpDisplayMode"
import { VSCodeProgressRing } from "@vscode/webview-ui-toolkit/react"
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react"
import React, { useCallback, useEffect, useMemo, useState } from "react"
import styled, { css } from "styled-components"
import ChatErrorBoundary from "@/components/chat/ChatErrorBoundary"
import { TOOL_RESPONSE_MAX_HEIGHT } from "@/components/chat/constants"
import { CODE_BLOCK_BG_COLOR } from "@/components/common/CodeBlock"
import { CopyButton } from "@/components/common/CopyButton"
import MarkdownBlock from "@/components/common/MarkdownBlock"
import { DropdownContainer } from "@/components/settings/ApiOptions"
import { updateSetting } from "@/components/settings/utils/settingsHandlers"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { useExtensionState } from "../../../context/ExtensionStateContext"
import ImagePreview from "./ImagePreview"
import LinkPreview from "./LinkPreview"
import McpDisplayModeDropdown from "./McpDisplayModeDropdown"
import { useResponseMode } from "./McpResponseModes"
import { buildDisplaySegments, DisplaySegment, processResponseUrls, truncateDataUris, UrlMatch } from "./utils/mcpRichUtil"
import { responsePreview } from "./utils/responsePreview"

// Maximum number of URLs to process in total, per response
export const MAX_URLS = 50

const ResponseHeader = styled.div<{ $embedded: boolean }>`
	display: flex;
	flex-shrink: 0;
	justify-content: space-between;
	align-items: center;
	padding: 5px 5px 5px 8px;
	color: var(--vscode-descriptionForeground);
	cursor: pointer;
	user-select: none;
	margin-bottom: 8px;
	font-family: var(--vscode-font-family);
	font-size: var(--vscode-font-size);

	&:hover {
		background-color: var(--vscode-toolbar-hoverBackground);
	}

	${({ $embedded }) =>
        $embedded &&
        css`
            margin-inline: 0.625rem;
            padding: 0.25rem;
            border-radius: var(--radius-sm);
            color: var(--vscode-foreground);
        `}

	.header-title {
		display: flex;
		align-items: center;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		margin-right: 8px;
	}

	.header-icon {
		margin-right: 6px;
	}
`

const ResponseContainer = styled.div<{ $embedded?: boolean }>`
	position: relative;
	display: flex;
	flex-direction: column;
	max-height: ${TOOL_RESPONSE_MAX_HEIGHT};
	font-family: var(--vscode-editor-font-family, monospace);
	font-size: var(--vscode-editor-font-size, 12px);
	background-color: ${CODE_BLOCK_BG_COLOR};
	color: var(--vscode-editor-foreground, #d4d4d4);
	border-radius: 3px;
	overflow: hidden;
	z-index: 0;

	.response-content {
		min-height: 0;
		overflow-x: auto;
		overflow-y: auto;
		overscroll-behavior-x: contain;
		user-select: text;
		max-width: 100%;
		padding: ${({ $embedded }) => ($embedded ? "4px 10px" : "6px 10px")};
	}

	${({ $embedded }) =>
        $embedded &&
        css`
			/* The request card owns the frame and the height bound, so the response
			   only separates itself from the request and shrinks into what is left. */
			min-height: 0;
			max-height: none;
			background-color: transparent;
			border: none;
			border-radius: 0;
		`}
`

// Style for URL text to ensure proper wrapping
const UrlText = styled.div`
	white-space: pre-wrap;
	word-break: break-all;
	overflow-wrap: break-word;
	font-family: var(--vscode-editor-font-family, monospace);
	font-size: var(--vscode-editor-font-size, 12px);
`

interface McpResponseDisplayProps {
    responseText: string
    rowTs?: number
    /**
     * Render as the lower section of an MCP request card. The card supplies the
     * background and height budget; the response keeps its own collapse
     * toggle and scrolling content area.
     */
    embedded?: boolean
}

const McpResponseDisplay: React.FC<McpResponseDisplayProps> = ({ responseText, rowTs, embedded = false }) => {
    const { t } = useUiTranslation()
    const { mcpResponsesCollapsed, mcpDisplayMode: fallback = DEFAULT_MCP_DISPLAY_MODE } = useExtensionState()
    const containerStyle = embedded ? undefined : { maxHeight: TOOL_RESPONSE_MAX_HEIGHT }
    const [isExpanded, setIsExpanded] = useState(!mcpResponsesCollapsed)
    const [selection, selectMode] = useResponseMode(rowTs)
    const preview = useMemo(
        () => (isExpanded ? responsePreview(responseText, fallback, MAX_URLS) : undefined),
        [isExpanded, responseText, fallback],
    )
    const mode = selection === "auto" ? preview?.mode : selection
    const [isLoading, setIsLoading] = useState(false)
    const [urlMatches, setUrlMatches] = useState<UrlMatch[]>([])
    const [error, setError] = useState<string | null>(null)

    const toggleExpand = useCallback(() => {
        setIsExpanded(!isExpanded)
        updateSetting("mcpResponsesCollapsed", isExpanded)
    }, [isExpanded])

    // Only an explicit rich selection can request previews for external links.
    useEffect(() => {
        if (!isExpanded || selection !== "rich") {
            setIsLoading(false)
            setUrlMatches((previous) => (previous.length ? [] : previous))
            setError(null)
            return
        }
        setIsLoading(true)
        setError(null)
        const cleanup = processResponseUrls(
            responseText || "",
            MAX_URLS,
            (matches) => {
                setUrlMatches(matches)
                setIsLoading(false)
            },
            (updatedMatches) => {
                setUrlMatches(updatedMatches)
            },
            (errorMessage) => {
                setError(errorMessage)
                setIsLoading(false)
            },
        )

        return cleanup
    }, [responseText, selection, isExpanded])

    // Helper function to render a display segment
    const renderSegment = (segment: DisplaySegment): JSX.Element => {
        switch (segment.type) {
            case "text":
            case "url":
                return <UrlText key={segment.key}>{segment.content}</UrlText>

            case "image":
                return (
                    <div key={segment.key}>
                        <ImagePreview url={segment.url!} />
                    </div>
                )

            case "link":
                return (
                    <div key={segment.key} style={{ margin: "10px 0" }}>
                        <LinkPreview url={segment.url!} />
                    </div>
                )

            case "error":
                return (
                    <div
                        key={segment.key}
                        style={{
                            margin: "10px 0",
                            padding: "8px",
                            color: "var(--vscode-errorForeground)",
                            border: "1px solid var(--vscode-editorError-foreground)",
                            borderRadius: "4px",
                            height: "128px",
                            overflow: "auto",
                        }}>
                        {segment.content}
                    </div>
                )

            default:
                return <React.Fragment key={segment.key} />
        }
    }

    // Function to render content based on display mode
    const renderContent = () => {
        if (!isExpanded) {
            return null
        }

        if (selection === "auto" && mode === "rich") {
            if (!preview?.parts) return <UrlText>{responseText}</UrlText>
            return preview.parts.map(({ kind, offset, content }) => {
                if (kind === "image") return <ImagePreview key={offset} url={content} />
                if (kind === "markdown") return <MarkdownBlock key={offset} markdown={content} />
                return <UrlText key={offset}>{content}</UrlText>
            })
        }

        if (isLoading && mode === "rich") {
            return (
                <div style={{ display: "flex", justifyContent: "center", alignItems: "center", height: "50px" }}>
                    <VSCodeProgressRing aria-label={t("capabilities.mcp.loadingResponse")} />
                </div>
            )
        }

        if (mode === "plain") {
            return <UrlText className="ph-no-capture">{responseText}</UrlText>
        }

        if (mode === "markdown") {
            return <MarkdownBlock markdown={truncateDataUris(responseText, t)} />
        }

        if (error) {
            return (
                <>
                    <div role="alert" style={{ color: "var(--vscode-errorForeground)", marginBottom: "10px" }}>
                        {t("capabilities.mcp.processingError")}
                        <details>
                            <summary>{t("capabilities.diagnostics")}</summary>
                            {error}
                        </details>
                    </div>
                    <UrlText>{responseText}</UrlText>
                </>
            )
        }

        if (mode === "rich") {
            const segments = buildDisplaySegments(responseText, urlMatches, t)
            return <>{segments.map(renderSegment)}</>
        }

        return null
    }

    try {
        return (
            <ResponseContainer $embedded={embedded} data-testid="mcp-response-card" style={containerStyle}>
                <ResponseHeader
                    $embedded={embedded}
                    data-testid="mcp-response-header"
                    style={{ marginBottom: isExpanded ? "4px" : "0px" }}>
                    <button
                        aria-expanded={isExpanded}
                        className="header-title min-w-0 flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-inherit"
                        data-testid="mcp-response-toggle"
                        onClick={toggleExpand}
                        type="button">
                        {isExpanded ? (
                            <ChevronDownIcon className="header-icon" size={16} />
                        ) : (
                            <ChevronRightIcon className="header-icon" size={16} />
                        )}
                        {t("capabilities.mcp.response")}
                    </button>
                    {preview && (
                        <DropdownContainer className="min-w-0 max-w-[65%]">
                            <McpDisplayModeDropdown
                                automatic={preview.mode}
                                className="max-w-full"
                                onChange={selectMode}
                                onClick={(e) => e.stopPropagation()}
                                value={selection}
                            />
                        </DropdownContainer>
                    )}
                    {isExpanded && responseText && <CopyButton className="ml-1 shrink-0" textToCopy={responseText} />}
                </ResponseHeader>

                {isExpanded && (
                    <div
                        className="tool-result-content response-content card-scroll-inset themed-scrollbar"
                        data-testid="mcp-response-content"
                        style={{ overflowY: "auto" }}>
                        {renderContent()}
                    </div>
                )}
            </ResponseContainer>
        )
    } catch (_error) {
        console.log("Error rendering MCP response - falling back to plain text") // Restored comment
        // Fallback for critical rendering errors
        return (
            <ResponseContainer $embedded={embedded} data-testid="mcp-response-card" style={containerStyle}>
                <ResponseHeader $embedded={embedded}>
                    <button
                        aria-expanded={isExpanded}
                        className="header-title flex-1 cursor-pointer border-0 bg-transparent p-0 text-left text-inherit"
                        onClick={toggleExpand}
                        type="button">
                        {isExpanded ? (
                            <ChevronDownIcon className="header-icon" size={16} />
                        ) : (
                            <ChevronRightIcon className="header-icon" size={16} />
                        )}
                        {t("capabilities.mcp.responseError")}
                    </button>
                    {isExpanded && responseText && <CopyButton className="ml-1 shrink-0" textToCopy={responseText} />}
                </ResponseHeader>
                {isExpanded && (
                    <div
                        className="response-content card-scroll-inset themed-scrollbar"
                        data-testid="mcp-response-content"
                        style={{ overflowY: "auto" }}>
                        <div style={{ color: "var(--vscode-errorForeground)" }}>{t("capabilities.mcp.parsingError")}</div>
                        <UrlText>{responseText}</UrlText>
                    </div>
                )}
            </ResponseContainer>
        )
    }
}

// Wrap the entire McpResponseDisplay component with an error boundary
const McpResponseDisplayWithErrorBoundary: React.FC<McpResponseDisplayProps> = (props) => {
    const { t } = useUiTranslation()
    return (
        <ChatErrorBoundary errorBody={t("capabilities.mcp.boundaryBody")} errorTitle={t("capabilities.mcp.responseBoundary")}>
            <McpResponseDisplay {...props} />
        </ChatErrorBoundary>
    )
}

export default McpResponseDisplayWithErrorBoundary
