import { spawn } from "node:child_process"
import { dirname } from "node:path"
import { createInterface } from "node:readline"
import type { DesktopReviews } from "@integrations/notifications/WindowNotices"
import {
    TaskNoticeRequest_Action as Action,
    type TaskNotice,
    type TaskNoticeRequest,
    type TaskNoticeResult,
} from "@shared/proto/dline/ui"
import { Logger } from "@shared/services/Logger"
import { z } from "zod"
import { WINDOWS_POWERSHELL_LEGACY_PATH } from "@/utils/shell"
import { reviewToast, type ToastActivation, toastRequest } from "./ReviewToast"

const LIFETIME_MS = 15 * 60_000
const STARTUP_MS = 15_000
const STOP_MS = 2_000
const receipt = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("submitted") }),
    z.object({ kind: z.literal("stored") }),
    z.object({
        kind: z.literal("activated"),
        action: z.string(),
        text: z.string(),
        choice: z.string().optional(),
        replyMode: z.string().optional(),
    }),
    z.object({ kind: z.literal("dismissed") }),
    z.object({ kind: z.literal("withdrawn") }),
    z.object({ kind: z.literal("failed"), stage: z.string().regex(/^[a-z]+$/), code: z.number() }),
])

interface ToastPayload {
    tag: string
    xml: string
    deadline: number
}

type ToastSender = (payload: ToastPayload, signal: AbortSignal) => Promise<ToastActivation | undefined>

/** One private child pipe per toast. Closing stdin withdraws just that notification. */
export function windowsSender(script: string, stored?: () => void): ToastSender {
    return async (payload, signal) => {
        if (signal.aborted) return
        const child = spawn(
            WINDOWS_POWERSHELL_LEGACY_PATH,
            ["-NoLogo", "-NoProfile", "-NonInteractive", "-MTA", "-File", script],
            { cwd: dirname(script), windowsHide: true, shell: false, stdio: ["pipe", "pipe", "ignore"] },
        )
        const lines = createInterface({ input: child.stdout, crlfDelay: Number.POSITIVE_INFINITY })
        let submitted = false
        let displayFailed = false
        let stopping = false
        let timer = setTimeout(stop, STARTUP_MS).unref()
        function stop() {
            if (stopping) return
            stopping = true
            clearTimeout(timer)
            child.stdin.end()
            timer = setTimeout(() => child.kill(), STOP_MS).unref()
        }
        child.once("error", stop)
        child.stdin.once("error", stop)
        child.once("close", () => {
            stopping = true
            clearTimeout(timer)
        })
        signal.addEventListener("abort", stop, { once: true })
        try {
            const data = JSON.stringify({ ...payload, confirmHistory: Boolean(stored) })
            child.stdin.write(`${Buffer.from(data).toString("base64")}\n`)
            for await (const line of lines) {
                if (signal.aborted) return
                const event = receipt.parse(JSON.parse(line))
                if (event.kind === "failed") {
                    displayFailed = event.stage === "display"
                    Logger.warn(`[Notifications] Windows toast failed at ${event.stage} (${event.code})`)
                    break
                }
                if (event.kind === "withdrawn") return
                if (event.kind === "submitted" && !submitted) {
                    submitted = true
                    if (!stopping) {
                        clearTimeout(timer)
                        timer = setTimeout(stop, Math.max(0, payload.deadline - Date.now())).unref()
                    }
                    continue
                }
                if (!submitted) break
                if (event.kind === "stored") stored?.()
                else if (event.kind === "activated") return event
                else if (event.kind === "dismissed") return
                else break
            }
        } catch {
            // Process and decoder errors can include the complete payload. Do not log them.
        } finally {
            signal.removeEventListener("abort", stop)
            stop()
        }
        if (signal.aborted) return
        if (!submitted || displayFailed) throw new Error("Windows notification was not delivered")
        Logger.warn("[Notifications] Windows notification ended without a confirmed response")
        return undefined
    }
}

/** Only the owning host can correlate a native activation to a live task interaction. */
export class WindowsReviews implements DesktopReviews {
    private readonly current = new Map<string, AbortController>()

    constructor(
        private readonly language: () => string,
        private readonly send: ToastSender,
    ) {}

    async show(
        notice: TaskNotice,
        act: (request: TaskNoticeRequest) => Promise<TaskNoticeResult>,
        closed: () => void,
    ): Promise<void> {
        const { card, id } = notice
        if (!card || this.current.has(id)) throw new Error("Invalid Windows notification")
        const deadline = Math.min(notice.expiresAt || Number.POSITIVE_INFINITY, Date.now() + LIFETIME_MS)
        if (deadline <= Date.now()) return closed()
        const toast = reviewToast(card, this.language())
        const controller = new AbortController()
        this.current.set(id, controller)
        let input: ToastActivation | undefined
        try {
            input = await this.send({ tag: id.replaceAll("-", "").slice(0, 16), xml: toast.xml, deadline }, controller.signal)
        } finally {
            this.current.delete(id)
        }
        if (controller.signal.aborted) return
        try {
            if (!input || Date.now() >= deadline) return
            const request = toastRequest(id, toast, input)
            if (!request) {
                Logger.warn("[Notifications] No valid Windows notification action; the task is still waiting")
                return
            }
            const result = await act(request)
            if (!result.accepted && request.action !== Action.FOCUS)
                Logger.warn("[Notifications] Windows response was not accepted")
        } catch {
            // Never fall back or replay a decision whose outcome is unknown.
            Logger.warn("[Notifications] Could not confirm the Windows response; check the original task")
        } finally {
            closed()
        }
    }

    retire(id: string): void {
        this.current.get(id)?.abort()
    }

    dispose(): void {
        for (const controller of this.current.values()) controller.abort()
        this.current.clear()
    }
}
