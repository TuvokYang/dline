import { normalizeStoredCheckpointMessage } from "@shared/checkpoints"
import type { UiMessage } from "@/shared/ExtensionMessage"
import type { InstanceLayout } from "./instance"
import { readLegacyUiMessages } from "./messages/importLegacyUiMessages"
import { openStoredUiMessageRows } from "./messages/openUiMessageRows"
import type { UiMessageCommitHead, UiMessageRowStore } from "./messages/UiMessageRowStore"
import type { UiMessageRecord } from "./messages/UiMessageRows"

export interface UIMessageWindowPage {
    messages: UiMessage[]
    totalCount: number
    startIndex: number
}

/** First index of a page of `pageSize` items centred on `anchor` in a sequence of `total`, clamped to the sequence. */
export function centredPageStart(anchor: number, pageSize: number, total: number): number {
    return Math.max(0, Math.min(anchor - Math.floor(pageSize / 2), total - pageSize))
}

/** Index of the last message carrying `timestamp`, which is the one a ts-deduplicating reader keeps. */
export function lastIndexOfTimestamp(messages: readonly UiMessage[], timestamp: number): number | undefined {
    for (let index = messages.length - 1; index >= 0; index--) {
        if (messages[index].ts === timestamp) return index
    }
    return undefined
}

/**
 * The page of `messages` centred on the message with `anchorTs`, located in
 * the very sequence the page is cut from; an absent anchor yields an empty page.
 */
export function anchoredPage(
    messages: readonly UiMessage[],
    anchorTs: number,
    count: number,
): UIMessageWindowPage & { anchorFound: boolean } {
    const pageSize = Math.max(0, Math.trunc(count))
    const totalCount = messages.length
    const anchor = lastIndexOfTimestamp(messages, anchorTs)
    if (anchor === undefined) return { messages: [], totalCount, startIndex: 0, anchorFound: false }
    const startIndex = centredPageStart(anchor, pageSize, totalCount)
    return { messages: messages.slice(startIndex, startIndex + pageSize), totalCount, startIndex, anchorFound: true }
}

/** Where a window reads its messages from. */
interface WindowSource {
    readonly count: number
    /** Whether row positions are the ones the task's `messages.db` gives them. */
    readonly canonicalIndexes: boolean
    read(start: number, end: number): Promise<UiMessage[]>
    findFirstTask(): Promise<UiMessage | undefined>
    getBySourceIndex(sourceIndex: number): Promise<UiMessage | undefined>
    findByTimestamp(timestamp: number): Promise<UiMessage | undefined>
    /** Position of the last row stored with `timestamp`, the one the chat shows for it. */
    ordinalOfTimestamp(timestamp: number): Promise<number | undefined>
    findLastAsk(interactionId: string): Promise<UiMessage | undefined>
    close(): Promise<void>
}

/** Rows of `messages.db`, read one page at a time. */
class RowSource implements WindowSource {
    readonly canonicalIndexes = true

    constructor(
        readonly rows: UiMessageRowStore,
        public count: number,
    ) {}

    async read(start: number, end: number): Promise<UiMessage[]> {
        return (await this.rows.readRange(start, end)).map((record) => ({
            ...normalizeStoredCheckpointMessage(record.message),
            messageIndex: record.ordinal,
        }))
    }

    async findFirstTask(): Promise<UiMessage | undefined> {
        return normalizeRow(await this.rows.findFirstTask(this.count))
    }

    async getBySourceIndex(sourceIndex: number): Promise<UiMessage | undefined> {
        const records = await this.rows.readRange(sourceIndex, sourceIndex + 1)
        return normalizeRow(records.find((record) => record.ordinal === sourceIndex))
    }

    async ordinalOfTimestamp(timestamp: number): Promise<number | undefined> {
        return (await this.rows.findLastByTimestamp(timestamp))?.ordinal
    }

    async findByTimestamp(timestamp: number): Promise<UiMessage | undefined> {
        return normalizeRow(await this.rows.findLastByTimestamp(timestamp))
    }

    async findLastAsk(interactionId: string): Promise<UiMessage | undefined> {
        return normalizeRow(await this.rows.findLastAskByInteractionId(interactionId))
    }

    close(): Promise<void> {
        return this.rows.close()
    }
}

/**
 * A legacy history that has not been imported yet because the task was not opened since the upgrade.
 *
 * The whole file is served: a display holds no task lock, so it may never see the
 * import, and a truncated sequence would hide older history and older anchors for good.
 */
class LegacySource implements WindowSource {
    /** The writer's import commits the rows anew and can keep the file when it disagrees with `messages.db`. */
    readonly canonicalIndexes = false

    private readonly messages: readonly UiMessage[]

    constructor(messages: readonly UiMessage[]) {
        // A legacy file has no committed ordinal, even if an old projection was saved in it.
        this.messages = messages.map((message) => {
            const projected = { ...message }
            delete projected.messageIndex
            return projected
        })
    }

    get count(): number {
        return this.messages.length
    }

    async read(start: number, end: number): Promise<UiMessage[]> {
        return this.messages.slice(start, end)
    }

    async findFirstTask(): Promise<UiMessage | undefined> {
        return this.messages.find((message) => message.say === "task")
    }

    async getBySourceIndex(_sourceIndex: number): Promise<UiMessage | undefined> {
        return undefined
    }

    async ordinalOfTimestamp(timestamp: number): Promise<number | undefined> {
        return lastIndexOfTimestamp(this.messages, timestamp)
    }

    async findByTimestamp(timestamp: number): Promise<UiMessage | undefined> {
        return this.messages.find((message) => message.ts === timestamp)
    }

    async findLastAsk(interactionId: string): Promise<UiMessage | undefined> {
        for (let index = this.messages.length - 1; index >= 0; index--) {
            const message = this.messages[index]
            if (message.type === "ask" && message.interactionId === interactionId) return message
        }
        return undefined
    }

    async close(): Promise<void> {}
}

async function openLegacySource(instanceRoot: string): Promise<LegacySource> {
    const legacy = await readLegacyUiMessages(instanceRoot)
    return new LegacySource(legacy?.messages ?? [])
}

/**
 * Read-only window over the chat history of one instance.
 *
 * Rows come from `messages.db` one page at a time, so a long history is never held
 * whole. The reader never writes: a task that still only has a legacy file is read
 * from that file and imported later by the task's own writer. A page refreshes
 * the stored count when the commit log moves.
 */
export class UIMessageWindowReader {
    private closed = false
    private tail?: { head: UiMessageCommitHead; page: UIMessageWindowPage }

    private constructor(private readonly source: WindowSource) {}

    /** Opening never creates the instance directory or `messages.db`; absent storage reads as empty. */
    static async open(layout: InstanceLayout): Promise<UIMessageWindowReader> {
        const rows = await openStoredUiMessageRows(layout.root)
        if (!rows) return new UIMessageWindowReader(await openLegacySource(layout.root))
        try {
            const count = await rows.count()
            if (count > 0) return new UIMessageWindowReader(new RowSource(rows, count))
            const legacy = await readLegacyUiMessages(layout.root)
            if (!legacy) return new UIMessageWindowReader(new RowSource(rows, 0))
            await rows.close()
            return new UIMessageWindowReader(new LegacySource(legacy.messages))
        } catch (error) {
            await rows.close().catch(() => undefined)
            throw error
        }
    }

    get count(): number {
        return this.source.count
    }

    /**
     * Whether page positions stay valid once the task's writer opens it. A
     * legacy history is renumbered by its import, so positions read here then
     * address other rows.
     */
    get canonicalIndexes(): boolean {
        return this.source.canonicalIndexes
    }

    /** Prefer the original task over hook output, retaining the first-row fallback for untitled histories. */
    async getTaskTitle(): Promise<UiMessage | undefined> {
        this.assertOpen()
        if (this.count === 0) return undefined
        return (await this.source.findFirstTask()) ?? (await this.source.read(0, 1))[0]
    }

    async getLatest(limit: number): Promise<UiMessage[]> {
        return (await this.readPage(-1, limit, undefined, true)).messages
    }

    /** Read without claiming a writer. Legacy rows are reconciled by the lock holder after import. */
    async *pendingCommands(ids: ReadonlySet<string>, signal: AbortSignal) {
        const source = this.source
        if (!(source instanceof RowSource)) return
        const count = await source.rows.count()
        for (let start = 0; start < count && !signal.aborted; start += 128) {
            const rows = await source.rows.pendingCommands(start, start + 128)
            const matches = rows.filter((row) => row.activityId !== null && ids.has(row.activityId))
            if (matches.length && !signal.aborted) yield matches
            if (start + 128 < count) await new Promise<void>((resolve) => setImmediate(resolve))
        }
    }

    invalidateTail(): void {
        this.tail = undefined
    }

    async getPage(referenceIndex: number, count: number, synthetic?: UiMessage): Promise<UIMessageWindowPage> {
        return this.readPage(referenceIndex, count, synthetic, false)
    }

    private async readPage(
        reference: number,
        count: number,
        synthetic: UiMessage | undefined,
        prime: boolean,
    ): Promise<UIMessageWindowPage> {
        this.assertOpen()
        const source = this.source
        const cached = this.tail
        this.tail = undefined
        const size = Math.max(0, Math.trunc(count))
        for (let attempt = 0; attempt < 3; attempt++) {
            const rows = source instanceof RowSource ? source.rows : undefined
            const head = await rows?.commitLog.head()
            const stable = head?.logId && cached?.head.logId === head.logId && cached.head.headSeq === head.headSeq
            const durable = stable ? cached.page.totalCount : rows ? await rows.count() : source.count
            const totalCount = durable + (synthetic ? 1 : 0)
            const startIndex =
                reference === -1 ? Math.max(0, totalCount - size) : Math.max(0, Math.min(Math.trunc(reference), totalCount))
            const end = Math.min(startIndex + size, durable)
            const hit =
                stable && startIndex >= cached.page.startIndex && end <= cached.page.startIndex + cached.page.messages.length
            const messages = hit
                ? cached.page.messages.slice(startIndex - cached.page.startIndex, end - cached.page.startIndex)
                : end > startIndex
                  ? await source.read(startIndex, end)
                  : []
            if (!hit && rows && head) {
                const after = await rows.commitLog.head()
                if (after.logId !== head.logId || after.headSeq !== head.headSeq) continue
            }
            this.assertOpen()
            if (source instanceof RowSource) source.count = durable
            if (prime && head?.logId && messages.length === end - startIndex) {
                this.tail = { head, page: { messages: messages.slice(), startIndex, totalCount: durable } }
            }
            if (synthetic && startIndex <= durable && startIndex + size > durable) messages.push(synthetic)
            return { messages, totalCount, startIndex }
        }
        // The Webview retries a missing window. Never return a torn pair of rows and attachments.
        return { messages: [], totalCount: this.count + (synthetic ? 1 : 0), startIndex: 0 }
    }

    /** One committed source row; legacy file/page positions are deliberately not accepted. */
    async getBySourceIndex(sourceIndex: number): Promise<UiMessage | undefined> {
        this.assertOpen()
        if (!Number.isSafeInteger(sourceIndex) || sourceIndex < 0 || sourceIndex >= this.count) return undefined
        return await this.source.getBySourceIndex(sourceIndex)
    }

    async getByTimestamp(timestamp: number): Promise<UiMessage | undefined> {
        this.assertOpen()
        return await this.source.findByTimestamp(timestamp)
    }

    /** Position of the durable row with `timestamp` in the window's sequence, or undefined when none has it. */
    async ordinalOfTimestamp(timestamp: number): Promise<number | undefined> {
        this.assertOpen()
        return await this.source.ordinalOfTimestamp(timestamp)
    }

    /**
     * The last ask row revealed for `interactionId`, wherever it sits in the history.
     *
     * An interaction stays answerable after later rows push its anchor out of the
     * latest window, so the anchor is looked up by identity rather than by page.
     */
    async getLastAsk(interactionId: string): Promise<UiMessage | undefined> {
        this.assertOpen()
        return await this.source.findLastAsk(interactionId)
    }

    async close(): Promise<void> {
        if (this.closed) return
        this.closed = true
        this.invalidateTail()
        await this.source.close()
    }

    private assertOpen(): void {
        if (this.closed) throw new Error("UIMessageWindowReader is closed")
    }
}

function normalizeRow(record: UiMessageRecord | undefined): UiMessage | undefined {
    return record ? { ...normalizeStoredCheckpointMessage(record.message), messageIndex: record.ordinal } : undefined
}
