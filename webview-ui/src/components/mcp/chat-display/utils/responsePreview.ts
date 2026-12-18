import type { McpDisplayMode } from "@shared/McpDisplayMode"
import { marked } from "marked"

interface Part {
    kind: "image" | "markdown" | "text"
    offset: number
    content: string
}

interface Preview {
    mode: McpDisplayMode
    parts?: Part[]
}

const BLOCKS = new Set(["heading", "blockquote", "list", "table", "code", "hr"])
const INLINE = new Set(["strong", "em", "del", "codespan", "image", "link"])

// Bound detection work on long logs, never the text rendered or copied.
const SAMPLE_LENGTH = 16_384

function hasMarkdown(text: string): boolean {
    const sample = text.slice(0, SAMPLE_LENGTH).trimStart()
    if (!sample || sample.startsWith("{") || /^\[\s*(?:\{|"|\[)/.test(sample)) return false
    try {
        return marked.lexer(sample).some((token) => {
            if (BLOCKS.has(token.type)) return true
            return token.type === "paragraph" && token.tokens?.some((child) => INLINE.has(child.type))
        })
    } catch {
        return false
    }
}

/** Automatic rich rendering is local: detecting one embedded image never authorizes a URL probe. */
export function responsePreview(text: string, fallback: McpDisplayMode, maxImages: number): Preview {
    const images =
        /(!\[[^[\]\r\n]*\]\([ \t]*)?(data:image\/(?:png|jpe?g|gif|webp|bmp|avif|svg\+xml);base64,([a-z0-9+/]+={0,2}))/gi
    const parts: Part[] = []
    let offset = 0
    let count = 0
    const appendText = (end: number) => {
        const content = text.slice(offset, end)
        if (content.trim()) parts.push({ kind: hasMarkdown(content) ? "markdown" : "text", offset, content })
    }
    for (const match of text.matchAll(images)) {
        if (match[3].length % 4 !== 0) continue
        const end = match.index + match[0].length
        const wrapped = match[1] && text[end] === ")"
        const start = wrapped ? match.index : end - match[2].length
        appendText(start)
        const url = match[2].replace(/^data:image\//i, "data:image/")
        parts.push({ kind: "image", offset: start, content: url })
        offset = wrapped ? end + 1 : end
        if (++count >= maxImages) break
    }
    if (!count) return { mode: hasMarkdown(text) ? "markdown" : fallback }
    appendText(text.length)
    return { mode: "rich", parts }
}
