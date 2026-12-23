/**
 * Shared utility functions for focus chain pattern matching
 * Used by both extension and webview
 *  */

export interface ChecklistRun {
    elapsedMs: number
    lastCompletionMs: number
    itemMs: number[]
    itemIds?: string[]
    current: number | null
    /** A live host clock only. Never interpret time spent closed as work. */
    activeSince?: number
}

export interface FocusChainTiming {
    listId?: string
    revision?: number
    startedAt?: number
    endedAt?: number
    run?: ChecklistRun
}

/** Legacy runs used zero as a placeholder even for pending items that never started. */
export function recordedItemMs(item: {
    checked: boolean
    elapsedMs?: number
    startedAt?: number
    sampledAt?: number
}): number | undefined {
    if (!item.checked && item.elapsedMs === 0 && item.startedAt === undefined && item.sampledAt === undefined) return undefined
    return item.elapsedMs
}

export function sampleChecklist(run: ChecklistRun, now: number): ChecklistRun {
    const delta = run.activeSince === undefined ? 0 : Math.max(0, now - run.activeSince)
    const itemMs = [...run.itemMs]
    if (run.current !== null) itemMs[run.current] += delta
    return { ...run, elapsedMs: run.elapsedMs + delta, itemMs, activeSince: undefined }
}

const runMarker = /^<!-- dline-todo-run: (\d{1,15}) (\d{1,15}) (\d+|-) ([0-9,]+) -->$/m

export function readChecklistRun(markdown: string): ChecklistRun | undefined {
    const match = runMarker.exec(markdown)
    if (!match) return undefined
    const elapsedMs = Number(match[1])
    const lastCompletionMs = Number(match[2])
    const current = match[3] === "-" ? null : Number(match[3])
    const itemMs = match[4].split(",").map(Number)
    if (lastCompletionMs > elapsedMs || (current !== null && current >= itemMs.length)) return undefined
    if (itemMs.some((value) => !Number.isSafeInteger(value) || value > elapsedMs)) return undefined
    return { elapsedMs, lastCompletionMs, current, itemMs }
}

// Markdown comments stay outside the model's checklist grammar.
const timingMarker = /^<!-- dline-todo-time: (\d{1,15}|-) (\d{1,15}|-) -->$/m

export function readChecklistTiming(markdown: string): FocusChainTiming | undefined {
    const match = timingMarker.exec(markdown)
    if (!match) return undefined
    return {
        startedAt: match[1] === "-" ? undefined : Number(match[1]),
        endedAt: match[2] === "-" ? undefined : Number(match[2]),
        run: readChecklistRun(markdown),
    }
}

export function withChecklistTiming(markdown: string, timing: FocusChainTiming): string {
    const marker = `<!-- dline-todo-time: ${timing.startedAt ?? "-"} ${timing.endedAt ?? "-"} -->`
    const newline = markdown.includes("\r\n") ? "\r\n" : "\n"
    const stamped = timingMarker.test(markdown) ? markdown.replace(timingMarker, marker) : `${markdown}${newline}${marker}`
    const run = timing.run
    if (!run) return stamped.replace(runMarker, "")
    const progress = `<!-- dline-todo-run: ${run.elapsedMs} ${run.lastCompletionMs} ${run.current ?? "-"} ${run.itemMs.join(",")} -->`
    return runMarker.test(stamped) ? stamped.replace(runMarker, progress) : `${stamped}${newline}${progress}`
}

/**
 * Checks if a trimmed line matches focus chain item patterns
 * @param line The trimmed line to check
 * @returns true if the line is a focus chain item (- [ ], - [x], or - [X])
 */
export function isFocusChainItem(line: string): boolean {
    return (
        line.startsWith("- [ ]") ||
        line.startsWith("- [x]") ||
        line.startsWith("- [X]") ||
        line.startsWith("[+] - [") ||
        line.startsWith("[-] - [")
    )
}

/**
 * Checks if a trimmed line is a completed focus chain item
 * @param line The trimmed line to check
 * @returns true if the line is a completed focus chain item (- [x] or - [X])
 */
export function isCompletedFocusChainItem(line: string): boolean {
    return line.startsWith("- [x]") || line.startsWith("- [X]")
}

/**
 * Flexible regex pattern for matching focus chain items with spacing variations
 * Matches patterns like "- [x] text", "- [X] text", "- [ ] text", "-  [ ]  text", etc.
 */
export const FOCUS_CHAIN_ITEM_REGEX = /^-\s*\[([ xX])\]\s*(.+)$/

/**
 * Parse focus chain item using flexible regex (allows spacing variations)
 * @param line The trimmed line to parse
 * @returns Object with checked status and text, or null if not a focus chain item
 */
export function parseFocusChainItem(line: string): { checked: boolean; text: string } | null {
    const match = line.match(FOCUS_CHAIN_ITEM_REGEX)
    if (match) {
        const checked = match[1] === "x" || match[1] === "X"
        const text = match[2].trim()
        return { checked, text }
    }
    return null
}
