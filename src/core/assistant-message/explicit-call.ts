import { DlineDefaultTool } from "@shared/tools"
import type { ToolParamName, ToolUse } from "."

/** Only these ordered, text-only parameters occur in the explicit operation templates. */
const fields: Partial<Record<DlineDefaultTool, readonly ToolParamName[]>> = {
    [DlineDefaultTool.NEW_TASK]: ["task", "context"],
    [DlineDefaultTool.NEW_RULE]: ["path", "content"],
    [DlineDefaultTool.REPORT_BUG]: ["title", "what_happened", "steps_to_reproduce", "api_request_output", "additional_context"],
    [DlineDefaultTool.GENERATE_EXPLANATION]: ["title", "from_ref", "to_ref"],
    [DlineDefaultTool.SUMMARIZE_TASK]: ["context", "task_progress"],
}

const entities: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", apos: "'", quot: '"' }

function xmlCharacter(code: number): boolean {
    return (
        code === 9 ||
        code === 10 ||
        code === 13 ||
        (code >= 32 && code <= 0xd7ff) ||
        (code >= 0xe000 && code <= 0xfffd) ||
        (code >= 0x10000 && code <= 0x10ffff)
    )
}

/** Decode exactly once. A decoded '<' is data, never another tag to scan. */
function parameterText(value: string): string | undefined {
    if (
        !value ||
        value.includes("<") ||
        value.includes("]]>") ||
        /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-fA-F]+);)/.test(value)
    ) {
        return undefined
    }
    const decoded = value.replace(/&([^;]+);/g, (_, entity: string) => {
        if (!entity.startsWith("#")) return entities[entity]
        const hex = entity.startsWith("#x")
        const code = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10)
        return xmlCharacter(code) ? String.fromCodePoint(code) : "\0"
    })
    for (const character of decoded) if (!xmlCharacter(character.codePointAt(0)!)) return undefined
    return decoded
}

/** Validate the original markup before the general scanner can discard unrecognized syntax. */
export function explicitParameters(name: DlineDefaultTool, source: string): ToolUse["params"] | undefined {
    const names = fields[name]
    const text = source.trim()
    const root = `<${name}>`
    if (!names || !text.startsWith(root)) return undefined
    let offset = root.length
    const params: ToolUse["params"] = {}
    for (const key of names) {
        while (/\s/.test(text.charAt(offset))) offset++
        const opening = `<${key}>`
        if (!text.startsWith(opening, offset)) {
            if (key === "to_ref" || key === "task_progress") continue
            return undefined
        }
        const start = offset + opening.length
        const closing = `</${key}>`
        const end = text.indexOf(closing, start)
        if (end < 0) return undefined
        const value = parameterText(text.slice(start, end).trim())
        if (value === undefined) return undefined
        params[key] = value
        offset = end + closing.length
    }
    return text.slice(offset).trimStart() === `</${name}>` ? params : undefined
}

/** A malformed explicit root must not expose a nested ordinary tool as an independent action. */
export function explicitRoot(text: string): DlineDefaultTool | undefined {
    const name = /^\s*<([\w-]+)(?=[\s/>])/.exec(text)?.[1] as DlineDefaultTool | undefined
    return name && Object.hasOwn(fields, name) ? name : undefined
}
