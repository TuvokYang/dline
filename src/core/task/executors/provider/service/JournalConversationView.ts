import type { ClineStorageMessage } from "@shared/messages/content"
import type { ConversationHistoryReader } from "../../../conversation/ConversationHistoryReader"
import type { ConversationJournal, JournalEntry, JournalWatermark } from "../../../stores"
import type { MaterializedPayload, ProviderJournalMessageMaterializer } from "./ProviderJournalMessageMaterializer"
import { repairProviderPairing } from "./ProviderPairingRepair"

/** One visible journal entry together with what it contributes to the provider conversation. */
export interface ConversationViewEntry extends MaterializedPayload {
    readonly entry: JournalEntry & { readonly payloadRef: string }
}

type PayloadEntry = JournalEntry & { readonly payloadRef: string }

function hasPayload(entry: JournalEntry): entry is PayloadEntry {
    return entry.payloadRef !== undefined
}

/**
 * The provider conversation of one task, held in memory.
 *
 * A journal payload never changes once written: payloads are addressed by
 * content and the journal only appends. Each payload is therefore rendered
 * once and reused by every later round. Rendering again per round read the
 * whole history back from `journal.db` and re-read attached files, which cost
 * O(history) I/O per request and let an edited attachment silently rewrite a
 * prefix the provider had already cached.
 *
 * A position fixes the conversation: the projection through a watermark never
 * changes, so a draft that records only its position replays byte-identical
 * messages on retry or recovery.
 *
 * Messages are shared between rounds; callers must treat them as immutable.
 */
export class JournalConversationView implements ConversationHistoryReader {
    private readonly rendered = new Map<string, Promise<MaterializedPayload>>()
    private readonly entrySnapshots = new Map<number, Promise<ConversationViewEntry[]>>()
    private readonly messageSnapshots = new Map<number, Promise<ClineStorageMessage[]>>()
    private readonly providerSnapshots = new Map<number, Promise<ClineStorageMessage[]>>()
    private latestSize = 0
    /** Journal position `latestSize` was counted at; -1 before the first count. */
    private countedThrough = -1

    constructor(
        private readonly journal: ConversationJournal,
        private readonly materializer: ProviderJournalMessageMaterializer,
    ) {}

    /**
     * Visible entries through `through`, or through the latest committed entry.
     *
     * Reading the latest position also forgets renders that left the view, such
     * as a span a summary replaced; an older position renders them again on demand.
     */
    async entries(through?: JournalWatermark): Promise<ConversationViewEntry[]> {
        const seq = through?.seq ?? this.journal.watermark().seq
        return this.cached(this.entrySnapshots, seq, async () => {
            const projection = await this.journal.project(through)
            const visible = projection.visibleMessages.filter(hasPayload)
            const entries: ConversationViewEntry[] = []
            // Fetch only cold immutable references. Keep attachment expansion and replay in journal order.
            let yieldedAt = performance.now()
            for (let start = 0; start < visible.length; start += 64) {
                const batch = visible.slice(start, start + 64)
                const missing = new Set(batch.map((entry) => entry.payloadRef).filter((ref) => !this.rendered.has(ref)))
                const bytes = missing.size > 1 ? await this.materializer.prefetch?.([...missing]) : undefined
                let size = 0
                for (const entry of batch) {
                    const value = bytes?.get(entry.payloadRef)
                    size += value?.byteLength ?? 0
                    entries.push({ entry, ...(await this.render(entry.payloadRef, value)) })
                    if (size >= 262144 || performance.now() - yieldedAt >= 4 || entries.length % 192 === 0) {
                        await new Promise<void>((resolve) => setImmediate(resolve))
                        yieldedAt = performance.now()
                        size = 0
                    }
                }
            }
            const superseded = new Set(entries.flatMap((item) => [...(item.supersededPayloadRefs ?? [])]))
            const canonical = entries.filter((item) => !superseded.has(item.entry.payloadRef))
            if (this.isLatest(projection.through)) {
                this.retainOnly(canonical.map((item) => item.entry))
                this.latestSize = canonical.reduce((count, item) => count + item.messages.length, 0)
                this.countedThrough = projection.through.seq
            }
            return canonical
        })
    }

    /**
     * The earliest journal position whose conversation holds at least `keep` messages.
     *
     * A chat row records how long the conversation was when it was written, so
     * the position it belongs to is the first one that had grown that long. The
     * search replays history rather than reading the current view: a summary
     * that landed later replaced earlier entries, and cutting the current view
     * would undo that compaction instead of returning to the row's moment.
     * Undefined when the conversation never grew that long.
     */
    async positionKeeping(keep: number): Promise<JournalWatermark | undefined> {
        const tail = this.journal.watermark().seq
        for (let seq = 1; seq <= tail; seq++) {
            const through = { seq }
            const count = (await this.entries(through)).reduce((total, item) => total + item.messages.length, 0)
            if (count >= keep) return through
        }
        return undefined
    }

    /** Locate a row's rendered input, not a suppressed intake or an unrelated system message. */
    async inputPositionAfter(position: JournalWatermark, through?: JournalWatermark): Promise<JournalWatermark | undefined> {
        for (const item of await this.entries(through)) {
            if (item.entry.watermark.seq <= position.seq || item.messages.length === 0) continue
            if (item.kind === "round_material_input" || item.entry.source === "intake" || item.entry.source === "dialog") {
                return item.entry.watermark
            }
            // A frozen notice or an answering result can precede the same input.
            // Environment, provider, and other system prose belong to another boundary.
            if (item.kind === "round_notice" || item.entry.source === "tool") continue
            return undefined
        }
        return undefined
    }

    /** The provider messages through `through`, in journal order. */
    async messages(through?: JournalWatermark): Promise<ClineStorageMessage[]> {
        const seq = through?.seq ?? this.journal.watermark().seq
        return this.cached(this.messageSnapshots, seq, async () =>
            (await this.entries(through)).flatMap((item) => [...item.messages]),
        )
    }

    /**
     * Messages ready for a provider request.
     *
     * Legacy JSONL imports can contain a tool_use whose terminal result was never
     * persisted. Keep the canonical journal immutable, but repair that projection
     * before sizing or sending it so both paths see the same valid conversation.
     */
    async providerMessages(through?: JournalWatermark): Promise<ClineStorageMessage[]> {
        const seq = through?.seq ?? this.journal.watermark().seq
        return this.cached(this.providerSnapshots, seq, async () => repairProviderPairing(await this.messages(through)))
    }

    read(): Promise<ClineStorageMessage[]> {
        return this.messages()
    }

    async count(): Promise<number> {
        if (this.countedThrough !== this.journal.watermark().seq) await this.entries()
        return this.latestSize
    }

    size(): number {
        return this.latestSize
    }

    position(): number {
        return this.journal.watermark().seq
    }

    private cached<T>(cache: Map<number, Promise<T>>, seq: number, create: () => Promise<T>): Promise<T> {
        const existing = cache.get(seq)
        if (existing) return existing
        const pending = create()
        cache.set(seq, pending)
        pending.catch(() => {
            if (cache.get(seq) === pending) cache.delete(seq)
        })
        while (cache.size > 16) cache.delete(cache.keys().next().value!)
        return pending
    }

    private render(payloadRef: string, bytes?: Uint8Array): Promise<MaterializedPayload> {
        const cached = this.rendered.get(payloadRef)
        if (cached) return cached
        const pending = this.materializer.materializeEntry(payloadRef, bytes)
        this.rendered.set(payloadRef, pending)
        // A failed render is not remembered, so a transient read error does not stick.
        pending.catch(() => {
            if (this.rendered.get(payloadRef) === pending) this.rendered.delete(payloadRef)
        })
        return pending
    }

    private isLatest(through: JournalWatermark): boolean {
        return through.seq >= this.journal.watermark().seq
    }

    private retainOnly(visible: readonly PayloadEntry[]): void {
        const kept = new Set(visible.map((entry) => entry.payloadRef))
        for (const payloadRef of this.rendered.keys()) {
            if (!kept.has(payloadRef)) this.rendered.delete(payloadRef)
        }
    }
}
