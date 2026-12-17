import { toolParamNames } from "@core/assistant-message"
import { AssistantMarkup } from "@core/assistant-message/parse-assistant-message"
import type { ProfileToolParam } from "@core/prompts/tools/profile-tool-set"
import { STANDARD_TOOL_SPECS } from "@core/prompts/tools/tool-specs"

const MARKER = /<\/?[｜|]DSML[｜|]/gi
const OPEN = "<｜DSML｜ calls>"
const CLOSE = "</｜DSML｜ calls>"
const END_PARAMETER = "</｜DSML｜ parameter>"
const END_INVOKE = "</｜DSML｜ invoke>"
const XML_PARAMS: ReadonlySet<string> = new Set(toolParamNames)

/** Gate by the actual model ID, including namespaced and gateway-prefixed aliases. */
export function isDeepSeekModel(modelId: string): boolean {
    return modelId.toLowerCase().includes("deepseek-")
}

/** One append-only reply. Keep only a possible marker prefix across chunks. */
export class DeepSeekStream {
    private pending = ""
    private found = false
    private confirmed = 0

    /** The subagent activity only accepts deltas and cannot retract a quoted argument. */
    append(delta: string): string {
        if (this.found) return ""
        const input = this.pending + delta
        const marker = input.search(MARKER)
        this.found = marker !== -1
        this.pending = this.found ? "" : (input.match(/<\/?(?:[｜|](?:D|DS|DSM|DSML)?)?$/i)?.[0] ?? "")
        const visible = input.slice(0, this.found ? marker : input.length - this.pending.length)
        this.confirmed += visible.length
        return visible
    }

    /** The main preview can replace a complete envelope with provisional tool cards. */
    preview(text: string, nativeTools: boolean): string {
        if (!this.found) this.append(text.slice(this.confirmed + this.pending.length))
        if (this.confirmed === text.length) return text
        const prefix = text.slice(0, this.confirmed)
        if (!nativeTools && this.found && text.trimEnd().endsWith(CLOSE)) return deepSeekMarkup(text) ?? prefix
        return prefix
    }
}

/** A normal XML call can quote a DSML example in its parameters, e.g. when writing a fixture. */
function quotedInXml(text: string, count: number): boolean {
    let quoted = 0
    let hasProse = false
    const parser = new AssistantMarkup(text)
    parser.append(text, {
        text: (value) => {
            if (value.trim()) hasProse = true
        },
        tool: ({ params }) => {
            for (const value of Object.values(params)) quoted += value?.match(MARKER)?.length ?? 0
        },
    })
    return !hasProse && quoted === count && !parser.partial()
}

function acceptsValue(param: ProfileToolParam, value: string, isString: boolean): boolean {
    // Never let an argument introduce a nested tag or close the emitted parameter early.
    if (/<\/?(?:[a-zA-Z_][^<>]*>|[｜|])/.test(value)) return false
    if (isString !== ((param.type ?? "string") === "string")) return false
    if (param.enumValues && !param.enumValues.includes(value)) return false
    switch (param.type) {
        case "boolean":
            return value === "true" || value === "false"
        case "integer":
            return /^-?(?:0|[1-9]\d*)$/.test(value) && Number.isSafeInteger(Number(value))
        case "array":
        case "object": {
            try {
                const parsed: unknown = JSON.parse(value)
                return parsed !== null && typeof parsed === "object" && Array.isArray(parsed) === (param.type === "array")
            } catch {
                return false
            }
        }
        default:
            return true
    }
}

/**
 * Convert only a whole DSML envelope. `undefined` means opaque prose: the caller must not scan it
 * again for Dline tags, since a quoted example inside a rejected argument is not an invocation.
 */
export function deepSeekMarkup(text: string, nativeTools = false): string | undefined {
    const markers = text.match(MARKER)
    if (!markers) return text
    const input = text.trim()
    if (!input.startsWith(OPEN)) return quotedInXml(text, markers.length) ? text : undefined
    // Native replies also pass through the XML fallback. Keep their DSML opaque, even if it quotes a tool.
    if (nativeTools || !input.endsWith(CLOSE)) return undefined
    const end = input.length - CLOSE.length
    const invoke = /<｜DSML｜ invoke\s+name="([a-z0-9_]+)"\s*>/y
    const parameter = /<｜DSML｜ parameter\s+name="([a-zA-Z0-9_]+)"\s+string="(true|false)"\s*>/y
    const calls: string[] = []
    let offset = OPEN.length
    const skipSpace = () => {
        while (offset < end && /\s/.test(input[offset])) offset++
    }
    skipSpace()
    while (offset < end) {
        invoke.lastIndex = offset
        const name = invoke.exec(input)?.[1]
        const tool = STANDARD_TOOL_SPECS.find((spec) => spec.name === name && spec.transport !== "native")
        if (!tool) return undefined
        offset = invoke.lastIndex
        skipSpace()
        const seen = new Set<string>()
        const args: string[] = []
        while (offset < end && !input.startsWith(END_INVOKE, offset)) {
            parameter.lastIndex = offset
            const match = parameter.exec(input)
            if (!match) return undefined
            const key = match[1]
            const param = tool.parameters?.find((candidate) => candidate.name === key)
            if (!param || !XML_PARAMS.has(key) || seen.has(key)) return undefined
            const close = input.indexOf(END_PARAMETER, parameter.lastIndex)
            if (close === -1 || close >= end) return undefined
            const value = input.slice(parameter.lastIndex, close).trim()
            if (!acceptsValue(param, value, match[2] === "true")) return undefined
            seen.add(key)
            args.push(`<${key}>${value}</${key}>`)
            offset = close + END_PARAMETER.length
            skipSpace()
        }
        if (!input.startsWith(END_INVOKE, offset)) return undefined
        if (tool.parameters?.some((param) => param.required && !seen.has(param.name))) return undefined
        calls.push(`<${name}>${args.join("")}</${name}>`)
        offset += END_INVOKE.length
        skipSpace()
    }
    return calls.length && offset === end ? calls.join("") : undefined
}
