import { MilestoneIcon, ReplyIcon } from "lucide-react"
import { memo } from "react"
import { CopyButton } from "@/components/common/CopyButton"
import MarkdownBlock from "@/components/common/MarkdownBlock"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { toolIcon } from "./ToolPresentation"

/** The two non-turn-ending updates the model posts while it keeps working. */
export type AgentUpdateKind = "reply" | "phase_report"

const UPDATE_PRESENTATION: Record<
    AgentUpdateKind,
    { labelKey: "chatRows.agentUpdate.reply" | "chatRows.agentUpdate.phaseReport"; testId: string }
> = {
    reply: { labelKey: "chatRows.agentUpdate.reply", testId: "working-respond-row" },
    phase_report: { labelKey: "chatRows.agentUpdate.phaseReport", testId: "phase-report-row" },
}

/**
 * Long content scrolls inside the row instead of pushing the conversation away.
 * The standard scrollbar properties are set on the element itself so the thumb
 * follows the theme's slider color in every theme, without arrow buttons.
 */
const BODY_CLASSNAMES =
    "min-h-0 overflow-y-auto overscroll-x-contain [scrollbar-width:thin] [scrollbar-color:var(--vscode-scrollbarSlider-background,rgba(121,121,121,0.4))_transparent]"

interface AgentUpdateRowProps {
    kind: AgentUpdateKind
    text: string
}

/**
 * A reply or a phase report: a thin outline over a faint fill, one quiet header line.
 *
 * A phase report sets its header
 * apart with a divider, which is what tells it apart from a reply at a glance.
 */
const AgentUpdateRow = memo(({ kind, text }: AgentUpdateRowProps) => {
    const { t } = useUiTranslation()
    const presentation = UPDATE_PRESENTATION[kind]
    const Icon = kind === "reply" ? ReplyIcon : MilestoneIcon
    return (
        <div
            className="group relative flex max-h-[60vh] min-h-0 flex-col overflow-hidden rounded-sm border border-editor-widget-border/70 bg-toolbar-hover/30 px-2.5 py-2"
            data-testid={presentation.testId}>
            <div className="absolute top-1 right-1 z-10 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
                <CopyButton textToCopy={text} />
            </div>
            <div
                className={cn(
                    "flex min-h-6 shrink-0 items-center gap-1.5 text-description",
                    kind === "phase_report" && "border-b border-editor-widget-border/50 pb-2",
                )}>
                <Icon aria-hidden="true" className={toolIcon} />
                <span className="text-base font-medium leading-5">{t(presentation.labelKey)}</span>
            </div>
            <div className={cn(BODY_CLASSNAMES, kind === "phase_report" ? "mt-2" : "mt-1.5")}>
                <div className="wrap-anywhere [&_hr]:opacity-20 [&_p:last-child]:mb-0">
                    <MarkdownBlock markdown={text} />
                </div>
            </div>
        </div>
    )
})

AgentUpdateRow.displayName = "AgentUpdateRow"

export default AgentUpdateRow
