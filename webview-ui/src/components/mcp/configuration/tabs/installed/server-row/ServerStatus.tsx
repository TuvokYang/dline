import type { McpServer } from "@shared/mcp"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

const states = {
    disabled: ["capabilities.mcp.connectionDisabled", "bg-description"],
    connecting: ["capabilities.mcp.connecting", "bg-warning"],
    authorization: ["capabilities.mcp.needsAuth", "bg-warning"],
    connected: ["capabilities.mcp.connected", "bg-success"],
    disconnected: ["capabilities.mcp.disconnected", "bg-error"],
} as const

interface Props {
    status: McpServer["status"]
    disabled: boolean
    needsAuth: boolean
}

export function ServerStatus({ status, disabled, needsAuth }: Props) {
    const { t } = useUiTranslation()
    const state = disabled ? "disabled" : needsAuth && status !== "connecting" ? "authorization" : status
    const [key, color] = states[state]
    const label = t(key)
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="inline-flex shrink-0 items-center justify-center p-1">
                    <span aria-label={label} className={cn("h-[6px] w-[6px] rounded-full", color)} role="img" />
                </span>
            </TooltipTrigger>
            <TooltipContent side="left">{label}</TooltipContent>
        </Tooltip>
    )
}
