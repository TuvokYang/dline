import { ClineStorageMessage } from "@shared/messages/content"
import { normalizeLegacyConversation, requiresLegacyConversationMigration } from "@shared/messages/legacy-identity-migration"
import { fileExistsAtPath } from "@utils/fs"
import path from "path"
import type { BufferedUnifyStore } from "./backend/api/UnifyStore"
import { openBufferedJsonlStore } from "./backend/jsonl/JsonlUnifyStore"
import { ensureTaskDirectoryExists, GlobalFileNames, getSavedApiConversationHistory } from "./disk"

/** ClineStorageMessage with the timestamp required by the buffered projection. */
type IndexedApiMessage = ClineStorageMessage & { ts: number }

function requiresIndexedApiMigration(messages: readonly unknown[]): boolean {
    const seenTs = new Set<number>()
    return (
        requiresLegacyConversationMigration(messages) ||
        messages.some((message) => {
            const ts = (message as { ts?: unknown } | undefined)?.ts
            if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0 || seenTs.has(ts)) return true
            seenTs.add(ts)
            return false
        })
    )
}

function assignUniqueApiMessageTs(messages: readonly ClineStorageMessage[]): IndexedApiMessage[] {
    const usedTs = new Set<number>()
    let fallbackTs = Date.now()
    return messages.map((message) => {
        let ts = typeof message.ts === "number" && Number.isFinite(message.ts) && message.ts > 0 ? message.ts : fallbackTs
        while (usedTs.has(ts)) ts = Math.max(ts + 1, fallbackTs)
        usedTs.add(ts)
        fallbackTs = Math.max(fallbackTs, ts + 1)
        return { ...message, ts }
    })
}

function normalizeIndexedApiMessages(messages: readonly unknown[]): IndexedApiMessage[] {
    return assignUniqueApiMessageTs(normalizeLegacyConversation(messages))
}

/** Legacy history is an import source. Only explicit mutations need a JSONL writer. */
export class ApiConversation {
    private store?: BufferedUnifyStore<IndexedApiMessage>
    private opening?: Promise<BufferedUnifyStore<IndexedApiMessage>>
    private closed = false

    private constructor(
        private readonly taskId: string,
        private history: IndexedApiMessage[],
    ) {}

    static async open(taskId: string): Promise<ApiConversation> {
        const history = await getSavedApiConversationHistory(taskId)
        return new ApiConversation(taskId, assignUniqueApiMessageTs(history))
    }

    private writer(): Promise<BufferedUnifyStore<IndexedApiMessage>> {
        if (this.closed) throw new Error("API conversation is closed")
        this.opening ??= this.openWriter().catch((error) => {
            this.opening = undefined
            throw error
        })
        return this.opening
    }

    private async openWriter(): Promise<BufferedUnifyStore<IndexedApiMessage>> {
        const dir = await ensureTaskDirectoryExists(this.taskId)
        const filePath = path.join(dir, GlobalFileNames.apiConversationHistory)
        const seed = this.history.length > 0 && !(await fileExistsAtPath(filePath))
        const store = await openBufferedJsonlStore<IndexedApiMessage>(filePath, {
            schemaId: "api-conversation-message",
            ensureUniqueAppendTimestamp: true,
        })
        try {
            if (seed || requiresIndexedApiMigration(store.getAll())) {
                // Recheck under the store lock so a concurrent writer wins over the backup.
                await store.mutate((current) => {
                    if (seed && current.length === 0) return this.history
                    return requiresIndexedApiMigration(current) ? normalizeIndexedApiMessages(current) : current
                })
            }
        } catch (error) {
            await store.close()
            throw error
        }
        this.store = store
        this.history = []
        return store
    }

    // ── Read ──
    getAll(): ReadonlyArray<IndexedApiMessage> {
        return this.store?.getAll() ?? this.history
    }
    getByTs(ts: number): IndexedApiMessage | undefined {
        return this.store ? this.store.getByTimestamp(ts) : this.history.find((message) => message.ts === ts)
    }
    getAt(index: number): IndexedApiMessage | undefined {
        return this.getAll()[index]
    }
    findIndexByTs(ts: number): number {
        if (this.store) return this.store.findTimestampIndex(ts)
        // The buffered index returns the insertion point in timestamp order, not file order.
        return this.history.reduce((count, message) => (message.ts < ts ? count + 1 : count), 0)
    }
    get count(): number {
        return this.getAll().length
    }

    /**
     * Return the last (most recent) entry, or undefined if empty.
     * Useful for retrieving modelInfo from the most recent message.
     */
    getLast(): IndexedApiMessage | undefined {
        const all = this.getAll()
        return all.length > 0 ? all[all.length - 1] : undefined
    }

    // ── Write ──

    /**
     * Append a message with automatic ts assignment.
     * If the message lacks a ts, it is assigned Date.now().
     */
    async addMessage(msg: ClineStorageMessage): Promise<void> {
        const ts = msg.ts === undefined || msg.ts === null ? Date.now() : msg.ts
        await (await this.writer()).append({ ...msg, ts } as IndexedApiMessage)
    }

    /**
     * Truncate the store, keeping only entries with ts < beforeTs.
     */
    async truncate(beforeTs: number): Promise<void> {
        await (await this.writer()).truncateBeforeTimestamp(beforeTs)
    }

    /**
     * Truncate by virtual row count.  Keeps the first `count` rows.
     */
    async truncateByLineNum(count: number): Promise<void> {
        await (await this.writer()).truncateAt(count)
    }

    /**
     * Clear all entries.
     */
    async clear(): Promise<void> {
        await (await this.writer()).clear()
    }

    /** Force flush any pending dirty data to disk (cross-process safe). */
    async flush(): Promise<void> {
        await (await this.opening)?.flush()
    }

    /**
     * ⚠️ DANGEROUS: Overwrite all messages via a cross-process transaction.
     * Auto-assigns ts for entries that lack it.
     * Prefer incremental operations (addMessage/truncate) when possible.
     */
    async overwrite(messages: ClineStorageMessage[]): Promise<void> {
        await (await this.writer()).replaceAll(assignUniqueApiMessageTs(messages))
    }

    /**
     * Insert a message at the given position.
     */
    async insertAt(index: number, msg: ClineStorageMessage): Promise<void> {
        if (msg.ts === undefined || msg.ts === null) {
            ;(msg as unknown as Record<string, unknown>).ts = Date.now()
        }
        await (await this.writer()).insertAt(index, msg as IndexedApiMessage)
    }

    /**
     * Update a message at the given position.
     */
    async updateAt(index: number, msg: ClineStorageMessage): Promise<void> {
        if (msg.ts === undefined || msg.ts === null) {
            ;(msg as unknown as Record<string, unknown>).ts = Date.now()
        }
        await (await this.writer()).stageUpdateAt(index, msg as IndexedApiMessage)
    }

    /**
     * Delete a message at the given position.
     */
    async deleteAt(index: number): Promise<void> {
        await (await this.writer()).removeAt(index)
    }

    /** Stop accepting messages and wait until all pending data is durable. */
    async close(): Promise<void> {
        this.closed = true
        await (await this.opening)?.close()
    }
}
