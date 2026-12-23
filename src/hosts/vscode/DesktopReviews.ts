import { randomUUID } from "node:crypto"
import type { Empty, StringRequest } from "@shared/proto/dline/common"
import {
    TaskNoticeRequest_Action as Action,
    TaskNotice_Mode as Mode,
    type TaskNotice,
    type TaskNoticeRequest,
} from "@shared/proto/dline/ui"
import { Logger } from "@shared/services/Logger"
import type { ToastPayload } from "./NoticeWorker"
import { reviewToast, type ToastActivation, textToast, toastRequest } from "./ReviewToast"

const LIFETIME_MS = 15 * 60_000

type ToastSender = (payload: ToastPayload, signal: AbortSignal) => Promise<ToastActivation | undefined>

/** The OS only sees a one-use tag. Never trust a task id or decision supplied by a toast. */
export class DesktopReviews {
    private readonly current = new Map<string, AbortController>()
    private disposed = false

    constructor(
        private readonly language: () => string,
        private readonly send: ToastSender,
        private readonly platform: NodeJS.Platform = "win32",
    ) {}

    async showDesktopNotice(notice: TaskNotice): Promise<TaskNoticeRequest> {
        const { id, card, mode } = notice
        const dismiss = { id, action: Action.DISMISS }
        if (this.disposed || !id || this.current.has(id)) return dismiss
        const basic = mode === Mode.DESKTOP && !card
        if (!basic && (mode !== Mode.CARD || !card)) return dismiss
        const deadline = Math.min(notice.expiresAt || Number.POSITIVE_INFINITY, Date.now() + LIFETIME_MS)
        if (deadline <= Date.now()) return dismiss
        const toast = card ? reviewToast(card, this.language(), this.platform) : textToast(notice.title, notice.body)
        const controller = new AbortController()
        this.current.set(id, controller)
        const tag = randomUUID().replaceAll("-", "").slice(0, 16)
        let input: ToastActivation | undefined
        try {
            const { xml, title, body, buttons } = toast
            input = await this.send({ tag, xml, title, body, buttons, deadline, basic }, controller.signal)
        } catch {
            if (controller.signal.aborted || Date.now() >= deadline) return dismiss
            return { id, action: Action.UNAVAILABLE }
        } finally {
            this.current.delete(id)
        }
        if (controller.signal.aborted || !input || Date.now() >= deadline) return dismiss
        // A legacy text-only toast can return an empty activation. It has no form or buttons.
        if (this.platform === "win32" && basic && input.action === "") return { id, action: Action.FOCUS }
        const request = toastRequest(id, toast, input)
        if (!request) Logger.warn("[Notifications] Invalid notification action; no reply submitted")
        return request ?? dismiss
    }

    async withdrawDesktopNotice(request: StringRequest): Promise<Empty> {
        this.current.get(request.value)?.abort()
        return {}
    }

    dispose(): void {
        this.disposed = true
        for (const controller of this.current.values()) controller.abort()
        this.current.clear()
    }
}
