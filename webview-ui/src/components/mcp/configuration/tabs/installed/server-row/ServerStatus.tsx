import type { McpServer } from "@shared/mcp"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"

const states = {
    disabled: ["capabilities.mcp.connectionDisabled", "text-description"],
    idle: ["capabilities.mcp.idle", "text-description"],
    connecting: ["capabilities.mcp.connecting", "text-warning"],
    authorization: ["capabilities.mcp.needsAuth", "text-warning"],
    connected: ["capabilities.mcp.connected", "text-success"],
    disconnected: ["capabilities.mcp.disconnected", "text-error"],
} as const

interface Props {
    status: McpServer["status"] | "idle"
    disabled: boolean
    needsAuth: boolean
}

export function resolveStatus({ status, disabled, needsAuth }: Props) {
    const state = disabled ? "disabled" : needsAuth && status !== "connecting" ? "authorization" : status
    const [labelKey, color] = states[state]
    return { labelKey, color }
}

export function ServerStatus({ labelKey, color }: ReturnType<typeof resolveStatus>) {
    const { t } = useUiTranslation()
    const label = t(labelKey)
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <span className="inline-flex shrink-0 items-center justify-center p-1">
                    <span aria-label={label} className={cn("h-[6px] w-[6px] rounded-full bg-current", color)} role="img" />
                </span>
            </TooltipTrigger>
            <TooltipContent side="left">{label}</TooltipContent>
        </Tooltip>
    )
}
