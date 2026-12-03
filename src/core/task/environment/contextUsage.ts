import { readContextTokens } from "@core/context/context-management/context-pressure"
import type { UiMessage } from "@shared/ExtensionMessage"

/**
 * Read the newest context occupancy the conversation reports.
 *
 * This returns what the environment's former
 * `combineCommandSequences` → `combineApiRequests` → "newest positive
 * `api_req_started`" pipeline returned, without building either combined array:
 *
 * - the command transform only drops or re-points rows, and it leaves `text`
 *   alone, so the row at an index is answered by lookup instead of by rebuilding
 *   the array;
 * - pairing skips every request that arrives while an earlier one still waits for
 *   its `api_req_finished`, so one left-to-right greedy walk finds each pair. The
 *   walk is required: which rows pair depends on the whole history, so a reverse
 *   scan alone would pair an interleaved request with the wrong finish;
 * - a timestamp is described by the *first* pair recorded for it, and every `say`
 *   request row carrying that timestamp repeats that pair. An `ask` request row
 *   was never rewritten, so it keeps its own payload even when its timestamp is
 *   paired, yet it still competes as the newest request;
 * - both sides of every pair are parsed, exactly as the pipeline did, so a
 *   malformed payload still fails the read even when a newer request supersedes
 *   it. Reading fewer payloads would change which conversations fail.
 *
 * The saving is allocation, not parsing: no combined message array, no combined
 * request array, no merged row objects. Each pair side is parsed once.
 *
 * @param clineMessages The conversation in chronological order.
 * @returns Context occupancy of the newest request that reported a positive amount.
 */
export function readLatestContextTokens(clineMessages: readonly UiMessage[]): number {
    // The section describes the conversation, which starts after the task row.
    const first = 1
    if (clineMessages.length <= first) return 0
    const lastCommandRow = indexLastCommandRows(clineMessages, first)
    const mergedTextByTs = mergeApiRequestPairs(clineMessages, first, lastCommandRow)

    for (let index = clineMessages.length - 1; index >= first; index--) {
        const request = effectiveRow(clineMessages, index, lastCommandRow)
        if (request?.say !== "api_req_started") continue
        // Only `say` rows were rewritten by the merge; an `ask` row kept its own
        // payload, and the final scan never filtered on type.
        const text = request.type === "say" ? (mergedTextByTs.get(request.ts) ?? request.text) : request.text
        const used = readContextTokens(text)
        if (used > 0) return used
    }
    return 0
}

/**
 * Resolve the last `command` row of every timestamp.
 *
 * The command transform replaces each command row by the last command row sharing
 * its timestamp, so the last such row's payload is what every earlier row of that
 * timestamp now reads. Command output text is not needed: combining output writes
 * it into `commandOutput` and leaves `text` untouched, and the reader only reads
 * `text`.
 */
function indexLastCommandRows(messages: readonly UiMessage[], first: number): Map<number, number> {
    const lastCommandRow = new Map<number, number>()
    for (let index = messages.length - 1; index >= first; index--) {
        const message = messages[index]!
        if (message.ask !== "command" && message.say !== "command") continue
        if (!lastCommandRow.has(message.ts)) lastCommandRow.set(message.ts, index)
    }
    return lastCommandRow
}

/**
 * Read the row the command transform leaves at an index.
 *
 * A `command_output` row is merged into its command and then dropped; a `command`
 * row is replaced by the last command row of its timestamp, which is how a plain
 * command row can take the place of a request row that shared its timestamp.
 * Every other row survives unchanged.
 */
function effectiveRow(
    messages: readonly UiMessage[],
    index: number,
    lastCommandRow: ReadonlyMap<number, number>,
): UiMessage | undefined {
    const message = messages[index]!
    if (message.ask === "command_output" || message.say === "command_output") return undefined
    if (message.ask !== "command" && message.say !== "command") return message
    const replacement = lastCommandRow.get(message.ts)
    return replacement === undefined ? message : messages[replacement]
}

/**
 * Record the first request/finish pair of every timestamp.
 *
 * A request pairs with the first `api_req_finished` after it and the pair consumes
 * that row, so a request arriving in between is never paired. Only the first pair
 * of a timestamp is kept, because the output pass reuses it for every `say`
 * request row carrying that timestamp.
 */
function mergeApiRequestPairs(
    messages: readonly UiMessage[],
    first: number,
    lastCommandRow: ReadonlyMap<number, number>,
): Map<number, string> {
    const mergedTextByTs = new Map<number, string>()
    let pendingStarted = -1
    for (let index = first; index < messages.length; index++) {
        const row = effectiveRow(messages, index, lastCommandRow)
        if (row?.type !== "say") continue
        if (row.say === "api_req_started") {
            // A waiting request keeps the next finish for itself; a request that
            // arrives in between stays unpaired, exactly as the pipeline leaves it.
            if (pendingStarted === -1) pendingStarted = index
            continue
        }
        if (row.say !== "api_req_finished" || pendingStarted === -1) continue
        const started = effectiveRow(messages, pendingStarted, lastCommandRow)
        // Both sides are parsed for every pair, including pairs a newer request
        // supersedes: the pipeline never skipped them.
        const merged = JSON.stringify({ ...parsePayload(started?.text), ...parsePayload(row.text) })
        const requestTs = messages[pendingStarted]!.ts
        if (!mergedTextByTs.has(requestTs)) mergedTextByTs.set(requestTs, merged)
        pendingStarted = -1
    }
    return mergedTextByTs
}

/** Parse one side of a pair; spreading mirrors the pipeline for a non-object body. */
function parsePayload(text: string | undefined): Record<string, unknown> {
    return { ...(JSON.parse(text || "{}") as Record<string, unknown>) }
}
