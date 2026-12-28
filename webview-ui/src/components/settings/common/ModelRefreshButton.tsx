import { RefreshCwIcon } from "lucide-react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

export interface ModelRefresh {
    onRefresh: () => void
    refreshing: boolean
    result?: { status: "failed" }
}

export function ModelRefreshButton({
    onRefresh,
    refreshing,
    label,
}: Pick<ModelRefresh, "onRefresh" | "refreshing"> & { label?: string }) {
    const { t } = useUiTranslation()
    const title = label ?? t("settings.ui.refreshModels")
    return (
        <button
            aria-busy={refreshing}
            aria-label={title}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-xs border border-editor-widget-border bg-toolbar-hover/30 text-foreground hover:bg-toolbar-hover disabled:cursor-default"
            disabled={refreshing}
            onClick={onRefresh}
            onMouseDown={(event) => event.preventDefault()}
            title={title}
            type="button">
            <RefreshCwIcon
                aria-hidden="true"
                className={cn("size-3.5", refreshing && "animate-spin motion-reduce:animate-none")}
            />
        </button>
    )
}
