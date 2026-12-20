import { type TaskEvent, type TaskState, transition } from "../kernel"
import type { CommitPipeline } from "./CommitPipeline"
import type { EventSubmissionResult, RuntimeRejection } from "./contracts"
import type { DurableCommandOutbox } from "./DurableCommandOutbox"
import { type Deferred, deferred } from "./deferred"

interface QueuedEvent {
    readonly event: TaskEvent
    readonly result: Deferred<EventSubmissionResult>
}

export class EventLoop {
    private readonly queue: QueuedEvent[] = []
    private drainDone?: Deferred<void>

    constructor(
        private state: TaskState,
        private readonly commits: CommitPipeline,
        private readonly outbox: DurableCommandOutbox,
        private readonly awayTimeoutMs?: number,
        private readonly refusal?: (event: TaskEvent) => RuntimeRejection | undefined,
    ) {}

    getState(): Readonly<TaskState> {
        return this.state
    }

    submit(event: TaskEvent): Promise<EventSubmissionResult> {
        const result = deferred<EventSubmissionResult>()
        this.queue.push({ event, result })
        if (!this.drainDone) void this.drain()
        return result.promise
    }

    async whenIdle(): Promise<void> {
        while (this.drainDone) await this.drainDone.promise
    }

    private async drain(): Promise<void> {
        const done = deferred<void>()
        this.drainDone = done
        try {
            while (this.queue.length > 0) {
                const queued = this.queue.shift()!
                try {
                    const refused = this.refusal?.(queued.event)
                    if (refused) {
                        queued.result.resolve(refused)
                        continue
                    }
                    const reduced = transition(this.state, queued.event, this.awayTimeoutMs)
                    if (reduced.kind === "rejected") {
                        queued.result.resolve(reduced)
                        continue
                    }
                    const persistable = this.outbox.persistableAfter(reduced.commands)
                    const provisional =
                        queued.event.type === "input_queue.enqueued" || queued.event.type === "input_queue.edit_committed"
                    const receipt = provisional
                        ? await this.commits.commitInput({ state: reduced.state, outbox: persistable }, () => {
                              this.state = reduced.state
                          })
                        : this.commits.commit(reduced.state, persistable)
                    if (!receipt) {
                        queued.result.resolve({
                            kind: "rejected",
                            reason: "persist_failed",
                            state: this.state,
                            diagnostic: { code: "persist_failed", message: "Could not persist the queued input" },
                        })
                        continue
                    }
                    if (!provisional) this.state = reduced.state
                    this.outbox.enqueue(reduced.commands, receipt)
                    queued.result.resolve({ kind: "accepted", state: reduced.state, commands: reduced.commands, receipt })
                } catch (error) {
                    queued.result.reject(error)
                }
            }
        } finally {
            this.drainDone = undefined
            done.resolve()
        }
    }
}
