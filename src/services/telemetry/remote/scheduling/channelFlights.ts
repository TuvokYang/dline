/**
 * Scheduling boundaries shared by the production OTLP channels.
 *
 * Logs, Metrics and Traces have separate outboxes, pacing and workers
 * (TADR §2.4), so their scheduling must be separate too: one channel that
 * waits on the service, hangs, or throws may neither hold a sibling inside the
 * same round nor hold that sibling's next round. These helpers make that
 * boundary explicit instead of leaving it in the shape of one `await` chain.
 */

/** One channel that failed, named so the cause stays attributable after the round. */
export interface SignalChannelFailure {
    readonly channel: string
    readonly error: unknown
}

/** One unit of channel work; nothing here depends on another entry's result. */
export interface ChannelWork {
    readonly channel: string
    readonly work: () => Promise<void>
}

/** Every real failure of one round, named by channel; callers report it instead of a synthetic success. */
export class SignalChannelError extends Error {
    readonly failures: readonly SignalChannelFailure[]

    constructor(failures: readonly SignalChannelFailure[]) {
        super(
            `telemetry signal channels failed: ${failures.map(({ channel, error }) => `${channel}: ${describe(error)}`).join("; ")}`,
        )
        this.name = "SignalChannelError"
        this.failures = failures
    }
}

/**
 * Per-channel single flight: one run per channel at a time, and a concurrent
 * request for the same channel joins that run instead of starting a second one.
 * A synchronous throw becomes that channel's rejection inside the tracked
 * promise, so it can never escape the caller's boundary and take siblings with it.
 */
export class ChannelFlights {
    private readonly flights = new Map<string, Promise<unknown>>()

    run<T>(channel: string, work: () => Promise<T>): Promise<T> {
        const flight = this.flights.get(channel)
        if (flight) return flight as Promise<T>
        const tracked = Promise.resolve()
            .then(work)
            .finally(() => {
                if (this.flights.get(channel) === tracked) this.flights.delete(channel)
            })
        this.flights.set(channel, tracked)
        return tracked
    }

    /** Whether this channel currently has a run in flight. */
    isRunning(channel: string): boolean {
        return this.flights.has(channel)
    }

    /**
     * Wait for what is already in flight without starting anything. A stop calls
     * this after aborting, so the drain is bounded by work that settles as
     * cancelled rather than by a channel that never answers. Never rejects.
     */
    async settle(): Promise<void> {
        const running = [...this.flights.values()]
        if (running.length === 0) return
        await Promise.all(running.map((flight) => flight.then(noop, noop)))
    }
}

/**
 * Run every entry to completion, each isolated from the others, and return only
 * the channels that really failed. This is the honest form of `Promise.allSettled`
 * for channels: failures are collected for the caller to report, never dropped.
 */
export async function collectChannelFailures(works: readonly ChannelWork[]): Promise<SignalChannelFailure[]> {
    const settled = await Promise.allSettled(works.map((entry) => Promise.resolve().then(entry.work)))
    const failures: SignalChannelFailure[] = []
    settled.forEach((result, index) => {
        if (result.status === "rejected") failures.push({ channel: works[index].channel, error: result.reason })
    })
    return failures
}

/** The same isolation, but a round with any real failure ends as an error naming its channels. */
export async function settleChannels(works: readonly ChannelWork[]): Promise<void> {
    const failures = await collectChannelFailures(works)
    if (failures.length > 0) throw new SignalChannelError(failures)
}

function noop(): void {}

function describe(error: unknown): string {
    return error instanceof Error ? error.message : String(error)
}
