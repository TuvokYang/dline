import type { UiMessage } from "@shared/ExtensionMessage"
import { BugIcon } from "lucide-react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { useAnchorSelection } from "@/task-interaction/interaction-selection"
import { PreviewDisclosure } from "./PreviewDisclosure"
import ReportBugPreview from "./ReportBugPreview"
import { toolIcon } from "./ToolPresentation"

/**
 * The GitHub issue draft row.
 *
 * While its interaction is pending the row is the editing surface: the supplement
 * and consent the user enters here are what the footer's Open GitHub Issue submits.
 * The card is height-bound so a long draft scrolls inside the chat.
 */
export function ReportBugRow({ message }: { message: UiMessage }) {
    const { t } = useUiTranslation()
    const selection = useAnchorSelection(message)
    const data = message.text ?? ""
    return (
        <PreviewDisclosure
            bodyClassName="min-h-0 overflow-y-auto overscroll-x-contain"
            icon={<BugIcon className={toolIcon} />}
            title={t("chatRows.header.reportBug")}>
            <div data-testid="report-bug-card">
                {selection ? (
                    <ReportBugPreview
                        data={data}
                        editable
                        key={message.ts}
                        onSelectionChange={selection.onChange}
                        selection={selection.values}
                    />
                ) : (
                    <ReportBugPreview data={data} />
                )}
            </div>
        </PreviewDisclosure>
    )
}
