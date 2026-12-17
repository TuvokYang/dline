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
            className="relative flex max-h-[80vh] flex-col overflow-hidden rounded-sm border border-link/30 bg-link/5 p-2 pt-3"
            data-testid="plan-completion-card">
            <ResultHeader
                content={text}
                icon={<NotepadTextIcon className={cn(toolIcon, "text-link")} />}
                message={message}
                title={t("chatRows.plan.created")}
            />
            <div
                className="relative min-h-0 w-full flex-auto overflow-y-auto overscroll-x-contain rounded-b-sm border-t border-link/20"
                data-testid="plan-completion-scroll">
                <div className="plan-completion-content p-2 pt-3 w-full [&_hr]:opacity-20 [&_p:last-child]:mb-0">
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
