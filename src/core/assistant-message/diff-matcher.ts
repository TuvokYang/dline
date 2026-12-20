/**
 * Line-aligned SEARCH matching for replace_in_file.
 *
 * Every SEARCH line is compared with one whole file line; matching never starts
 * in the middle of a line. Tiers are tried from strictest to loosest and the
 * first tier that yields any candidate decides the outcome, so a block is
 * applied only when it identifies exactly one location in the whole file.
 */

/** Matching strictness, ordered from strictest to loosest. */
export type MatchTier = "exact" | "line_trim" | "line_prefix"

export const MATCH_TIERS: readonly MatchTier[] = ["exact", "line_trim", "line_prefix"]

/** SEARCH lines of one block; `tail` is present only for SKIP ranges. */
export interface SearchPattern {
    head: readonly string[]
    tail?: readonly string[]
}

/** Matched region of the original file, always aligned to whole lines. */
export interface LineRange {
    /** 1-based, inclusive. */
    startLine: number
    /** 1-based, inclusive. */
    endLine: number
    /** Offset of the first matched line start. */
    startIndex: number
    /** Offset just after the last matched line terminator, or EOF. */
    endIndex: number
}

export type SearchMatch =
    | { kind: "unique"; tier: MatchTier; range: LineRange; skippedLines: number }
    | { kind: "ambiguous"; part: "block"; tier: MatchTier; candidateLines: number[] }
    | { kind: "ambiguous"; part: "skip_tail"; tier: MatchTier; headLine: number; candidateLines: number[] }
    | { kind: "not_found"; part: "block" }
    | { kind: "not_found"; part: "skip_tail"; headLine: number }

/** Longest run of leading SEARCH lines found on consecutive file lines. */
export interface LeadingMatch {
    /** 1-based file line where the run starts. */
    startLine: number
    /** Number of leading SEARCH lines in the run, at least 1. */
    matchedLines: number
}

interface IndexedLine {
    /** Line content without its terminator (`\n` or `\r\n`). */
    text: string
    trimmed: string
    trimmedStart: string
    start: number
    end: number
}

interface SearchLine {
    text: string
    trimmed: string
}

type LineMatcher = (fileLine: IndexedLine, searchLine: SearchLine) => boolean

const LINE_MATCHERS: Record<MatchTier, LineMatcher> = {
    exact: (fileLine, searchLine) => fileLine.text === searchLine.text,
    line_trim: (fileLine, searchLine) => fileLine.trimmed === searchLine.trimmed,
    // A blank SEARCH line would otherwise be a prefix of every line.
    line_prefix: (fileLine, searchLine) =>
        searchLine.trimmed === "" ? fileLine.trimmed === "" : fileLine.trimmedStart.startsWith(searchLine.trimmed),
}

/**
 * Splits the original file once so every block of one parse shares the same
 * line offsets. A trailing newline does not create an extra matchable line.
 */
export class FileLineIndex {
    readonly lines: readonly IndexedLine[]

    constructor(readonly content: string) {
        this.lines = indexLines(content)
    }

    rangeOf(startLineIndex: number, endLineIndex: number): LineRange {
        return {
            startLine: startLineIndex + 1,
            endLine: endLineIndex + 1,
            startIndex: this.lines[startLineIndex].start,
            endIndex: this.lines[endLineIndex].end,
        }
    }

    slice(range: LineRange): string {
        return this.content.slice(range.startIndex, range.endIndex)
    }

    /** Matched lines joined with "\n", without line terminators. */
    lineText(range: LineRange): string {
        return this.lines
            .slice(range.startLine - 1, range.endLine)
            .map((line) => line.text)
            .join("\n")
    }
}

/**
 * Locates one SEARCH block in the original file.
 *
 * Without a tail, the head must match exactly one location. With a tail (SKIP
 * range), the head and the tail after it must each be unique at their first
 * matching tier; multiple tail candidates are rejected instead of choosing one.
 */
export function matchSearchBlock(index: FileLineIndex, pattern: SearchPattern): SearchMatch {
    const headLocation = locatePart(index.lines, pattern.head, pattern.tail === undefined ? "both" : "leading")
    if (headLocation.kind === "not_found") {
        return { kind: "not_found", part: "block" }
    }
    if (headLocation.kind === "ambiguous") {
        return {
            kind: "ambiguous",
            part: "block",
            tier: headLocation.tier,
            candidateLines: headLocation.starts.map((start) => start + 1),
        }
    }

    const headEnd = headLocation.end
    if (pattern.tail === undefined) {
        return uniqueMatch(index, headLocation.tier, headLocation.start, headEnd, 0)
    }

    const tailLocation = locatePart(index.lines, pattern.tail, "trailing", headEnd + 1)
    if (tailLocation.kind === "not_found") {
        return { kind: "not_found", part: "skip_tail", headLine: headLocation.start + 1 }
    }
    if (tailLocation.kind === "ambiguous") {
        return {
            kind: "ambiguous",
            part: "skip_tail",
            tier: tailLocation.tier,
            headLine: headLocation.start + 1,
            candidateLines: tailLocation.starts.map((start) => start + 1),
        }
    }

    const tailEnd = tailLocation.end
    const skippedLines = tailLocation.start - headEnd - 1
    return uniqueMatch(index, looserTier(headLocation.tier, tailLocation.tier), headLocation.start, tailEnd, skippedLines)
}

/**
 * Finds where the longest run of leading SEARCH lines matches consecutive file
 * lines under the loosest tier, preferring the earliest run on ties.
 *
 * Only a failed block is explained this way, so the O(file × SEARCH) scan never
 * runs on the success path.
 *
 * @returns undefined when the first SEARCH line does not begin any file line.
 */
export function findLongestLeadingMatch(index: FileLineIndex, lines: readonly string[]): LeadingMatch | undefined {
    const search = normalizeSearchLines(lines)
    const matcher = LINE_MATCHERS.line_prefix
    let best: LeadingMatch | undefined
    for (let start = 0; start < index.lines.length; start++) {
        let matched = 0
        while (
            matched < search.length &&
            start + matched < index.lines.length &&
            matcher(index.lines[start + matched], search[matched])
        ) {
            matched++
        }
        if (matched > 0 && (!best || matched > best.matchedLines)) {
            best = { startLine: start + 1, matchedLines: matched }
        }
    }
    return best
}

type UniqueLocation =
    | { kind: "unique"; tier: MatchTier; start: number; end: number }
    | { kind: "ambiguous"; tier: MatchTier; starts: number[] }
    | { kind: "not_found" }

function locatePart(
    lines: readonly IndexedLine[],
    raw: readonly string[],
    boundary: "both" | "leading" | "trailing",
    fromLine = 0,
): UniqueLocation {
    if (!raw.length) return { kind: "not_found" }
    const search = normalizeSearchLines(raw)
    const full = locateUnique(lines, search, fromLine)
    if (full.kind === "ambiguous" || (full.kind === "unique" && full.tier !== "line_prefix")) return full

    // Older diffs sometimes padded the outside of SEARCH. Never strip a blank-only
    // anchor or the blanks next to SKIP. A whole-line anchor beats an unrelated prefix.
    let start = 0
    let end = search.length
    if (boundary !== "trailing") {
        while (start < end && !search[start].trimmed) start++
    }
    if (boundary !== "leading") {
        while (end > start && !search[end - 1].trimmed) end--
    }
    if (start === end || end - start === search.length) return full
    const legacy = locateUnique(lines, search.slice(start, end), fromLine)
    if (full.kind === "not_found") return legacy
    return legacy.kind !== "not_found" && legacy.tier !== "line_prefix" ? legacy : full
}

function locateUnique(lines: readonly IndexedLine[], search: readonly SearchLine[], fromLine: number): UniqueLocation {
    for (const tier of MATCH_TIERS) {
        const starts = findCandidateStarts(lines, search, LINE_MATCHERS[tier], fromLine)
        if (starts.length === 1) {
            return { kind: "unique", tier, start: starts[0], end: starts[0] + search.length - 1 }
        }
        if (starts.length > 1) {
            // Looser tiers only add candidates, so they cannot resolve the ambiguity.
            return { kind: "ambiguous", tier, starts }
        }
    }
    return { kind: "not_found" }
}

function findCandidateStarts(
    lines: readonly IndexedLine[],
    search: readonly SearchLine[],
    matcher: LineMatcher,
    fromLine = 0,
): number[] {
    const starts: number[] = []
    for (let start = fromLine; start + search.length <= lines.length; start++) {
        if (matchesAt(lines, search, matcher, start)) {
            starts.push(start)
        }
    }
    return starts
}

function matchesAt(lines: readonly IndexedLine[], search: readonly SearchLine[], matcher: LineMatcher, start: number): boolean {
    for (let offset = 0; offset < search.length; offset++) {
        if (!matcher(lines[start + offset], search[offset])) {
            return false
        }
    }
    return true
}

function uniqueMatch(
    index: FileLineIndex,
    tier: MatchTier,
    startLineIndex: number,
    endLineIndex: number,
    skippedLines: number,
): SearchMatch {
    return { kind: "unique", tier, range: index.rangeOf(startLineIndex, endLineIndex), skippedLines }
}

function looserTier(a: MatchTier, b: MatchTier): MatchTier {
    return MATCH_TIERS.indexOf(a) >= MATCH_TIERS.indexOf(b) ? a : b
}

function normalizeSearchLines(lines: readonly string[]): SearchLine[] {
    return lines.map((line) => {
        const text = stripCarriageReturn(line)
        return { text, trimmed: text.trim() }
    })
}

function indexLines(content: string): IndexedLine[] {
    const lines: IndexedLine[] = []
    let start = 0
    while (start < content.length) {
        const newline = content.indexOf("\n", start)
        const contentEnd = newline === -1 ? content.length : newline
        const end = newline === -1 ? content.length : newline + 1
        const text = stripCarriageReturn(content.slice(start, contentEnd))
        lines.push({ text, trimmed: text.trim(), trimmedStart: text.trimStart(), start, end })
        start = end
    }
    return lines
}

function stripCarriageReturn(line: string): string {
    return line.endsWith("\r") ? line.slice(0, -1) : line
}
