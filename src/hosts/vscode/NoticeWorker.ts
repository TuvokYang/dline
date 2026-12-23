import { Worker } from "node:worker_threads"
import { Logger } from "@shared/services/Logger"
import { z } from "zod"
import type { NoticeContent, ToastActivation } from "./ReviewToast"

const STARTUP_MS = 15_000
const SUBMIT_MS = 10_000
const STOP_MS = 3_000
const tag = z.string().regex(/^[a-f0-9]{16}$/)
const stage = z.enum(["load", "input", "identity", "display", "reply"])
const receipt = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("ready") }),
    z.object({ kind: z.literal("submitted"), tag }),
    z.object({
        kind: z.literal("activated"),
        tag,
        action: z.string(),
        text: z.string(),
        choice: z.string().optional(),
        replyMode: z.string().optional(),
    }),
    z.object({ kind: z.literal("dismissed"), tag }),
    z.object({ kind: z.literal("withdrawn"), tag }),
    z.object({ kind: z.literal("failed"), tag: tag.optional(), stage, code: z.number() }),
])

interface Channel {
    on(event: "message", listener: (event: unknown) => void): void
    once(event: "error" | "exit", listener: () => void): void
    postMessage(message: object): void
    terminate(): Promise<number>
}

export function notificationBinary(platform: NodeJS.Platform, arch: string): string | undefined {
    if (!["win32", "linux", "darwin"].includes(platform) || !["x64", "arm64"].includes(arch)) return
    return `dist/notifier/${platform}-${arch}/notifier.node`
}

export interface ToastPayload extends NoticeContent {
    readonly tag: string
    readonly deadline: number
    readonly basic: boolean
}

interface PendingToast {
    readonly payload: ToastPayload
    phase: "queued" | "sending" | "submitted"
    timer?: NodeJS.Timeout
    watchdog?: NodeJS.Timeout
    finish(activation?: ToastActivation, error?: Error): void
}

/** Native calls run off the extension thread. Never send task data before the module is ready. */
export class NoticeWorker {
    private worker?: Channel
    private ready = false
    private startup?: NodeJS.Timeout
    private readonly pending = new Map<string, PendingToast>()
    private disposed = false

    constructor(private readonly launch: () => Channel) {}

    static forModule(entry: string, binary: string, icon: string): NoticeWorker {
        return new NoticeWorker(() => new Worker(entry, { workerData: { binary, icon } }))
    }

    send = (payload: ToastPayload, signal: AbortSignal): Promise<ToastActivation | undefined> => {
        if (this.disposed || signal.aborted || payload.deadline <= Date.now()) return Promise.resolve(undefined)
        return new Promise((resolve, reject) => {
            if (this.pending.has(payload.tag)) throw new Error("Duplicate notice tag")
            // Only a failed startup or a stopped listener needs a replacement.
            if (!this.worker) this.start()
            const worker = this.worker
            if (!worker) throw new Error("Notification worker unavailable")
            const entry: PendingToast = {
                payload,
                phase: "queued",
                finish: (activation, error) => {
                    if (this.pending.get(payload.tag) !== entry) return
                    this.pending.delete(payload.tag)
                    clearTimeout(entry.timer)
                    clearTimeout(entry.watchdog)
                    signal.removeEventListener("abort", withdraw)
                    if (error) reject(error)
                    else resolve(activation)
                },
            }
            const withdraw = () => this.withdraw(worker, entry)
            this.pending.set(payload.tag, entry)
            signal.addEventListener("abort", withdraw, { once: true })
            entry.timer = setTimeout(withdraw, payload.deadline - Date.now()).unref()
            if (this.ready) this.post(worker, entry)
        })
    }

    start(): void {
        if (this.disposed || this.worker) return
        let worker: Channel
        try {
            worker = this.launch()
        } catch {
            Logger.warn("[Notifications] Could not start notification worker")
            return
        }
        this.worker = worker
        this.startup = setTimeout(() => this.stop(worker, "startup_timeout"), STARTUP_MS).unref()
        worker.once("error", () => this.stop(worker, "worker_error"))
        worker.once("exit", () => this.stop(worker, "worker_exit"))
        worker.on("message", (message) => {
            if (worker !== this.worker) return
            const result = receipt.safeParse(message)
            if (result.success) this.receive(worker, result.data)
            else this.stop(worker, "invalid_receipt")
        })
    }

    private post(worker: Channel, entry: PendingToast): void {
        if (entry.payload.deadline <= Date.now()) {
            entry.finish()
            return
        }
        entry.phase = "sending"
        entry.watchdog = setTimeout(() => {
            // A missing acknowledgement does not prove Show failed. Retire only this tag.
            Logger.warn("[Notifications] Notification submission not confirmed")
            this.withdraw(worker, entry)
            if (!this.pending.size) this.stop(worker)
        }, SUBMIT_MS).unref()
        this.write(worker, { kind: "show", ...entry.payload })
    }

    private withdraw(worker: Channel, entry: PendingToast): void {
        entry.finish()
        if (entry.phase !== "queued") this.write(worker, { kind: "withdraw", tag: entry.payload.tag })
    }

    private write(worker: Channel, message: object): void {
        if (worker !== this.worker) return
        try {
            worker.postMessage(message)
        } catch {
            this.stop(worker, "write_failed")
        }
    }

    private receive(worker: Channel, event: z.infer<typeof receipt>): void {
        if (event.kind === "ready") {
            if (this.ready) return
            clearTimeout(this.startup)
            this.ready = true
            for (const entry of this.pending.values()) this.post(worker, entry)
            return
        }
        if (event.kind === "failed") {
            Logger.warn(`[Notifications] Desktop notification failed at ${event.stage} (${event.code})`)
        }
        if (!event.tag) {
            this.stop(worker, "worker_failed")
            return
        }
        const entry = this.pending.get(event.tag)
        if (!entry || entry.phase === "queued") return
        if (event.kind === "submitted") {
            clearTimeout(entry.watchdog)
            entry.phase = "submitted"
            return
        }
        if (event.kind === "failed" && (entry.phase === "sending" || event.stage === "display")) {
            entry.finish(undefined, new Error("Desktop notification was not delivered"))
            return
        }
        if (entry.phase === "sending") {
            // Cancelled tags are already gone; an unsolicited pre-show withdrawal is a delivery failure.
            if (event.kind === "withdrawn") entry.finish(undefined, new Error("Notification withdrawn before display"))
            return
        }
        entry.finish(event.kind === "activated" ? event : undefined)
    }

    private stop(worker: Channel, reason?: string): void {
        if (worker !== this.worker) return
        this.worker = undefined
        this.ready = false
        clearTimeout(this.startup)
        if (reason) Logger.warn(`[Notifications] Worker stopped: ${reason}; pending=${this.pending.size}`)
        for (const entry of this.pending.values()) {
            // Only queued requests are known not to have reached the OS when the worker exits.
            const failed = reason && entry.phase === "queued"
            entry.finish(undefined, failed ? new Error("Notification interrupted") : undefined)
        }
        if (reason === "worker_exit") return
        const timer = setTimeout(() => void worker.terminate(), STOP_MS).unref()
        worker.once("exit", () => clearTimeout(timer))
        worker.postMessage({ kind: "shutdown" })
    }

    dispose(): void {
        this.disposed = true
        if (this.worker) this.stop(this.worker)
    }
}
