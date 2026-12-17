/**
 * Shared utility functions for focus chain pattern matching
 * Used by both extension and webview
 *  */

export interface FocusChainTiming {
    startedAt?: number
    endedAt?: number
}

// Markdown comments stay outside the model's checklist grammar.
const timingMarker = /^<!-- dline-todo-time: (\d{1,15}|-) (\d{1,15}|-) -->$/m

export function readChecklistTiming(markdown: string): FocusChainTiming | undefined {
    const match = timingMarker.exec(markdown)
    if (!match) return undefined
    return {
        startedAt: match[1] === "-" ? undefined : Number(match[1]),
        endedAt: match[2] === "-" ? undefined : Number(match[2]),
    }
}

export function withChecklistTiming(markdown: string, timing: FocusChainTiming): string {
    const marker = `<!-- dline-todo-time: ${timing.startedAt ?? "-"} ${timing.endedAt ?? "-"} -->`
    if (timingMarker.test(markdown)) return markdown.replace(timingMarker, marker)
    const newline = markdown.includes("\r\n") ? "\r\n" : "\n"
    return `${markdown}${newline}${marker}`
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
