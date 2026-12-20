import type { ApiProviderStreamChunk } from "@/core/api/transform/stream"

/** Buffer attempt-local accounting and native tools until EOF or a hosted tool commits the attempt. */
function isAttemptCommitChunk(
    chunk: ApiProviderStreamChunk,
): chunk is Extract<ApiProviderStreamChunk, { type: "usage" | "tool_calls" }> {
    return chunk.type === "usage" || chunk.type === "tool_calls"
}

/**
 * Forward draft text and reasoning immediately, but keep native tools and usage
 * tied to the attempt until it settles. A hosted tool can already have run on
 * the provider, so from its first event the attempt cannot be replayed.
 *
 * The iterator is owned here, so this generator must close it on every exit: the
 * decorated stream above it commits accumulated Provider usage in its own
 * `finally`, and a generator that is abandoned without `return()` never runs it.
 * Delegation is guarded so the delegated range is not closed twice.
 */
export async function* forwardProviderAttempt(
    iterator: AsyncIterator<ApiProviderStreamChunk>,
): AsyncGenerator<ApiProviderStreamChunk> {
    const bufferedCommitChunks: Array<Extract<ApiProviderStreamChunk, { type: "usage" | "tool_calls" }>> = []
    let delegated = false
    try {
        while (true) {
            const nextChunk = await iterator.next()
            if (nextChunk.done) {
                for (const bufferedChunk of bufferedCommitChunks) yield bufferedChunk
                return
            }
            if (isAttemptCommitChunk(nextChunk.value)) {
                bufferedCommitChunks.push(nextChunk.value)
                continue
            }
            if (nextChunk.value.type !== "server_tool") {
                yield nextChunk.value
                continue
            }

            for (const bufferedChunk of bufferedCommitChunks) yield bufferedChunk
            yield nextChunk.value
            delegated = true
            yield* { [Symbol.asyncIterator]: () => iterator }
            return
        }
    } finally {
        // `yield*` closes the iterator it delegates to; the ranges before it do not.
        if (!delegated) await closeQuietly(iterator)
    }
}

/**
 * Close an iterator this generator owns.
 *
 * The closing step is the only thing that runs the Provider wrapper's own
 * `finally`, which is where an interrupted send commits its usage. A stream that
 * fails to close must not replace the failure that already ended the run.
 */
async function closeQuietly(iterator: AsyncIterator<ApiProviderStreamChunk>): Promise<void> {
    try {
        await iterator.return?.(undefined)
    } catch {
        // Closing is best effort: the run has already ended for another reason.
    }
}
