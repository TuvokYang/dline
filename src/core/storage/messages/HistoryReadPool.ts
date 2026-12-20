import { Worker } from "node:worker_threads"
import { Logger } from "@/shared/services/Logger"
import type { UiMessageCommitHead } from "./UiMessageRowStore"
import type { UiMessageRecord } from "./UiMessageRows"

// Limit CPU and heap use across all controllers. Overflow uses the yielding local reader.
const MAX_READERS = 3
const IDLE_MS = 30_000
const READ_TIMEOUT_MS = 30_000

export interface HistoryRead {
    location: string
    head: UiMessageCommitHead
}

export type HistoryReply =
    | { kind: "page"; records: UiMessageRecord[] }
    | { kind: "done"; count: number }
    | { kind: "changed" | "failed" }

/** Each worker serves one read at a time and holds no database handle between requests. */
export class HistoryReadPool {
    private readonly workers = new Set<Worker>()
    private readonly idle = new Map<Worker, NodeJS.Timeout>()
    private closed = false

    constructor(private readonly workerPath: string) {}

    async read(request: HistoryRead): Promise<UiMessageRecord[] | undefined> {
        if (this.closed) return undefined
        const worker = this.acquire()
        if (!worker) return undefined
        const records: UiMessageRecord[] = []
        return new Promise((resolve) => {
            // Never fall back while a failed worker might still have the file open.
            const stop = () => this.retire(worker)
            const timeout = setTimeout(stop, READ_TIMEOUT_MS)
            const finish = (result?: UiMessageRecord[]) => {
                clearTimeout(timeout)
                worker.off("message", receive)
                worker.off("exit", exited)
                if (this.workers.has(worker)) {
                    worker.unref()
                    this.idle.set(worker, setTimeout(stop, IDLE_MS).unref())
                }
                resolve(result)
            }
            const exited = () => finish()
            const receive = (reply: HistoryReply) => {
                if (reply.kind === "page") {
                    records.push(...reply.records)
                    return
                }
                if (reply.kind === "failed") Logger.debug("[History] Read-only snapshot unavailable; reading locally")
                finish(reply.kind === "done" && records.length === reply.count ? records : undefined)
            }
            worker.once("exit", exited)
            worker.on("message", receive)
            try {
                worker.postMessage(request)
            } catch {
                stop()
            }
        })
    }

    private acquire(): Worker | undefined {
        const available = this.idle.keys().next().value
        if (available) {
            clearTimeout(this.idle.get(available))
            this.idle.delete(available)
            available.ref()
            return available
        }
        if (this.workers.size >= MAX_READERS) return undefined
        try {
            const worker = new Worker(this.workerPath, { execArgv: [], env: {} })
            this.workers.add(worker)
            worker.on("error", () => {
                Logger.warn("[History] Reader worker failed; reverting to local reads")
                this.retire(worker)
            })
            worker.once("exit", () => this.forget(worker))
            return worker
        } catch {
            Logger.warn("[History] Reader worker unavailable; reverting to local reads")
            return undefined
        }
    }

    private forget(worker: Worker): void {
        clearTimeout(this.idle.get(worker))
        this.idle.delete(worker)
        this.workers.delete(worker)
    }

    private retire(worker: Worker): void {
        this.forget(worker)
        void worker.terminate()
    }

    dispose(): void {
        this.closed = true
        for (const worker of this.workers) this.retire(worker)
    }
}
