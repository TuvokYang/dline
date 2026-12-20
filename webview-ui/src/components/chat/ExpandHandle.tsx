import { ChevronDownIcon } from "lucide-react"
import { memo } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

interface ExpandHandleProps {
    isExpanded: boolean
    onToggle: () => void
    className?: string
}

/**
 * Reusable expand/collapse handle component
 * Used by CompletionOutput, PlanCompletionOutput, CommandOutput, etc.
 */
const ExpandHandle = memo(({ isExpanded, onToggle, className }: ExpandHandleProps) => {
    const { t } = useUiTranslation()
    return (
        <button
            aria-expanded={isExpanded}
            aria-label={t(isExpanded ? "chatRows.common.collapse" : "chatRows.common.expand")}
            className={cn(
                "flex h-5 w-full cursor-pointer items-center justify-center border-0 bg-transparent p-0 text-foreground hover:bg-toolbar-hover focus-visible:-outline-offset-1",
                className,
            )}
            data-testid="expand-handle"
            onClick={onToggle}
            type="button">
            <ChevronDownIcon aria-hidden="true" className={cn("size-4 max-h-full", isExpanded && "rotate-180")} />
        </button>
    )
})

export default ExpandHandle
