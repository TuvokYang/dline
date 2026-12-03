import type { JournalWatermark } from "../../kernel"
import type { ConversationJournal } from "../../stores"

/** Durable record of a reply the runtime stopped for repeating itself. */
const STOPPED_GENERATION_OPERATION = "provider.generation_loop:"

/**
 * Journal position of the newest stopped reply the conversation still shows.
 *
 * A stop commits before its kernel event, so a crash in between leaves the record
 * durable with nothing in the snapshot that names it, and the resumed task would
 * never tell the model what was stopped. The projection answers what the
 * conversation still shows, so a stop a rewind undid has no position here and
 * owes no correction.
 *
 * Called once per restore, inside the task writer's drained restore barrier. The
 * snapshot may already record an earlier stop, so the caller reads this on every
 * reopen and hydrate keeps the later position; an ordinary round never pays for it.
 */
export async function visibleStoppedReplyAt(journal: ConversationJournal): Promise<JournalWatermark | undefined> {
    const projection = await journal.project()
    const stops = projection.visibleMessages.filter(
        (entry) => entry.source === "provider" && entry.operationId.startsWith(STOPPED_GENERATION_OPERATION),
    )
    return stops.at(-1)?.watermark
}
