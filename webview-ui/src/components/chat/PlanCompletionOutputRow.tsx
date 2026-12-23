import type { UiMessage } from "@shared/ExtensionMessage"
import { NotepadTextIcon } from "lucide-react"
import { memo } from "react"
import MarkdownBlock from "@/components/common/MarkdownBlock"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { ResultHeader } from "./ResultHeader"
import { toolIcon } from "./ToolPresentation"

interface PlanCompletionOutputProps {
    text: string
    message: UiMessage
}

const PlanCompletionOutputRow = memo(({ text, message }: PlanCompletionOutputProps) => {
    const { t } = useUiTranslation()
    return (
        <div
            className="relative flex max-h-[200vh] min-h-0 flex-col overflow-hidden rounded-sm border border-link/30 bg-link/5 p-2 pt-3"
            data-testid="plan-completion-card">
            <ResultHeader
                content={text}
                icon={<NotepadTextIcon className={cn(toolIcon, "text-link")} />}
                message={message}
                title={t("chatRows.plan.created")}
            />
            <div className="relative flex min-h-0 w-full flex-col rounded-b-sm border-t border-link/20 pt-1.5">
                <div
                    className="plan-completion-content min-h-0 w-full overflow-y-auto overscroll-x-contain p-2 pt-1.5 [&_hr]:opacity-20 [&_p:last-child]:mb-0"
                    data-testid="plan-completion-scroll">
                    <div className="wrap-anywhere [&_hr]:opacity-20">
                        <MarkdownBlock markdown={text} />
                    </div>
                </div>
            </div>
        </div>
    )
})

PlanCompletionOutputRow.displayName = "PlanCompletionOutputRow"

export default PlanCompletionOutputRow
