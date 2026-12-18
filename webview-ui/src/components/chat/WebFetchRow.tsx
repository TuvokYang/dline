import type { UiSayTool } from "@shared/ExtensionMessage"
import { StringRequest } from "@shared/proto/dline/common"
import { ChevronDownIcon, ChevronRightIcon, Link2Icon } from "lucide-react"
import { useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { UiServiceClient } from "@/services/grpc-client"
import HostedCallDeferredNotice from "./HostedCallDeferredNotice"
import ToolCardHeader from "./ToolCardHeader"
import WebRequest from "./WebRequest"

interface WebFetchRowProps {
    pendingApproval: boolean
    url?: string
    webFetch?: UiSayTool["webFetch"]
}

interface FetchedContentProps {
    content: string
    expanded: boolean
    onToggle: () => void
}

/**
 * The page has its own disclosure so the source and any errors can remain visible.
 */
const FetchedContent = ({ content, expanded, onToggle }: FetchedContentProps) => {
    const { t } = useUiTranslation()
    return (
        <div className="flex min-h-0 flex-col border-t border-editor-widget-border/50 pt-1.5">
            <button
                aria-expanded={expanded}
                aria-label={expanded ? t("chatRows.webFetch.collapseContent") : t("chatRows.webFetch.expandContent")}
                className="flex w-full shrink-0 cursor-pointer items-center gap-1 border-0 bg-transparent text-left text-xs text-description"
                data-testid="web-fetch-details-toggle"
                onClick={onToggle}
                type="button">
                {expanded ? (
                    <ChevronDownIcon aria-hidden="true" className="size-3 shrink-0" />
                ) : (
                    <ChevronRightIcon aria-hidden="true" className="size-3 shrink-0" />
                )}
                <span>{expanded ? t("chatRows.webFetch.collapseLabel") : t("chatRows.webFetch.showLabel")}</span>
            </button>
            {expanded && (
                <div
                    className="mt-1 min-h-7 max-h-[40vh] overflow-y-auto overscroll-contain border-t border-editor-widget-border/50 pt-1.5 pr-1"
                    data-testid="web-fetch-results">
                    <div className="ph-no-capture break-words whitespace-pre-wrap text-xs">{content}</div>
                </div>
            )}
        </div>
    )
}

const WebFetchRow = ({ pendingApproval, url, webFetch }: WebFetchRowProps) => {
    const { t } = useUiTranslation()
    const resolvedUrl = webFetch?.url || url || ""
    const source = webFetch?.source
    const label = source
        ? `${source.label} (${
              source.execution === "hosted" ? t("chatRows.webSearch.execution.hosted") : t("chatRows.webSearch.execution.dline")
          })`
        : undefined
    const content = webFetch?.content
    const httpStatus = webFetch?.statusCode === undefined ? undefined : `HTTP ${webFetch.statusCode}`
    const [contentExpanded, setContentExpanded] = useState(false)
    const toggleContent = () => setContentExpanded((expanded) => !expanded)

    return (
        <ToolCardHeader
            error={webFetch?.error}
            icon={<Link2Icon className="size-4" />}
            kind="web-fetch"
            pendingApproval={pendingApproval}
            result={httpStatus}
            status={webFetch?.status}
            target={resolvedUrl}
            title={t("chatRows.webFetch.title", { ask: pendingApproval })}>
            <div className="flex min-h-0 flex-col gap-[inherit]">
                <WebRequest
                    kind="web-fetch"
                    pendingApproval={pendingApproval}
                    source={[label, httpStatus].filter(Boolean).join(" · ")}>
                    {resolvedUrl && (
                        <button
                            className="block w-full cursor-pointer text-left leading-5 text-link underline focus-visible:-outline-offset-1"
                            onClick={() => {
                                UiServiceClient.openUrl(StringRequest.create({ value: resolvedUrl })).catch((error) => {
                                    console.error("Failed to open URL:", error)
                                })
                            }}
                            type="button">
                            <span className="block break-all text-left [direction:ltr]">{resolvedUrl}</span>
                        </button>
                    )}
                    {webFetch?.prompt && (
                        <div className="text-xs leading-5 whitespace-pre-wrap text-description">{webFetch.prompt}</div>
                    )}
                </WebRequest>
                {webFetch?.status === "deferred" && <HostedCallDeferredNotice action="fetch" testId="web-fetch-deferred" />}
                {content && <FetchedContent content={content} expanded={contentExpanded} onToggle={toggleContent} />}
            </div>
        </ToolCardHeader>
    )
}

export default WebFetchRow
