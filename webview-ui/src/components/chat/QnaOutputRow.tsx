import { MessageCircleQuestionIcon } from "lucide-react"
import { memo } from "react"
import MarkdownBlock from "@/components/common/MarkdownBlock"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ResultHeader } from "./ResultHeader"

interface QnaOutputProps {
    text: string
}

const MAX_MARKDOWN_QNA_LENGTH = 32 * 1024

function createPlainTextPreview(text: string): string {
    const preview = text.slice(0, MAX_MARKDOWN_QNA_LENGTH)
    const finalCodeUnit = preview.charCodeAt(preview.length - 1)
    return finalCodeUnit >= 0xd800 && finalCodeUnit <= 0xdbff ? preview.slice(0, -1) : preview
}

const QnaOutputRow = memo(({ text }: QnaOutputProps) => {
    const { t } = useUiTranslation()
    const usesPlainTextPreview = text.length > MAX_MARKDOWN_QNA_LENGTH
    const displayedText = usesPlainTextPreview ? createPlainTextPreview(text) : text

    return (
        <div className="relative flex max-h-[60vh] min-h-0 flex-col overflow-hidden rounded-sm border border-yellow-500/12.5 bg-yellow-400/5 p-2 pt-3 text-foreground">
            <ResultHeader
                content={text}
                icon={<MessageCircleQuestionIcon className="size-4 shrink-0" />}
                title={t("chatRows.qna.title")}
            />
            <div className="relative flex min-h-0 w-full flex-col rounded-b-sm border-t border-yellow-500/10">
                <div className="plan-completion-content min-h-0 min-w-0 overflow-y-auto overscroll-x-contain p-2 pt-3 w-full [&_hr]:opacity-20 [&_p:last-child]:mb-0">
                    <div className="wrap-anywhere [&_hr]:opacity-20">
                        {usesPlainTextPreview ? (
                            <>
                                <div className="whitespace-pre-wrap break-words" data-testid="qna-output-preview">
                                    {displayedText}
                                </div>
                                <div className="mt-3 text-xs text-description" data-testid="qna-output-preview-notice">
                                    {t("chatRows.qna.previewNotice")}
                                </div>
                            </>
                        ) : (
                            <MarkdownBlock markdown={displayedText} />
                        )}
                    </div>
                </div>
            </div>
        </div>
    )
})

QnaOutputRow.displayName = "QnaOutputRow"

export default QnaOutputRow
