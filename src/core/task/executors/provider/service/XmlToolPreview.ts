import { parseAssistantMessage, type ToolUse } from "@core/assistant-message"
import type { ParsedTool, ParseTsRegistry } from "@core/assistant-message/parse-assistant-message"
import { ReplyStream } from "@core/assistant-message/ReplyStream"
import { DlineDefaultTool } from "@shared/tools"
import { isExplicitOnlyTool } from "../../../explicit-instructions/policy"

type AssistantBlocks = ReturnType<typeof parseAssistantMessage>
type ToolIdentity = Pick<ToolUse, "function_id" | "dline_tid">

/** A call the preview draws has no canonical identity yet; only the final parse names it. */
const PREVIEW_IDENTITY: ToolIdentity = { function_id: "", dline_tid: "" }

/** The parser keys a tool block by where its opening tag starts. */
const TOOL_BLOCK_KEY_PREFIX = "tool:"

/** The text blocks of a parsed reply, joined as one prose row. */
export function proseOf(blocks: AssistantBlocks): string {
    let prose = ""
    let hasText = false
    for (const block of blocks) {
        if (block.type !== "text") continue
        if (hasText) prose += "\n\n"
        prose += block.content
        hasText = true
    }
    return prose
}

/**
 * The prose of an assistant reply with its tool markup removed.
 *
 * Tool markup is an invocation, not something the model said to the user: a
 * call the task refuses (an explicit-only tool nobody authorized) must not
 * reach the chat as text while it streams any more than after it settles.
 */
export function assistantProse(text: string): string {
    return proseOf(
        parseAssistantMessage(text, {
            getOrCreateTsForBlock: () => 0,
            getOrCreateToolIdentityForBlock: () => PREVIEW_IDENTITY,
        }),
    )
}

/** The reply so far as the chat shows it while it streams. */
export interface XmlPreviewFrame {
    /** Prose without tool markup, holding back a trailing tag that may still open a call. */
    readonly prose: string
    /** Only newly confirmed prose is fed to the generation loop detector. */
    readonly proseDelta: string
    /**
     * The tool cards whose content changed since the previous frame.
     *
     * Read only once the prose was shown: a card draws its row id here, and a
     * row drawn before the prose row would sort above the text that led to it.
     */
    cards(): ToolUse[]
}

/** Preview only. Row ids are keyed by markup offsets, not by frame or chunk. */
export class XmlToolPreview {
    private readonly rows = new Map<string, number>()
    /** The content each card last showed, so a chunk that changed nothing is not redrawn. */
    private readonly drawn = new Map<string, string>()
    private stream = new ReplyStream()
    private prose = ""
    private markup = ""
    private translated = false

    constructor(private readonly nextPresentationId: () => number) {}

    /** The ordinary route supplies the original delta directly. A dialect normalizer
     * may instead retract an unfinished opening tag or rewrite a completed call. */
    read(markup: string, delta?: string): XmlPreviewFrame {
        const previous = this.prose
        const calls: ParsedTool[] = []
        const direct = delta !== undefined && !this.translated && this.markup.length + delta.length === markup.length
        const rebase = !direct && !markup.startsWith(this.markup)
        if (rebase) this.resetProse()
        const added = this.stream.append(direct ? delta : markup.slice(this.markup.length), (call) => calls.push(call))
        this.markup = markup
        this.translated = delta === undefined
        this.prose += added
        const proseDelta = rebase ? (this.prose.startsWith(previous) ? this.prose.slice(previous.length) : "") : added
        return { prose: this.prose, proseDelta, cards: () => this.changedCards(calls) }
    }

    /** A retried attempt starts over, retaining only the presentation row identities. */
    resetProse(): void {
        this.stream = new ReplyStream()
        this.prose = ""
        this.markup = ""
        this.translated = false
        this.drawn.clear()
    }

    /** The registry of the final parse: a settled call keeps the row its preview drew. */
    registry(identityFor: (key: string) => ToolIdentity): ParseTsRegistry {
        return {
            getOrCreateTsForBlock: (key) => this.rowFor(key),
            getOrCreateToolIdentityForBlock: identityFor,
        }
    }

    private changedCards(tools: readonly ParsedTool[]): ToolUse[] {
        const cards: ToolUse[] = []
        for (const { name, offset, params } of tools) {
            if (!mayPreviewToolCall(name)) continue
            const key = `${TOOL_BLOCK_KEY_PREFIX}${offset}`
            const content = JSON.stringify([name, params])
            if (this.drawn.get(key) === content) continue
            this.drawn.set(key, content)
            cards.push({
                type: "tool_use",
                name,
                params,
                ...PREVIEW_IDENTITY,
                isNativeToolCall: false,
                ts: this.rowFor(key),
                partial: true,
            })
        }
        return cards
    }

    private rowFor(key: string): number {
        const existing = this.rows.get(key)
        if (existing !== undefined) return existing
        const created = this.nextPresentationId()
        this.rows.set(key, created)
        return created
    }
}

/**
 * Whether a call may be drawn before it settles, written as markup or natively.
 *
 * Only the tool gate knows whether the turn may call an explicit-only tool, and
 * it decides when the call settles; drawing one sooner would show the content
 * of a call the task may refuse.
 */
export function mayPreviewToolCall(tool: string): boolean {
    return tool !== DlineDefaultTool.CONDENSE && !isExplicitOnlyTool(tool as DlineDefaultTool)
}
