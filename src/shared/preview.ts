/** A failed lookup has no published revision or editor action. */
export interface VideoIssue {
    readonly videoError: "path_missing" | "path_denied" | "file_too_large"
    readonly path: string
}

export type PreviewMessage = PreviewCard | VideoIssue

/** Ephemeral desktop transport. Never serialize a reply into chat, task or panel state. */
export interface VideoRequest {
    type: "dlineOpenVideo"
    requestId: string
    taskId: string
    taskInstanceId: string
    previewId: string
    versionId: string
}

export type VideoCommand = VideoRequest | { type: "dlineReleaseVideo"; requestId: string }
export type VideoResult = { url: string; format: "mp4" | "webm" } | { error: VideoIssue["videoError"] | "failed" | "unsupported" }
export type VideoReply = { type: "dlineVideo"; requestId: string; result: VideoResult }
export const VIDEO_ROUTE = "/dline-video/"

export interface PreviewCard {
    readonly previewId: string
    readonly versionId: string
    readonly title: string
    readonly framework: "html" | "react" | "vue" | "angular"
    readonly mediaFormat?: MediaFormat
    /** Display only. A path in chat is never authority to open a file. */
    readonly sourcePath?: string
    /** Published display data only. Older rows still open the exact revision in the editor. */
    readonly inline?: InlinePreview
}

/** Optional keyframes for silent clips with a known constant frame interval. */
export interface PreviewFrames {
    interval: number
    images: string[]
}

export type InlinePreview =
    | { kind: "linked_video"; path: string }
    | { kind: "media"; src: string; poster?: string; frames?: PreviewFrames }
    | { kind: "html"; html: string; styles: PreviewAsset[]; scripts?: PreviewAsset[] }

interface PreviewAsset {
    path: string
    content: string
}

/** An absent script list identifies a historical, passive HTML snapshot. */
export function inlinePreview(
    preview: Pick<PreviewCard, "framework" | "mediaFormat">,
    files: readonly { path: string; content: string }[],
): InlinePreview | undefined {
    if (preview.framework !== "html") return undefined
    if (preview.mediaFormat) {
        const src = mediaSource(preview.mediaFormat, files[0].content)
        return src ? { kind: "media", src } : undefined
    }
    const entry = files.find((file) => file.path === "index.html")
    if (!entry) return undefined
    return {
        kind: "html",
        html: entry.content,
        styles: files.filter((file) => /\.css$/i.test(file.path)),
        scripts: files.filter((file) => /\.js$/i.test(file.path)),
    }
}

const mediaTypes = {
    png: "image/png",
    svg: "image/svg+xml",
    mp4: "video/mp4",
    webm: "video/webm",
} as const

export type MediaFormat = keyof typeof mediaTypes

/** A standalone media file is a browser document, not a new storage framework. */
export function standaloneFormat(revision: Pick<PreviewCard, "framework"> & { files: readonly { path: string }[] }) {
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

/** Export the selected source, decoding media transport URLs only for matching media files. */
export function previewBytes(file: PreviewAsset): Uint8Array<ArrayBuffer> {
    const format = standaloneFormat({ framework: "html", files: [file] })
    const content = file.content.trim()
    if (!format || (format === "svg" && !content.startsWith("data:"))) return new TextEncoder().encode(file.content)
    if (inlineMedia(content) !== format) throw new Error("Invalid preview media for the selected file.")
    const comma = content.indexOf(",")
    const payload = content.slice(comma + 1)
    if (content.slice(0, comma).toLowerCase().endsWith(";base64")) {
        return Uint8Array.from(atob(payload), (character) => character.charCodeAt(0))
    }
    return new TextEncoder().encode(decodeURIComponent(payload))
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
