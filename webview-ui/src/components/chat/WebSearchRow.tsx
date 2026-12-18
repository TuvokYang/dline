import type { UiSayTool } from "@shared/ExtensionMessage"
import type { HostedWebSearchOperation } from "@shared/web-tools"
import { ChevronDownIcon, ChevronRightIcon, SearchIcon, TriangleAlertIcon } from "lucide-react"
import { useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import HostedCallDeferredNotice from "./HostedCallDeferredNotice"
import { ToolBody } from "./ToolBody"
import ToolCardHeader from "./ToolCardHeader"
import WebRequest from "./WebRequest"

interface WebSearchRowProps {
    pendingApproval: boolean
    query?: string
    webSearch?: UiSayTool["webSearch"]
}

function operationLines(operation: HostedWebSearchOperation | undefined, fallback: string | undefined): string[] {
    switch (operation?.type) {
        case "search":
            return operation.queries
        case "open_page":
            return [operation.url]
        case "find_in_page":
            return [operation.url, operation.pattern]
        case "unknown":
        case undefined:
            return fallback ? [fallback] : []
    }
}

function resultTitle(title: string | undefined, url: string): string {
    if (title) return title
    try {
        return new URL(url).hostname || url
    } catch {
        return url
    }
}

const WebSearchRow = ({ pendingApproval, query, webSearch }: WebSearchRowProps) => {
    const { t } = useUiTranslation()
    const source = webSearch?.source
    const sourceSuffix =
        source?.execution === "hosted"
            ? t("chatRows.webSearch.execution.hosted")
            : source?.execution === "dline"
              ? t("chatRows.webSearch.execution.dline")
              : undefined
    const sourceLabel = source ? `${source.label}${sourceSuffix ? ` (${sourceSuffix})` : ""}` : undefined
    const operation = webSearch?.operation
    const operationTitle =
        operation?.type === "open_page"
            ? t("chatRows.webSearch.title.openPage", { ask: pendingApproval })
            : operation?.type === "find_in_page"
              ? t("chatRows.webSearch.title.findInPage", { ask: pendingApproval })
              : t("chatRows.webSearch.title.search", { ask: pendingApproval })
    const operationDetails = operationLines(operation, webSearch?.query || query)
    const items = webSearch?.items ?? []
    const [detailsExpanded, setDetailsExpanded] = useState(false)
    const toggleDetails = () => setDetailsExpanded((expanded) => !expanded)

    return (
        <ToolCardHeader
            error={webSearch?.error}
            icon={<SearchIcon className="size-4" />}
            kind="web-search"
            pendingApproval={pendingApproval}
            status={webSearch?.status}
            target={operationDetails.join(" · ")}
            title={operationTitle}>
            <ToolBody className="gap-[inherit]">
                <WebRequest kind="web-search" pendingApproval={pendingApproval} source={sourceLabel}>
                    {operationDetails.map((detail, index) => (
                        <div className="whitespace-pre-wrap" key={`${index}:${detail}`}>
                            {detail}
                        </div>
                    ))}
                </WebRequest>
                {webSearch?.status === "deferred" && <HostedCallDeferredNotice action="search" testId="web-search-deferred" />}
                {webSearch?.notice && (
                    <div
                        className="flex items-start gap-2 rounded border border-editor-widget-border/50 p-2 text-description"
                        data-testid="web-search-notice">
                        <TriangleAlertIcon className="mt-0.5 size-3 shrink-0" />
                        <span className="break-words text-xs">{webSearch.notice}</span>
                    </div>
                )}
                {items.length > 0 && (
                    <>
                        <button
                            aria-expanded={detailsExpanded}
                            aria-label={
                                detailsExpanded ? t("chatRows.webSearch.collapseResults") : t("chatRows.webSearch.expandResults")
                            }
                            className="flex w-full shrink-0 cursor-pointer items-center gap-1 border-0 border-t border-editor-widget-border/50 bg-transparent pt-2 text-left text-xs text-description"
                            data-testid="web-search-details-toggle"
                            onClick={toggleDetails}
                            type="button">
                            {detailsExpanded ? (
                                <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
                            ) : (
                                <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
                            )}
                            <span>
                                {detailsExpanded
                                    ? t("chatRows.webSearch.hideResults", { count: items.length })
                                    : t("chatRows.webSearch.showResults", { count: items.length })}
                            </span>
                        </button>
                        {detailsExpanded && (
                            <div
                                className="tool-result min-h-7 space-y-2 overscroll-contain border-t border-editor-widget-border/50 pt-1.5"
                                data-testid="web-search-results">
                                {items.map((item) => (
                                    <div className="space-y-0.5" key={item.url}>
                                        <div className="font-medium ph-no-capture break-words">
                                            {resultTitle(item.title, item.url)}
                                        </div>
                                        <div className="text-link ph-no-capture break-all text-xs">{item.url}</div>
                                        {item.snippet && (
                                            <div className="text-description ph-no-capture break-words text-xs">
                                                {item.snippet}
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        )}
                    </>
                )}
            </ToolBody>
        </ToolCardHeader>
    )
}

export default WebSearchRow
