import type { UiMessage } from "@shared/ExtensionMessage"
import { PresentationIcon } from "lucide-react"
import { memo } from "react"
import MarkdownBlock from "@/components/common/MarkdownBlock"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ResultHeader } from "./ResultHeader"

interface GenerateReportProps {
    title?: string
    content: string
    message: UiMessage
}

const GenerateReportRow = memo(({ title, content, message }: GenerateReportProps) => {
    const { t } = useUiTranslation()
    return (
        <div className="relative rounded-sm border border-foreground/20 bg-foreground/5 p-2 pt-3">
            <ResultHeader
                content={content}
                icon={<PresentationIcon className="size-4 shrink-0" />}
                message={message}
                title={title || t("chatRows.report.defaultTitle")}
            />
            <div className="relative w-full rounded-b-sm border-t border-foreground/15 pt-1.5">
                <div className="plan-completion-content p-2 pt-1.5 w-full [&_hr]:opacity-20 [&_p:last-child]:mb-0 max-h-[50vh] overflow-y-auto overscroll-contain">
                    <div className="wrap-anywhere [&_hr]:opacity-20">
                        <MarkdownBlock markdown={content} />
                    </div>
                </div>
            </div>
        </div>
    )
})

GenerateReportRow.displayName = "GenerateReportRow"

export default GenerateReportRow
