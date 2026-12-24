import type { ReactElement } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

interface ImagePreviewTooltipProps {
    /** Image shown enlarged above the caption. */
    readonly src: string
    /** Name, format and action the preview describes. */
    readonly caption: string
    /** Trigger element; it receives the tooltip's pointer and focus handling. */
    readonly children: ReactElement
}

/**
 * Enlarge an image attachment on hover, with the same caption in every surface.
 *
 * The enlarged image is decorative: the caption names the attachment and what
 * opening it does, so a chip's accessible name is never duplicated by the preview.
 */
export function ImagePreviewTooltip({ src, caption, children }: ImagePreviewTooltipProps): JSX.Element {
    return (
        <Tooltip delayDuration={250}>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent aria-label={caption} className="z-[100]" sideOffset={5}>
                <img alt="" className="block max-h-[35vh] max-w-[min(75vw,24rem)] object-contain" src={src} />
                <span className="mt-1 block wrap-anywhere">{caption}</span>
            </TooltipContent>
        </Tooltip>
    )
}
