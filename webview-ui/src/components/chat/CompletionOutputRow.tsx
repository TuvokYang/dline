import type { UiMessage } from "@shared/ExtensionMessage"
import { Int64Request } from "@shared/proto/dline/common"
import { memo } from "react"
import { PLATFORM_CONFIG, PlatformType } from "@/config/platform.config"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { TaskServiceClient } from "@/services/grpc-client"
import SuccessButton from "../common/SuccessButton"
import type { QuoteButtonState } from "./ChatRow"
import { TOOL_RESPONSE_SCROLL_CLASS } from "./constants"
import { MarkdownRow } from "./MarkdownRow"
import QuoteButton from "./QuoteButton"
import { ResultHeader } from "./ResultHeader"
import { toolIcon } from "./ToolPresentation"

/** The plan notepad with the lower lines replaced by the completion check. */
export function CompletedPlanIcon() {
    return (
        <svg
            aria-hidden="true"
            className={cn(toolIcon, "text-success")}
            fill="none"
            stroke="currentColor"
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeWidth="2"
            viewBox="0 0 24 24">
            <rect height="18" rx="2" width="18" x="3" y="4" />
            <path d="M8 2v4m4-4v4m4-4v4M7 10h10m-10 6 3.5 3 6.5-6" />
        </svg>
    )
}

interface CompletionOutputRowProps {
    text: string
    quoteButtonState: QuoteButtonState
    handleQuoteClick: () => void
    message: UiMessage
    showActionRow?: boolean
    seeNewChangesDisabled: boolean
    setSeeNewChangesDisabled: (value: boolean) => void
    explainChangesDisabled: boolean
    setExplainChangesDisabled: (value: boolean) => void
    elapsedLabel?: string
}

export const CompletionOutputRow = memo(
    ({
        message,
        text,
        quoteButtonState,
        showActionRow,
        seeNewChangesDisabled,
        setSeeNewChangesDisabled,
        explainChangesDisabled,
        setExplainChangesDisabled,
        elapsedLabel,
        handleQuoteClick,
    }: CompletionOutputRowProps) => {
        const { t } = useUiTranslation()
        return (
            <div>
                <div className="rounded-sm border border-success/20 overflow-visible bg-success/10 p-2 pt-3">
                    <ResultHeader
                        content={text}
                        elapsedLabel={elapsedLabel}
                        icon={<CompletedPlanIcon />}
                        message={message}
                        title={t("chatRows.header.taskCompleted")}
                    />
                    <div className="w-full relative border-t-1 border-description/20 rounded-b-sm">
                        <div
                            className={cn(
                                "completion-output-content p-2 pt-3 w-full [&_hr]:opacity-20 [&_p:last-child]:mb-0 rounded-sm",
                                TOOL_RESPONSE_SCROLL_CLASS,
                            )}
                            data-testid="completion-output-scroll">
                            <MarkdownRow markdown={text} />
                            {quoteButtonState.visible && (
                                <QuoteButton left={quoteButtonState.left} onClick={handleQuoteClick} top={quoteButtonState.top} />
                            )}
                        </div>
                    </div>
                </div>
                {/* Action Buttons */}
                {showActionRow && (
                    <CompletionOutputActionRow
                        explainChangesDisabled={explainChangesDisabled}
                        messageTs={message.ts}
                        seeNewChangesDisabled={seeNewChangesDisabled}
                        setExplainChangesDisabled={setExplainChangesDisabled}
                        setSeeNewChangesDisabled={setSeeNewChangesDisabled}
                    />
                )}
            </div>
        )
    },
)

CompletionOutputRow.displayName = "CompletionOutputRow"

const CompletionOutputActionRow = memo(
    ({
        seeNewChangesDisabled,
        setSeeNewChangesDisabled,
        explainChangesDisabled,
        setExplainChangesDisabled,
        messageTs,
    }: {
        seeNewChangesDisabled: boolean
        setSeeNewChangesDisabled: (value: boolean) => void
        explainChangesDisabled: boolean
        setExplainChangesDisabled: (value: boolean) => void
        messageTs: number
    }) => {
        const { t } = useUiTranslation()
        return (
            <div style={{ paddingTop: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                <SuccessButton
                    disabled={seeNewChangesDisabled}
                    onClick={() => {
                        setSeeNewChangesDisabled(true)
                        TaskServiceClient.taskCompletionViewChanges(
                            Int64Request.create({
                                value: messageTs,
                            }),
                        ).catch((err) => console.error("Failed to show task completion view changes:", err))
                    }}
                    style={{
                        cursor: seeNewChangesDisabled ? "wait" : "pointer",
                        width: "100%",
                    }}>
                    <i className="codicon codicon-new-file" style={{ marginRight: 6 }} />
                    {t("chatRows.completion.viewChanges")}
                </SuccessButton>

                {PLATFORM_CONFIG.type === PlatformType.VSCODE && (
                    <SuccessButton
                        disabled={explainChangesDisabled}
                        onClick={() => {
                            setExplainChangesDisabled(true)
                            TaskServiceClient.explainChanges({
                                metadata: {},
                                messageTs,
                            }).catch((err) => {
                                console.error("Failed to explain changes:", err)
                                setExplainChangesDisabled(false)
                            })
                        }}
                        style={{
                            cursor: explainChangesDisabled ? "wait" : "pointer",
                            width: "100%",
                        }}>
                        <i className="codicon codicon-comment-discussion" style={{ marginRight: 6 }} />
                        {explainChangesDisabled ? t("chatRows.completion.explaining") : t("chatRows.completion.explainChanges")}
                    </SuccessButton>
                )}
            </div>
        )
    },
)
