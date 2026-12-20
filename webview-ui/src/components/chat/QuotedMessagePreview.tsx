import { VSCodeButton } from "@vscode/webview-ui-toolkit/react"
import React from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"

interface QuotedMessagePreviewProps {
    text: string
    onDismiss: () => void
}

const QuotedMessagePreview: React.FC<QuotedMessagePreviewProps> = ({ text, onDismiss }) => {
    const { t } = useUiTranslation()

    return (
        <div className="flex items-start gap-2 px-4 pb-2.5 text-description">
            <span aria-hidden="true" className="codicon codicon-reply shrink-0 mt-0.5" />
            <div className="min-w-0 flex-1 line-clamp-3 whitespace-pre-wrap break-words text-sm leading-snug" title={text}>
                {text}
            </div>
            <VSCodeButton appearance="icon" aria-label={t("chatRows.quote.dismiss")} className="shrink-0" onClick={onDismiss}>
                <span className="codicon codicon-close" />
            </VSCodeButton>
        </div>
    )
}

export default QuotedMessagePreview
