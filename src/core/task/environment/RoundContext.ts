/** The environment delta and independent guidance frozen together for one request. */
export interface RoundContext {
    readonly text: string
    readonly reminder?: string
}

/** Keep callbacks and directory metadata out of the journal and omit empty rounds. */
export function captureContext({ text, reminder }: RoundContext): RoundContext | undefined {
    if (reminder) return { text, reminder }
    return text ? { text } : undefined
}

/** Admission, compaction and replay must agree on the exact content block boundaries. */
export function contextBlocks({ text, reminder }: RoundContext) {
    const blocks = []
    if (text) blocks.push({ type: "text" as const, text })
    if (reminder) blocks.push({ type: "text" as const, text: reminder })
    return blocks
}
