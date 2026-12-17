export interface UiPreviewCard {
    readonly previewId: string
    readonly versionId: string
    readonly title: string
    readonly framework: "html" | "react" | "vue" | "angular"
    readonly mediaFormat?: MediaFormat
}

const mediaTypes = {
    png: "image/png",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
} as const

export type MediaFormat = keyof typeof mediaTypes

/** A standalone media file is a browser document, not a new storage framework. */
export function standaloneFormat(revision: Pick<UiPreviewCard, "framework"> & { files: readonly { path: string }[] }) {
    if (revision.framework !== "html" || revision.files.length !== 1) return undefined
    const extension = /\.([a-z0-9]+)$/i.exec(revision.files[0].path)?.[1].toLowerCase()
    return extension && Object.hasOwn(mediaTypes, extension) ? (extension as MediaFormat) : undefined
}

/** Only media sinks may opt into these data URLs. Never use them as links or frame sources. */
export function inlineMedia(source: string): MediaFormat | undefined {
    const comma = source.indexOf(",")
    if (comma < 0 || comma === source.length - 1) return undefined
    const header = source.slice(0, comma).toLowerCase()
    if (header === "data:image/svg+xml" || header === "data:image/svg+xml;charset=utf-8") return "svg"
    const format = (Object.keys(mediaTypes) as MediaFormat[]).find((key) => header === `data:${mediaTypes[key]};base64`)
    if (!format) return undefined
    const payload = source.slice(comma + 1)
    return payload.length % 4 === 0 && /^[a-z0-9+/]+={0,2}$/i.test(payload) ? format : undefined
}

export function mediaSource(format: MediaFormat, content: string): string | undefined {
    const source = content.trim()
    if (format === "svg" && /^(?:<\?xml[^>]*>\s*)?<svg[\s/>]/i.test(source)) {
        // With Unicode matching, this rejects only unpaired UTF-16 surrogates.
        if (/[\uD800-\uDFFF]/u.test(source)) return undefined
        // Unlike inline HTML, an SVG image document needs its own namespace.
        const svg = source.replace(/<svg(?=[\s/>])(?![^>]*\sxmlns\s*=)/, '<svg xmlns="http://www.w3.org/2000/svg"')
        return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    }
    return inlineMedia(source) === format ? source : undefined
}
