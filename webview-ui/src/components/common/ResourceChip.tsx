import type { ResourceInputNode, SemanticResourceRef } from "@shared/input-semantics/document"
import { createContext, useContext, useState } from "react"
import { chipLabelClass, describeResourceChip } from "@/components/chat/input/semantic-composer/chip-presentation"
import { useResourceThumbnail } from "@/components/chat/input/semantic-composer/resource-thumbnails"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import "@/components/chat/input/semantic-composer/composer-chip.css"

export interface ResourceChipProps {
    readonly node: ResourceInputNode
    readonly resource?: SemanticResourceRef
    readonly thumbnailUrl?: string
    readonly imagePreview?: boolean
    /** Opens the resource; without it the chip only names the resource. */
    readonly onOpen?: () => void
}

/** Image formats a sent row's display name can safely be read as. */
const IMAGE_EXTENSIONS: ReadonlySet<string> = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"])

/**
 * A resource an input names, drawn as the chip the composer showed for it.
 *
 * Outside the composer a chip has nothing to remove or retry, so it carries
 * only the visual, the name and the format badge. A chip that can open its
 * resource is a button, so the action is reachable from the keyboard.
 */
export function ResourceChip({ node, resource, thumbnailUrl, imagePreview, onOpen }: ResourceChipProps): JSX.Element {
    const { t } = useUiTranslation()
    const [failedUrl, setFailedUrl] = useState<string>()
    // A queued or sent image has no preview of its own; its verified bytes provide one.
    const loadedThumbnail = useResourceThumbnail(thumbnailUrl === undefined && node.kind === "image" ? resource : undefined)
    const thumbnail = thumbnailUrl ?? loadedThumbnail
    // The hint names what this surface lets the user do, so it is translated here
    // rather than frozen into the chip description module.
    const chip = describeResourceChip(node, resource, onOpen ? t("shell.resourceChip.openHint") : undefined, t)
    if (imagePreview && thumbnail && thumbnail !== failedUrl) {
        const Tag = onOpen ? "button" : "span"
        return (
            <Tooltip delayDuration={250}>
                <TooltipTrigger asChild>
                    <Tag
                        aria-label={chip.ariaLabel}
                        className="mx-0.5 my-1 inline-flex max-w-full overflow-hidden rounded-sm border-0 bg-transparent p-0 align-middle enabled:cursor-zoom-in focus-visible:outline-1 focus-visible:outline-focus"
                        data-resource-chip=""
                        onClick={onOpen}
                        type={onOpen ? "button" : undefined}>
                        <img
                            alt={chip.label}
                            className="block h-16 max-w-full object-contain"
                            draggable={false}
                            onError={() => setFailedUrl(thumbnail)}
                            src={thumbnail}
                        />
                    </Tag>
                </TooltipTrigger>
                <TooltipContent aria-label={chip.tooltip} className="z-[100]" sideOffset={5}>
                    <img alt="" className="block max-h-[35vh] max-w-[min(75vw,24rem)] object-contain" src={thumbnail} />
                    <span className="mt-1 block wrap-anywhere">{chip.tooltip}</span>
                </TooltipContent>
            </Tooltip>
        )
    }
    const className = `composer-chip composer-chip--${chip.tone}`
    const content = (
        <>
            {thumbnail && thumbnail !== failedUrl ? (
                // The label still names the image for assistive tech, so the thumbnail
                // is decorative; one that cannot load gives way to the icon rather than
                // a broken glyph.
                <img alt="" className="composer-chip__thumbnail" onError={() => setFailedUrl(thumbnail)} src={thumbnail} />
            ) : (
                <span aria-hidden="true" className={`codicon codicon-${chip.icon} composer-chip__icon`} />
            )}
            <span className={chipLabelClass(chip)}>{chip.label}</span>
            {chip.badge ? (
                <span aria-hidden="true" className="composer-chip__badge">
                    {chip.badge}
                </span>
            ) : null}
        </>
    )
    if (onOpen) {
        return (
            <button
                aria-label={chip.ariaLabel}
                className={className}
                data-resource-chip=""
                onClick={(event) => {
                    // The chip sits inside rows that react to clicks, such as a
                    // sent message that enters editing.
                    event.stopPropagation()
                    onOpen()
                }}
                title={chip.tooltip}
                type="button">
                {content}
            </button>
        )
    }
    return (
        <span className={`${className} composer-chip--static`} data-resource-chip="" title={chip.tooltip}>
            {content}
        </span>
    )
}

/** What a surface knows about the resource a chip link names, by the link's key. */
export type ResourceChipResolver = (key: string) => ResourceChipProps | undefined

/** Lets the surface around rendered Markdown resolve its resource links to full resources. */
export const ResourceChipResolverContext = createContext<ResourceChipResolver | undefined>(undefined)

function isImageName(displayName: string): boolean {
    const dot = displayName.lastIndexOf(".")
    return IMAGE_EXTENSIONS.has(dot > 0 ? displayName.slice(dot + 1).toLowerCase() : "")
}

/**
 * A resource node rebuilt for a sent row, which records no node.
 *
 * A row that recorded its stored resource knows the media type; an older row
 * knows only the display name, so a name an image format ends in is read as
 * an image and everything else as a file, and the chip then shows what the
 * name says rather than what the bytes were.
 */
export function sentResourceNode(key: string, displayName: string, resource?: SemanticResourceRef): ResourceInputNode {
    const image = resource ? resource.mediaType.startsWith("image/") : isImageName(displayName)
    const resourceId = resource?.resourceId ?? key
    return image
        ? { kind: "image", entityId: key, resourceId, displayName }
        : { kind: "file", entityId: key, resourceId, fileOrigin: "uploaded_file", displayName }
}

/** The chip a resource link in a row's Markdown names, resolved by the surrounding surface when it can. */
export function LinkedResourceChip({ entityKey, displayName }: { entityKey: string; displayName: string }): JSX.Element {
    const resolve = useContext(ResourceChipResolverContext)
    const resolved = resolve?.(entityKey)
    return resolved ? <ResourceChip {...resolved} /> : <ResourceChip node={sentResourceNode(entityKey, displayName)} />
}
