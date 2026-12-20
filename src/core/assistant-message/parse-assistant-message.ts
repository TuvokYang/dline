import { DlineDefaultTool, getToolUseNames } from "@shared/tools"
import { AssistantMessageContent, ToolParamName, ToolUse, toolParamNames } from "."

/**
 * Options for parse-time block identity assignment.
 */
// Summary text may quote the tool's XML example verbatim. Walk backward from
// the actual response tail so quoted closing payloads cannot become boundaries.
function findTerminalSummarizeContextClose(assistantMessage: string): number | undefined {
    const toolCloseTag = `</${DlineDefaultTool.SUMMARIZE_TASK}>`
    let tailStart = assistantMessage.trimEnd().length - toolCloseTag.length
    if (tailStart < 0 || !assistantMessage.startsWith(toolCloseTag, tailStart)) {
        return undefined
    }

    while (tailStart > 0 && /\s/.test(assistantMessage[tailStart - 1])) {
        tailStart--
    }

    const taskProgressCloseTag = "</task_progress>"
    const taskProgressCloseStart = tailStart - taskProgressCloseTag.length
    if (taskProgressCloseStart >= 0 && assistantMessage.startsWith(taskProgressCloseTag, taskProgressCloseStart)) {
        const taskProgressOpenTag = "<task_progress>"
        const taskProgressOpenStart = assistantMessage.lastIndexOf(taskProgressOpenTag, taskProgressCloseStart)
        if (taskProgressOpenStart < 0) {
            return undefined
        }
        tailStart = taskProgressOpenStart
        while (tailStart > 0 && /\s/.test(assistantMessage[tailStart - 1])) {
            tailStart--
        }
    }

    const contextCloseTag = "</context>"
    const contextCloseStart = tailStart - contextCloseTag.length
    return contextCloseStart >= 0 && assistantMessage.startsWith(contextCloseTag, contextCloseStart)
        ? contextCloseStart
        : undefined
}

export interface ParseTsRegistry {
    /**
     * Given a stable source-offset key, returns the ts for this block.
     * Keys are "text:<startOffset>" or "tool:<openTagStart>".
     * First call for a key creates the ts; subsequent calls return the same ts.
     */
    getOrCreateTsForBlock: (key: string) => number
    /** Allocate stable canonical identities for a non-native tool block. */
    getOrCreateToolIdentityForBlock: (key: string) => Pick<ToolUse, "function_id" | "dline_tid">
}

interface OpenTool {
    readonly name: DlineDefaultTool
    readonly offset: number
    readonly bodyStart: number
    readonly params: ToolUse["params"]
    param?: { name: ToolParamName; start: number }
}

export interface ParsedTool {
    readonly name: DlineDefaultTool
    readonly offset: number
    readonly params: ToolUse["params"]
    readonly partial: boolean
}

interface MarkupSink {
    text(value: string, offset: number, partial: boolean): void
    tool(call: ParsedTool): void
}

/**
 * One append-only reply. Only an unfinished tag crosses the scan boundary. Offsets
 * refer to the original UTF-16 string, including whitespace and suppressed markup.
 * The final pass knows the terminal summary boundary; a preview must never commit
 * a quoted </context> as a real close while more text can still arrive.
 */
export class AssistantMarkup {
    private readonly tools = new Map<string, DlineDefaultTool>(
        getToolUseNames().map((name) => [`<${name}>`, name as DlineDefaultTool]),
    )
    private readonly params = new Map<string, ToolParamName>(toolParamNames.map((name) => [`<${name}>`, name]))
    private readonly terminalContext?: number
    private readonly tagLimit = Math.max(...[...this.tools.keys(), ...this.params.keys()].map((tag) => tag.length)) + 1
    private source = ""
    private pending = ""
    private active?: OpenTool

    constructor(private readonly finalReply?: string) {
        if (finalReply !== undefined) this.terminalContext = findTerminalSummarizeContextClose(finalReply)
    }

    append(delta: string, sink: MarkupSink): void {
        const base = this.source.length - this.pending.length
        const input = this.pending + delta
        this.pending = ""
        this.source += delta
        let cursor = 0
        for (const match of input.matchAll(/<[^<>]*>/g)) {
            const tag = match[0]
            const start = match.index
            const offset = base + start
            if (!this.active) {
                const name = this.tools.get(tag)
                if (!name) continue
                sink.text(input.slice(cursor, start), base + cursor, false)
                this.active = { name, offset, bodyStart: offset + tag.length, params: {} }
            } else if (this.consumeTag(this.active, tag, offset)) {
                sink.tool(this.complete(this.active, offset))
                this.active = undefined
            }
            cursor = start + tag.length
        }

        // Keep only a plausible split tag. Arbitrary '<' in code or prose must
        // neither hold back the rest of the stream nor cause a growing rescan.
        const start = input.lastIndexOf("<")
        if (this.finalReply === undefined && start >= cursor && input.length - start < this.tagLimit) {
            const tail = input.slice(start)
            if (!tail.includes(">") && (this.active || [...this.tools.keys()].some((tag) => tag.startsWith(tail)))) {
                this.pending = tail
            }
        }
        if (!this.active) sink.text(input.slice(cursor, input.length - this.pending.length), base + cursor, true)
    }

    /** Snapshot the unfinished card without mutating an earlier frame. */
    partial(): ParsedTool | undefined {
        const tool = this.active
        if (!tool) return undefined
        const { name, offset, param } = tool
        const params = { ...tool.params }
        if (param && param.name !== "path" && param.name !== "absolutePath") {
            if (this.isSummary(tool, param.name) && this.finalReply === undefined) {
                const close = findTerminalSummarizeContextClose(this.source)
                if (close !== undefined && close >= param.start) {
                    // A subsequent chunk can still make this a quoted example. Keep
                    // the streaming cursor in the context until the final pass.
                    const end = this.source.lastIndexOf(`</${name}>`)
                    params.context = this.source.slice(param.start, close).trim()
                    const progress = this.source.slice(close + "</context>".length, end).trim()
                    if (progress.startsWith("<task_progress>") && progress.endsWith("</task_progress>")) {
                        params.task_progress = progress.slice("<task_progress>".length, -"</task_progress>".length).trim()
                    }
                    return { name, offset, params, partial: false }
                }
            }
            params[param.name] = this.source.slice(param.start).trim()
        }
        return { name, offset, params, partial: true }
    }

    private isSummary(tool: OpenTool, param: ToolParamName): boolean {
        return tool.name === DlineDefaultTool.SUMMARIZE_TASK && param === "context"
    }

    /** Only a tool close outside a parameter can end the call. */
    private consumeTag(tool: OpenTool, tag: string, offset: number): boolean {
        if (tool.param) {
            const { name, start } = tool.param
            if (tag !== `</${name}>`) return false
            if (this.isSummary(tool, name) && offset !== this.terminalContext) return false
            tool.params[name] = this.source.slice(start, offset).trim()
            tool.param = undefined
            return false
        }
        const param = this.params.get(tag)
        if (param) tool.param = { name: param, start: offset + tag.length }
        return tag === `</${tool.name}>`
    }

    private complete(tool: OpenTool, end: number): ParsedTool {
        // File bodies may themselves quote the content delimiter.
        if (tool.name === DlineDefaultTool.FILE_NEW) {
            const body = this.source.slice(tool.bodyStart, end)
            const start = body.indexOf("<content>")
            const close = body.lastIndexOf("</content>")
            if (start >= 0 && close > start) tool.params.content = body.slice(start + "<content>".length, close).trim()
        }
        return { name: tool.name, offset: tool.offset, params: tool.params, partial: false }
    }
}

/** Only the final pass allocates canonical identities. */
export function parseAssistantMessage(assistantMessage: string, registry: ParseTsRegistry): AssistantMessageContent[] {
    const blocks: AssistantMessageContent[] = []
    const parser = new AssistantMarkup(assistantMessage)
    const text = (value: string, offset: number, partial: boolean) => {
        if (!value && partial) return
        const ts = registry.getOrCreateTsForBlock(`text:${offset}`)
        const content = value.trim()
        if (content) blocks.push({ type: "text", content, partial, ts })
    }
    const tool = ({ name, offset, params, partial }: ParsedTool) => {
        const key = `tool:${offset}`
        const identity = registry.getOrCreateToolIdentityForBlock(key)
        blocks.push({
            type: "tool_use",
            name,
            params,
            partial,
            ts: registry.getOrCreateTsForBlock(key),
            ...identity,
            isNativeToolCall: false,
        })
    }
    parser.append(assistantMessage, { text, tool })
    const unfinished = parser.partial()
    if (unfinished) tool(unfinished)
    return blocks
}
