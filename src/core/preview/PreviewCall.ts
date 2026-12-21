import type { ToolUse } from "@core/assistant-message"
import { inlineMedia, mediaSource } from "@shared/preview"
import { FILE_BYTES, isPreviewPath, type PreviewChange, previewChange, revisionId, virtualPath } from "./PreviewData"

const MAX_EDIT_JSON = 3 * 1024 * 1024
export const PREVIEW_LINE_LIMIT = 200
const MAX_SOURCE_OUTPUT = 24 * 1024

/** Pure admission: these values never name a path on the host. */
export function parsePreviewChange(value: unknown) {
    if (typeof value !== "string" || Buffer.byteLength(value, "utf8") > MAX_EDIT_JSON) return undefined
    try {
        const parsed = previewChange.safeParse(JSON.parse(value))
        return parsed.success ? parsed.data : undefined
    } catch {
        return undefined
    }
}

export function parsePreviewRun(value: unknown): boolean | undefined {
    if (value === undefined || value === false || value === "false") return false
    if (value === true || value === "true") return true
    return undefined
}

export function previewDocument(content: string, title?: string): PreviewChange | undefined {
    if (!content.trim() || Buffer.byteLength(content) > FILE_BYTES) return undefined
    const source = content.trim()
    const format = inlineMedia(source) ?? (mediaSource("svg", source) ? "svg" : undefined)
    if (!format && !source.startsWith("<")) return undefined
    const path = format ? `preview.${format}` : "index.html"
    return { kind: "create", title: title?.trim() || path, framework: "html", files: [{ path, content }] }
}

/** Admission is lexical only. A file is resolved and opened only by an approved execution. */
export function parsePreviewRender(params: ToolUse["params"]) {
    const run = parsePreviewRun(params.run)
    if (run === undefined || [params.change, params.content, params.path].filter((v) => v !== undefined).length !== 1) {
        return undefined
    }
    if (params.path !== undefined) {
        const file = params.path
        if (run || typeof file !== "string" || !isPreviewPath(file)) return undefined
        return { file, run: false } as const
    }
    const change = typeof params.content === "string" ? previewDocument(params.content) : parsePreviewChange(params.change)
    return change ? { change, run } : undefined
}

function lineOf(value: unknown): number | undefined {
    const text = String(value)
    const line = /^[1-9]\d*$/.test(text) ? Number(text) : Number.NaN
    return Number.isSafeInteger(line) ? line : undefined
}

/** A version path is virtual. Never fall back to a host read on a partial reference. */
export function isPreviewRead(params: ToolUse["params"]): boolean {
    return [params.preview_id, params.version_id, params.start_line, params.end_line].some((value) => value !== undefined)
}

export function parsePreviewRead(params: ToolUse["params"]) {
    if (params.content !== undefined || params.change !== undefined || params.run !== undefined) return undefined
    const previewId = revisionId.safeParse(params.preview_id)
    const versionId = revisionId.safeParse(params.version_id)
    if (!previewId.success || !versionId.success) return undefined
    const ref = { previewId: previewId.data, versionId: versionId.data }
    if (params.path === undefined) {
        return params.start_line === undefined && params.end_line === undefined ? { ref, file: undefined } : undefined
    }
    const file = virtualPath.safeParse(params.path)
    if (!file.success) return undefined
    const start = params.start_line === undefined ? 1 : lineOf(params.start_line)
    if (start === undefined) return undefined
    const end = params.end_line === undefined ? start + PREVIEW_LINE_LIMIT - 1 : lineOf(params.end_line)
    if (end === undefined || end < start || end - start >= PREVIEW_LINE_LIMIT) return undefined
    return { ref, file: { path: file.data, start, end } }
}

export function previewLines(source: string, start: number, end: number) {
    const lines = source.split(/\r?\n/)
    const selected = lines.slice(start - 1, end)
    const text = selected.join("\n")
    const bytes = Buffer.from(text, "utf8")
    const truncated = bytes.length > MAX_SOURCE_OUTPUT
    // Decode a whole UTF-8 prefix, never split a code point at the output limit.
    let limit = Math.min(bytes.length, MAX_SOURCE_OUTPUT)
    while (limit < bytes.length && (bytes[limit] & 0xc0) === 0x80) limit--
    return {
        start,
        end: Math.min(end, lines.length),
        totalLines: lines.length,
        text: bytes.subarray(0, limit).toString("utf8"),
        truncated,
    }
}
