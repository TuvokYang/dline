/**
 * Liveness guard for a provider stream.
 *
 * A transport can stay open while its provider stops producing: an SDK over
 * fetch only notices a silent socket after its own body timeout, and a socket
 * that keeps receiving keep-alive bytes never times out at all. Recovery is
 * error-driven, so a stream that never throws is never sent again. This guard
 * turns silence into a failure the caller can retry.
 */

/** How long a provider stream may stay silent before it is treated as stalled. */
export const DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS = 120

/**
 * Resolve a configured timeout while preserving compatibility with settings
 * written before it existed.
 *
 * @param value Configured timeout in seconds.
 * @returns A positive integer timeout in seconds.
 */
export function normalizeStreamIdleTimeoutSeconds(value: number | undefined): number {
    if (!Number.isSafeInteger(value) || value === undefined || value <= 0) {
        return DEFAULT_STREAM_IDLE_TIMEOUT_SECONDS
    }
    return value
}

/** Resolve the watchdog window in milliseconds from a configured second count. */
export function resolveStreamIdleTimeoutMs(value: number | undefined): number {
    return normalizeStreamIdleTimeoutSeconds(value) * 1_000
}

export class StreamIdleTimeoutError extends Error {
    readonly code = "stream_idle_timeout"

    constructor(readonly timeoutMs: number) {
        super(`Provider stream produced nothing for ${Math.ceil(timeoutMs / 1_000)} seconds`)
        this.name = "StreamIdleTimeoutError"
    }
}

export interface StreamIdleWatchdogOptions {
    /** How long the source may stay silent before it is treated as stalled. */
    readonly idleTimeoutMs: number
    /** Stop the transport, so a stalled request does not keep its socket open. */
    readonly abort: () => void
    /**
     * Optional transport-level liveness subscription for multi-step setup phases
     * (such as sequential context upload batches) that make observable progress
     * before the first model output chunk arrives.
     */
    readonly subscribeActivity?: (reset: () => void) => () => void
}

/**
 * The pending pull's result, or a rejection as soon as the window elapses.
 *
 * The losing pull is observed here, so a transport that only reports the abort
 * later never surfaces as an unhandled rejection.
 */
function nextWithinIdleWindow<T>(
    pending: Promise<IteratorResult<T>>,
    options: StreamIdleWatchdogOptions,
): Promise<IteratorResult<T>> {
    return new Promise<IteratorResult<T>>((resolve, reject) => {
        let settled = false
        let timer: ReturnType<typeof setTimeout> | undefined
        let unsubscribeActivity: (() => void) | undefined

        const cleanup = () => {
            if (timer !== undefined) {
                clearTimeout(timer)
                timer = undefined
            }
            unsubscribeActivity?.()
            unsubscribeActivity = undefined
        }

        const armTimer = () => {
            if (settled) return
            if (timer !== undefined) clearTimeout(timer)
            timer = setTimeout(() => {
                if (settled) return
                settled = true
                cleanup()
                pending.catch(() => undefined)
                try {
                    options.abort()
                } catch {
                    // The stall is the failure the caller acts on; a transport that refuses to stop does not change it.
                }
                reject(new StreamIdleTimeoutError(options.idleTimeoutMs))
            }, options.idleTimeoutMs)
        }

        armTimer()
        unsubscribeActivity = options.subscribeActivity?.(armTimer)
        pending.then(
            (result) => {
                if (settled) return
                settled = true
                cleanup()
                resolve(result)
            },
            (error: unknown) => {
                if (settled) return
                settled = true
                cleanup()
                reject(error)
            },
        )
    })
}

/**
 * Yield `source` until it stalls, then abort it and fail with `StreamIdleTimeoutError`.
 *
 * Every element resets the window, so lifecycle events and usage-only chunks
 * keep a long-running request alive. A pull that is still in flight when the
 * guard ends is abandoned rather than awaited, so a transport that cannot
 * abort a pending read cannot hold its caller.
 */
export async function* withStreamIdleWatchdog<T>(
    source: AsyncIterable<T>,
    options: StreamIdleWatchdogOptions,
): AsyncGenerator<T> {
    const iterator = source[Symbol.asyncIterator]()
    let inFlight: Promise<IteratorResult<T>> | undefined
    try {
        for (;;) {
            inFlight = iterator.next()
            const result = await nextWithinIdleWindow(inFlight, options)
            inFlight = undefined
            if (result.done) return
            yield result.value
        }
    } finally {
        if (inFlight) {
            // Closing a source whose read is pending would call `next()` and `return()` concurrently, so the
            // abandoned read is only observed here. This block must not return: the failure that ended the
            // guard has to keep propagating, or a stalled stream would look like a completed one.
            inFlight.catch(() => undefined)
        } else {
            try {
                await iterator.return?.(undefined)
            } catch {
                // The attempt already ended; its cleanup error carries no new information.
            }
        }
    }
}
