/**
 * Bounded detection of a generation that keeps emitting one unit verbatim.
 *
 * The detector is a shared contract: the main task and the subagent feed it the
 * prose and the readable reasoning they already publish, and act on the verdict
 * they own. It decides only one thing — this channel's output now repeats one
 * unit with no new information — so recovery policy stays with the caller.
 *
 * Three properties keep it safe on a real stream:
 *
 * 1. Bounded state. Each channel retains at most `windowChars` characters. That
 *    window also bounds the longest unit that can be detected, so neither the
 *    cost nor the memory grows with the length of the generation.
 * 2. Bounded work. A delta is walked in `checkStride` pieces and judged after
 *    each piece, so a single 96 KB chunk is scanned internally. It is never
 *    "one look at the end of the chunk".
 * 3. No alignment requirement. A verdict is a *period* observed over a suffix,
 *    not a whole number of blocks ending exactly at the last character: a
 *    stream stops at whatever offset the provider chose.
 *
 * Support boundaries, stated so callers do not assume more:
 *
 * - Only an exact, contiguous repetition ending at the newest content is
 *   detected. A near repeat that drifts by one word or one reflowed line is not.
 * - An alternating `A B A B A B` whose `A` and `B` are both fixed *is* detected:
 *   the stream has the exact period `A B`, so the reported unit is `AB`. Only a
 *   pattern that inserts new content between similar passages escapes, and such
 *   a pattern keeps saying something new by definition.
 * - The reported unit is the smallest period of at least `minUnitLength`. A
 *   genuinely shorter period, say 4, is reported at its smallest multiple of at
 *   least `minUnitLength`, not at 4.
 * - A unit longer than `windowChars / minRepetitions` cannot be detected.
 * - Detection lags by at most `checkStride` characters.
 * - Legal data is not a loop in the `text` channel: a repetition inside a
 *   markdown fence is never reported, and neither is one whose repeated span is
 *   mostly formatted output — an indented block, a list item, a table row, a
 *   quote, a rule, or a code-shaped line. That holds with or without a fence,
 *   because a fixture the model was asked to write is the request being
 *   fulfilled. The span is judged line by line with the fragments at its two
 *   ends rejoined, so the answer does not depend on where the period happens to
 *   start. `reasoning` has no carve-out; it is judged on its readable text
 *   alone.
 * - Stated boundaries of that carve-out, not hidden ones: a repeated sentence
 *   that opens with a code keyword *and* carries code punctuation (`Class:` with
 *   a colon and a brace, `package deal: …`) is read as data; a bare column of
 *   values, or a CSV row with no tab, pipe or other marker, reads exactly like
 *   stuck prose and is reported. Only knowing the request can separate those
 *   two.
 * - There is no time-based or length-based kill. A long reasoning passage that
 *   keeps adding information never reaches a verdict.
 */

export type GenerationLoopChannel = "text" | "reasoning"

export interface GenerationLoopVerdict {
    /** The channel whose output repeated. */
    readonly channel: GenerationLoopChannel
    /**
     * Length of the repeated unit: the smallest period of the repetition that is
     * at least `minUnitLength`. A real period shorter than `minUnitLength` is
     * reported at its smallest multiple above it, never at the raw period.
     */
    readonly unitLength: number
    /** Copies of that unit at the end of the window, at least `minRepetitions`. */
    readonly repetitions: number
    /** Readable characters this channel received since construction or `reset()`. */
    readonly observedChars: number
}

export interface GenerationLoopDetectorOptions {
    /** Shortest unit treated as a loop. Shorter runs are ordinary stutter such as a lone brace line. */
    readonly minUnitLength?: number
    /** Fewest verbatim copies of one unit that make a loop. */
    readonly minRepetitions?: number
    /** Fewest repeated characters that make a loop, whatever the unit length. */
    readonly minRepeatedChars?: number
    /** Characters retained per channel; bounds memory and the longest detectable unit. */
    readonly windowChars?: number
    /** New characters between judgements; bounds detection lag. */
    readonly checkStride?: number
}

export interface GenerationLoopDetector {
    /**
     * Feed the readable content this channel added.
     *
     * @param channel Which of the two independent states receives the text.
     * @param delta Only the newly readable characters. Never re-send content
     *   already fed: a whole snapshot would be compared with itself.
     * @returns The verdict once this channel started repeating, then `undefined`
     *   for every later call until `reset()`.
     */
    observe(channel: GenerationLoopChannel, delta: string): GenerationLoopVerdict | undefined
    /**
     * Forget every trace of the previous attempt: both channel states *and* the
     * markdown fence the `text` channel had open. A retry starts in prose, so
     * keeping the fence would classify the whole new answer as data.
     */
    reset(): void
}

/**
 * Calibrated starting values.
 *
 * `minUnitLength = 8` keeps one- and two-character stutter out of the period
 * search. It does not hide a short but sustained stutter: a period below 8 that
 * repeats past `minRepeatedChars` is still reported at its smallest multiple of
 * at least 8, because the real gate is the repeated-character count.
 *
 * `minRepeatedChars = 512` is that gate: half a kilobyte of byte-identical
 * prose says nothing new, while quoting one sentence twice or listing a line
 * five times stays far below it. It is deliberately high — the cost of a late
 * verdict is one more repeated sentence, the cost of a false verdict is a
 * destroyed answer that was correct.
 *
 * `windowChars = 16_384` with `minRepetitions = 8` reaches units of 2048
 * characters — whole paragraphs — while each channel holds at most 32 KB of
 * UTF-16.
 */
const DEFAULT_OPTIONS: Required<GenerationLoopDetectorOptions> = {
    minUnitLength: 8,
    minRepetitions: 8,
    minRepeatedChars: 512,
    windowChars: 16_384,
    checkStride: 256,
}

/** A reasoning payload that carries no readable text. */
const REDACTED_REASONING = "[REDACTED]"

/** Beyond this a line cannot be a fence delimiter, so the tracker stops growing it. */
const FENCE_LINE_CAP = 256

/** A truncated line starts with a character no fence delimiter can start with. */
const TRUNCATED_LINE = "x"

const FENCE_MARKER = /^\s*(`{3,}|~{3,})(.*)$/

/**
 * A line that opens structured output rather than a sentence.
 *
 * Indentation, a list marker, a table pipe, a quote, a rule or a fence means the
 * line is something the model is *formatting*, not something it is *saying*.
 *
 * Indentation starts at two spaces. One leading space is not indentation in
 * markdown — and it is exactly what a mid-unit rotation of ordinary prose leaves
 * at the front of the repeated region, which would otherwise turn every
 * sentence that happens to wrap that way into "data".
 */
const DATA_LINE = /^(?: {2,}|\t|[-*+][ \t]|\d+[.)][ \t]|\||>|`{3}|~{3}|-{3,}[ \t]*$|={3,}[ \t]*$|\*{3,}[ \t]*$|_{3,}[ \t]*$)/

/**
 * A line that starts like source code in any of the languages a reply may quote.
 *
 * A keyword alone is not enough: an English sentence also opens with "Return",
 * "Type" or "For", so the line must also carry a code-only character — `(`, `=`,
 * `{`, `;`, an arrow, a dot-qualified call — a quoted path, or an all-lowercase
 * keyword word such as `function`, `const` or `fn` that no sentence starts with
 * in that shape.
 */
const CODE_LINE =
    /^[ \t]*(?:(?:const|let|var|function|class|interface|import|export|return|throw|await|async|def|fn|public|private|protected|struct|impl|enum|package|#include|#define|switch|case|try|catch|finally|new|print|console\.|self\.|this\.)[ \t]+[^\n]*[(){};=<>[\]`]|[^\n]*=>|[^\n]*;[ \t]*$|#(?:include|define)\b)/

/** Line shapes that belong to code rather than to a sentence. */
const CODE_SHAPE = /^[ \t]*(?:[{}][ \t]*$|[^\n]*[{}][ \t]*$)/

interface ResolvedLoopOptions extends Required<GenerationLoopDetectorOptions> {
    /** Longest unit that still fits `minRepetitions` copies inside the window. */
    readonly maxPeriod: number
}

interface ChannelState {
    tail: string
    sinceCheck: number
    observedChars: number
    tripped: boolean
}

interface RepeatHit {
    readonly unitLength: number
    readonly repetitions: number
}

interface OpenFence {
    readonly char: string
    readonly length: number
}

/**
 * The readable text of a reasoning chunk, or `undefined` when it has none.
 *
 * Encrypted, redacted and signature payloads are not words the model generated:
 * their snapshots repeat by construction, so feeding them would report a loop
 * that never happened. Callers pass `chunk.reasoning` only, and this filter
 * removes the placeholders a provider writes instead of content. The value is
 * returned unchanged — trimming would hide the characters the repeat check
 * compares.
 */
export function readableReasoning(reasoning: string | undefined): string | undefined {
    if (reasoning === undefined) return undefined
    if (reasoning.trim().length === 0) return undefined
    if (reasoning.trim() === REDACTED_REASONING) return undefined
    return reasoning
}

/**
 * Tracks whether the `text` channel currently sits inside a markdown fence.
 *
 * A fenced block is data the model was asked to write. Repetition inside one is
 * legal output — a fixture, a generated table, a repeated code line — so the
 * `text` channel withholds a verdict while the newest content is fenced. The
 * state keeps only the current partial line, capped: a delimiter is markers plus
 * an optional info string, so a longer line cannot be one.
 */
class MarkdownFenceState {
    private open: OpenFence | undefined
    private pending = ""

    get inside(): boolean {
        return this.open !== undefined
    }

    /**
     * Forget the fence this attempt opened.
     *
     * `reset()` starts a fresh attempt, and the new attempt begins in prose. The
     * half-read line goes with it: a delimiter split across the retry boundary
     * belongs to neither attempt.
     */
    reset(): void {
        this.open = undefined
        this.pending = ""
    }

    push(delta: string): void {
        const combined = this.pending + delta
        const lastBreak = combined.lastIndexOf("\n")
        if (lastBreak < 0) {
            this.keepPending(combined)
            return
        }
        for (const line of combined.slice(0, lastBreak).split("\n")) this.readLine(line)
        this.keepPending(combined.slice(lastBreak + 1))
    }

    private keepPending(partial: string): void {
        // A line longer than any delimiter is replaced by a marker that no fence
        // line can start with, so truncated content cannot open or close a fence.
        this.pending = partial.length > FENCE_LINE_CAP ? TRUNCATED_LINE : partial
    }

    private readLine(line: string): void {
        const marker = FENCE_MARKER.exec(line)
        if (!marker) return
        const run = marker[1]
        const rest = marker[2]
        if (this.open === undefined) {
            this.open = { char: run.charAt(0), length: run.length }
            return
        }
        if (run.charAt(0) === this.open.char && run.length >= this.open.length && rest.trim() === "") {
            this.open = undefined
        }
    }
}

/**
 * Whether the repeated unit is formatted output rather than prose.
 *
 * This is the legal-data carve-out that does not need a fence. A unit holding an
 * indented line, a list marker, a table pipe, a quote, a rule, a fence or code
 * shape is something the model is writing out, and writing the same row or the
 * same statement again is the request, not a fault. Prose that merely contains a
 * comma and a full stop is not exempt.
 */
function isStructured(line: string): boolean {
    return DATA_LINE.test(line) || CODE_LINE.test(line) || CODE_SHAPE.test(line)
}

function looksLikeData(repeated: string): boolean {
    // The repeated region usually does not start on a line boundary: the period
    // is whatever length repeats, and the stream stops at an arbitrary offset.
    // Its first and last pieces are therefore two halves of the *same* line, and
    // judging either alone reads a mid-word character as indentation. That was a
    // real defect — a word fragment at the front turned a repeated paragraph into
    // "data" — so the two halves are rejoined, and only the lines enclosed by the
    // region are used as they are.
    const pieces = repeated.split("\n")
    const lines: string[] = []
    for (const piece of pieces.slice(1, -1)) {
        if (piece.trim().length > 0) lines.push(piece)
    }
    if (pieces.length > 1) {
        const wrapped = pieces[pieces.length - 1] + pieces[0]
        if (wrapped.trim().length > 0) lines.push(wrapped)
    } else if (pieces[0].trim().length > 0) {
        lines.push(pieces[0])
    }
    if (lines.length === 0) return false
    let structured = 0
    for (const line of lines) if (isStructured(line)) structured += 1
    // One stray marker among prose lines does not make the block a fixture; a
    // block is data when most of its content is.
    return structured * 2 > lines.length
}

/**
 * Find the smallest unit the retained window ends with, repeated verbatim.
 *
 * The period condition is `tail[i] === tail[i + unit]` over the repeated suffix,
 * searched backwards from the newest character, so a repeat needs no block
 * alignment at the end of the stream. Candidates are screened on the newest
 * character first — one comparison each — so a window with no repetition costs
 * `O(maxPeriod)` instead of a full scan per candidate.
 *
 * Only candidates at least `minUnitLength` long are considered, so a unit whose
 * true period is shorter is returned at its smallest multiple above that floor:
 * the verdict names a period that is real, never a period the text does not
 * have.
 */
function findRepeat(tail: string, options: ResolvedLoopOptions, skipData: boolean): RepeatHit | undefined {
    const end = tail.length - 1
    const longest = Math.min(options.maxPeriod, end)
    const newest = tail.charAt(end)
    for (let unit = options.minUnitLength; unit <= longest; unit += 1) {
        if (tail.charAt(end - unit) !== newest) continue
        const available = end - unit + 1
        const needed = Math.max(options.minRepeatedChars, options.minRepetitions * unit)
        if (available + unit < needed) continue
        let copies = 0
        while (copies < available && tail.charAt(end - copies - unit) === tail.charAt(end - copies)) copies += 1
        const span = copies + unit
        if (span < needed) continue
        // One copy is representative: every copy is byte-identical.
        if (skipData && looksLikeData(tail.slice(end - unit + 1, end + 1))) continue
        return { unitLength: unit, repetitions: Math.floor(span / unit) }
    }
    return undefined
}

function resolveOptions(options: GenerationLoopDetectorOptions | undefined): ResolvedLoopOptions {
    const minUnitLength = Math.max(1, Math.floor(options?.minUnitLength ?? DEFAULT_OPTIONS.minUnitLength))
    const minRepetitions = Math.max(2, Math.floor(options?.minRepetitions ?? DEFAULT_OPTIONS.minRepetitions))
    const minRepeatedChars = Math.max(minUnitLength, Math.floor(options?.minRepeatedChars ?? DEFAULT_OPTIONS.minRepeatedChars))
    const windowChars = Math.max(minRepeatedChars, Math.floor(options?.windowChars ?? DEFAULT_OPTIONS.windowChars))
    const checkStride = Math.max(1, Math.floor(options?.checkStride ?? DEFAULT_OPTIONS.checkStride))
    return {
        minUnitLength,
        minRepetitions,
        minRepeatedChars,
        windowChars,
        checkStride,
        maxPeriod: Math.floor(windowChars / minRepetitions),
    }
}

class BoundedGenerationLoopDetector implements GenerationLoopDetector {
    private readonly options: ResolvedLoopOptions
    private readonly text: ChannelState = { tail: "", sinceCheck: 0, observedChars: 0, tripped: false }
    private readonly reasoning: ChannelState = { tail: "", sinceCheck: 0, observedChars: 0, tripped: false }
    private readonly fence = new MarkdownFenceState()

    constructor(options: GenerationLoopDetectorOptions | undefined) {
        this.options = resolveOptions(options)
    }

    observe(channel: GenerationLoopChannel, delta: string): GenerationLoopVerdict | undefined {
        const state = channel === "text" ? this.text : this.reasoning
        if (state.tripped || delta.length === 0) return undefined
        const stride = this.options.checkStride
        for (let offset = 0; offset < delta.length; offset += stride) {
            const piece = delta.slice(offset, offset + stride)
            this.append(state, piece)
            if (channel === "text") this.fence.push(piece)
            if (state.sinceCheck < stride) continue
            state.sinceCheck = 0
            // Inside a fence the newest content is data, not prose; the text
            // channel resumes judging as soon as the fence closes.
            if (channel === "text" && this.fence.inside) continue
            const repeat = findRepeat(state.tail, this.options, channel === "text")
            if (repeat === undefined) continue
            state.tripped = true
            return {
                channel,
                unitLength: repeat.unitLength,
                repetitions: repeat.repetitions,
                observedChars: state.observedChars,
            }
        }
        return undefined
    }

    reset(): void {
        for (const state of [this.text, this.reasoning]) {
            state.tail = ""
            state.sinceCheck = 0
            state.observedChars = 0
            state.tripped = false
        }
        // The fence belongs to the attempt that opened it. A retry starts in
        // prose: keeping the open fence would treat every character of the new
        // attempt as data and silently disarm the text channel for good.
        this.fence.reset()
    }

    private append(state: ChannelState, piece: string): void {
        state.observedChars += piece.length
        state.sinceCheck += piece.length
        const joined = state.tail + piece
        state.tail = joined.length > this.options.windowChars ? joined.slice(-this.options.windowChars) : joined
    }
}

/**
 * Create the detector one attempt owns.
 *
 * The main task and the subagent share this algorithm but never this state:
 * each attempt constructs its own instance, so one attempt's repetition cannot
 * end another one.
 */
export function createGenerationLoopDetector(options?: GenerationLoopDetectorOptions): GenerationLoopDetector {
    return new BoundedGenerationLoopDetector(options)
}
