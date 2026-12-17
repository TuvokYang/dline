import { UiMessage } from "@shared/ExtensionMessage"
import React, { memo, useCallback } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { highlightSubmittedMessage } from "./Highlights"

interface StickyUserMessageProps {
    readonly lastUserMessage: UiMessage | null
    readonly onScrollToMessage?: () => void
    readonly isVisible: boolean
}

/**
 * A sticky header component that displays the last user message
 * Shows when user scrolls down, allowing quick navigation back to their message
 */
export const StickyUserMessage: React.FC<StickyUserMessageProps> = memo(
    ({ lastUserMessage, onScrollToMessage, isVisible }) => {
        const { t } = useUiTranslation()
        const handleClick = useCallback(() => {
            if (onScrollToMessage) {
                onScrollToMessage()
            }
        }, [onScrollToMessage])

        const handleKeyDown = useCallback(
            (e: React.KeyboardEvent) => {
                if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault()
                    if (onScrollToMessage) {
                        onScrollToMessage()
                    }
                }
            },
            [onScrollToMessage],
        )

        const messageText = lastUserMessage?.text?.trim()

        // Don't render if no user message or not visible
        if (!messageText || !isVisible) {
            return null
        }
        const highlightedText = highlightSubmittedMessage(lastUserMessage, false)

        return (
            <button
                aria-label={t("chatInput.header.scrollMessage", { message: messageText })}
                className={cn(
                    "pointer-events-auto relative flex w-full items-center px-2.5 pt-2 pb-2 cursor-pointer select-none",
                    "rounded-[3px] border-0 bg-[var(--chat-anchor)] text-left text-foreground hover:brightness-105",
                )}
                onClick={handleClick}
                onKeyDown={handleKeyDown}
                title={t("chatInput.header.scrollMessageHint")}
                type="button">
                {/* Message text (truncated via CSS text-ellipsis) */}
                <div className="ph-no-capture min-w-0 flex-1 truncate text-sm">{highlightedText}</div>
            </button>
        )
    },
    (prevProps, nextProps) => {
        return (
            prevProps.lastUserMessage?.ts === nextProps.lastUserMessage?.ts &&
            prevProps.lastUserMessage?.text === nextProps.lastUserMessage?.text &&
            prevProps.lastUserMessage?.submittedInputs === nextProps.lastUserMessage?.submittedInputs &&
            prevProps.isVisible === nextProps.isVisible
        )
    },
)

StickyUserMessage.displayName = "StickyUserMessage"
