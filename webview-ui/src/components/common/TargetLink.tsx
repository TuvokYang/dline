import type { ComponentProps, ReactElement } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

interface TargetTooltipProps {
    children: ReactElement
    target: string
    title?: string
    error?: string
}

/** Keep the destination readable even when a card truncates its label. */
export function TargetTooltip({ children, target, title, error }: TargetTooltipProps) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent className="z-[2100]" contentClassName="min-w-0 [overflow-wrap:anywhere]" sideOffset={5}>
                {title && title !== target && <span className="block text-description">{title}</span>}
                {error ? <span className="text-error">{error}</span> : target}
            </TooltipContent>
        </Tooltip>
    )
}

export function TargetLink({ href, title, error, ...props }: ComponentProps<"a"> & { error?: string }) {
    if (!href) return <a {...props} href={href} title={title} />
    return (
        <>
            <TargetTooltip error={error} target={href} title={title}>
                <a {...props} href={href} />
            </TargetTooltip>
            {error && (
                <span className="sr-only" role="alert">
                    {error}
                </span>
            )}
        </>
    )
}
