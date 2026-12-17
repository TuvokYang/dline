import { ActivityIcon, MessagesSquareIcon } from "lucide-react"
import { useMemo } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { conversationTools } from "./ConversationTools"

export type TaskContentTab = "chat" | "activity"

export function TaskActivityTabs({
    value,
    onChange,
    activeCount,
}: {
    value: TaskContentTab
    onChange: (value: TaskContentTab) => void
    activeCount: number
}) {
    const { t } = useUiTranslation()
    const { clineMessages } = useExtensionState()
    const liveTools = useMemo(() => conversationTools(clineMessages, "active").length, [clineMessages])
    const count = activeCount + liveTools
    return (
        <div className="mx-3.5 flex items-center gap-1 border-b border-editor-group-border" role="tablist">
            {(
                [
                    ["chat", "chatRows.activity.tabs.work", MessagesSquareIcon],
                    ["activity", "chatRows.activity.tabs.activities", ActivityIcon],
                ] as const
            ).map(([id, labelKey, Icon]) => (
                <button
                    aria-selected={value === id}
                    className={cn(
                        "flex items-center gap-1.5 border-0 border-b-2 bg-transparent px-3 py-2 text-xs cursor-pointer",
                        value === id
                            ? "border-link text-foreground"
                            : "border-transparent text-description hover:text-foreground",
                    )}
                    key={id}
                    onClick={() => onChange(id)}
                    role="tab"
                    type="button">
                    <Icon className="size-3.5" />
                    {t(labelKey)}
                    {id === "activity" && count > 0 && (
                        <span className="min-w-4 rounded-full bg-badge-background px-1 text-[10px] text-badge-foreground">
                            {count}
                        </span>
                    )}
                </button>
            ))}
        </div>
    )
}
