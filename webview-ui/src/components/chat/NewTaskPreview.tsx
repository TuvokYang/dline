import type { Mode } from "@shared/storage/types"
import { InfoIcon } from "lucide-react"
import React from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import MarkdownBlock from "../common/MarkdownBlock"
import { Popover, PopoverContent, PopoverTrigger } from "../ui/popover"

interface NewTaskPreviewProps {
    task: string
    context?: string[]
    mode?: Mode
    configuration?: React.ReactNode
}

/**
 * NewTaskPreview — renders a task description with optional startup mode and context blocks.
 *
 * The task is displayed inline as Markdown. When context entries exist,
 * a compact bottom bar shows a truncated preview with an info icon;
 * hovering or clicking the icon opens a Popover with full context rendered as Markdown.
 *
 * Each context entry is rendered in its own MarkdownBlock for independent readability.
 */
const NewTaskPreview: React.FC<NewTaskPreviewProps> = ({ task, context, mode, configuration }) => {
    const { t } = useUiTranslation()
    const hasContext = context && context.length > 0
    // Build a single-line preview from the first context entry
    const preview = hasContext ? context[0].replace(/\n/g, " ").substring(0, 80) + (context[0].length > 80 ? "…" : "") : ""

    return (
        <div className="min-w-0 p-2 text-foreground wrap-anywhere">
            {mode && (
                <div className="mb-2 flex min-w-0 flex-col gap-1 text-xs">
                    <div className="flex items-center gap-1.5" data-testid="new-task-mode">
                        <span className="font-bold">{t("chatRows.newTask.mode")}</span>
                        <span>{mode.toUpperCase()}</span>
                    </div>
                    {configuration}
                </div>
            )}
            <span style={{ fontWeight: "bold" }}>{t("chatRows.newTask.task")}</span>
            <MarkdownBlock markdown={task} />
            {hasContext && (
                <Popover>
                    <PopoverTrigger asChild>
                        <button
                            className="mt-2 flex w-full cursor-pointer items-center gap-1.5 rounded-sm border-0 bg-foreground/5 px-2 py-1 text-xs text-description transition-colors hover:bg-toolbar-hover"
                            style={{ fontFamily: "inherit" }}
                            type="button">
                            <InfoIcon className="size-3 shrink-0" />
                            <span className="truncate">
                                {context.length > 1
                                    ? t("chatRows.newTask.contexts", { count: context.length })
                                    : preview || t("chatRows.newTask.context")}
                            </span>
                        </button>
                    </PopoverTrigger>
                    <PopoverContent align="start" className="max-h-[60vh] w-[min(80vw,500px)] overflow-y-auto p-3" sideOffset={6}>
                        <div className="space-y-3">
                            {context.map((ctx, idx) => (
                                <div key={`ctx-${idx}`}>
                                    {context.length > 1 && (
                                        <div className="mb-1 text-xs font-semibold text-(--vscode-descriptionForeground)">
                                            {t("chatRows.newTask.contextIndex", { index: idx + 1 })}
                                        </div>
                                    )}
                                    <MarkdownBlock markdown={ctx} />
                                </div>
                            ))}
                        </div>
                    </PopoverContent>
                </Popover>
            )}
        </div>
    )
}

export default NewTaskPreview
