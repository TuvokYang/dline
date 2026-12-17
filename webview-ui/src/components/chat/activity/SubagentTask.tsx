import type { ReactNode } from "react"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { SubagentWorkSection } from "./SubagentWorkSection"
import { normalizeSubagentDisplayText } from "./subagent-activity-model"

interface SubagentTaskProps {
    task?: string
    context?: string
    expanded: boolean
    onToggle: () => void
    children?: ReactNode
}

export function SubagentTask({ task, context, expanded, onToggle, children }: SubagentTaskProps) {
    const { t } = useUiTranslation()
    return (
        <SubagentWorkSection
            ariaLabel={expanded ? t("chatRows.subagent.collapseTask") : t("chatRows.subagent.expandTask")}
            expanded={expanded}
            onToggle={onToggle}
            scrollTestId="subagent-task-scroll"
            title={t("chatRows.subagent.section.task")}>
            <div className="min-w-0 max-w-full space-y-1.5">
                {task && (
                    <h4 className="m-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-xs font-semibold text-foreground">
                        {normalizeSubagentDisplayText(task)}
                    </h4>
                )}
                {context && <SubagentContext context={context} />}
                {!task && !context && children}
            </div>
        </SubagentWorkSection>
    )
}

function SubagentContext({ context }: { context: string }) {
    const { t } = useUiTranslation()
    const displayContext = normalizeSubagentDisplayText(context)
    return (
        <Popover>
            <PopoverTrigger asChild>
                <button
                    aria-label={t("chatRows.subagent.showFullContext")}
                    className="flex w-full min-w-0 max-w-full cursor-pointer items-center gap-1 overflow-hidden rounded-sm border-0 bg-foreground/5 px-2 py-1 text-left text-xs text-foreground hover:bg-toolbar-hover"
                    data-testid="subagent-context"
                    type="button">
                    <span className="shrink-0 font-semibold">{t("chatRows.common.context")}</span>
                    <span className="min-w-0 flex-1 truncate whitespace-nowrap" data-testid="subagent-context-content">
                        {displayContext}
                    </span>
                </button>
            </PopoverTrigger>
            <PopoverContent
                align="start"
                className="max-h-[60vh] w-(--radix-popover-trigger-width) overflow-y-auto p-3"
                data-testid="subagent-context-popover"
                sideOffset={6}>
                <div
                    className="whitespace-pre-wrap break-words [overflow-wrap:anywhere] text-left text-xs text-foreground"
                    data-testid="subagent-context-popover-content">
                    {displayContext}
                </div>
            </PopoverContent>
        </Popover>
    )
}
