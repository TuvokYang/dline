import { createContext, type ReactElement, type SyntheticEvent, useContext, useState } from "react"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

/** An enclosing hover surface yields to an image until the pointer leaves its chip. */
export const ImageHoverContext = createContext<((active: boolean) => void) | undefined>(undefined)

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
    const [column, setColumn] = useState<Element>()
    const notifyParent = useContext(ImageHoverContext)
    const enter = (event: SyntheticEvent) => {
        setColumn(event.currentTarget.closest(".view-column") ?? undefined)
        notifyParent?.(true)
    }
    const leave = () => notifyParent?.(false)
    return (
        <Tooltip delayDuration={250} disableHoverableContent={Boolean(notifyParent)}>
            <TooltipTrigger asChild onBlur={leave} onFocus={enter} onPointerEnter={enter} onPointerLeave={leave}>
                {children}
            </TooltipTrigger>
            <TooltipContent
                aria-label={caption}
                className="z-[100] mx-0"
                collisionBoundary={column}
                collisionPadding={{ left: 12, right: 12, top: 8, bottom: 8 }}
                contentClassName="block min-w-0 max-w-full"
                sideOffset={5}
                sticky="always"
                style={{ maxWidth: "min(26rem, var(--radix-tooltip-content-available-width))" }}>
                <img alt="" className="block max-h-[35vh] max-w-[min(100%,75vw,24rem)] object-contain" src={src} />
                <span className="mt-1 block wrap-anywhere">{caption}</span>
            </TooltipContent>
        </Tooltip>
    )
}
