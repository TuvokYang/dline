/** A ready async iterator may feed only microtasks, starving timers and host IPC. */
const STREAM_SLICE_MS = 8

/** One budget per consumer. Check before processing a chunk, then recheck cancellation. */
export class StreamBudget {
    private deadline = performance.now() + STREAM_SLICE_MS

    pause(): Promise<void> | undefined {
        if (performance.now() < this.deadline) return undefined
        return new Promise<void>((resolve) => {
            setImmediate(() => {
                this.deadline = performance.now() + STREAM_SLICE_MS
                resolve()
            })
        })
    }
}
