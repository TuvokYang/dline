import { randomUUID } from "node:crypto"
import type { Controller } from "@core/controller"
import type { TaskFocusTarget } from "@shared/ExtensionMessage"
import {
    TaskNoticeRequest_Action as Action,
    TaskNotice_Mode as Mode,
    TaskNotice,
    type TaskNoticeCard,
    type TaskNoticeRequest,
    type TaskNoticeResult,
} from "@shared/proto/dline/ui"
import { Logger } from "@shared/services/Logger"

export interface DesktopReviews {
    show(notice: TaskNotice, act: (request: TaskNoticeRequest) => Promise<TaskNoticeResult>, closed: () => void): Promise<void>
    retire(id: string, mode: Mode): void
    dispose(): void
}

export interface NoticeHost {
    readonly reviews?: DesktopReviews
    reviewUnavailable?(target: TaskFocusTarget, message: string): Promise<void>
    readonly remote?: string
    readonly desktop: boolean
    focused(): boolean
    language(): string
    recipient(accept: (controller: Controller) => boolean, visibleOnly: boolean): Controller | undefined
    focus(target: TaskFocusTarget): Promise<void>
    prompt(body: string, action: string): Promise<boolean>
}

export interface ReviewSource {
    readonly owner: Controller
    readonly card: TaskNoticeCard
    current(): boolean
    respond(request: TaskNoticeRequest, stillCurrent: () => boolean): Promise<TaskNoticeResult>
}

type Send = (notice: TaskNotice) => Promise<void>
interface Entry {
    id: string
    readonly target: TaskFocusTarget
    readonly review?: ReviewSource
    readonly body: string
    readonly action: string
    recipient?: Controller
    mode?: Mode
    timeout?: NodeJS.Timeout
    submitting?: boolean
    fallback?: boolean
}

const ACK_TIMEOUT_MS = 3000
const MAX_NOTICES = 128
const accepted = { accepted: true, result: "accepted" }
const stale = { accepted: false, result: "stale_interaction" }
const invalid = { accepted: false, result: "invalid_action" }

/** One window, one delivery per event. A Webview never nominates the task or its owning Controller. */
export class WindowNotices {
    private readonly streams = new Map<Controller, Send>()
    private readonly entries = new Map<string, Entry>()

    constructor(readonly host: NoticeHost) {}

    subscribe(controller: Controller, send: Send): () => void {
        this.streams.set(controller, send)
        return () => {
            if (this.streams.get(controller) === send) this.streams.delete(controller)
        }
    }

    publish(target: TaskFocusTarget, body: string, action: string, review?: ReviewSource): () => void {
        const entry: Entry = { id: randomUUID(), target, body, action, review }
        if (this.entries.size >= MAX_NOTICES) {
            const oldest = this.entries.values().next().value
            if (oldest) this.retire(oldest, Mode.EXPIRED)
        }
        this.entries.set(entry.id, entry)
        if (review && this.host.reviews) {
            // A review belongs to the native surface, never a Webview subscription.
            const id = entry.id
            entry.mode = Mode.CARD
            const notice = TaskNotice.create({ id, mode: Mode.CARD, card: review.card })
            void this.host.reviews
                .show(
                    notice,
                    (request) => this.reviewAction(entry, id, request),
                    () => {
                        if (entry.id === id) this.retire(entry)
                    },
                )
                .catch(() => {
                    if (this.entries.get(id) !== entry) return
                    this.retire(entry)
                    Logger.warn("[Notifications] Could not display the interactive system notification")
                    if (review.current()) {
                        void this.host.reviewUnavailable?.(target, body).catch(() => {
                            Logger.warn("[Notifications] Could not display the system notification")
                        })
                    }
                })
        } else {
            const recipient =
                this.host.desktop && !this.host.focused()
                    ? this.host.recipient((candidate) => this.streams.has(candidate), false)
                    : undefined
            if (recipient) this.deliverBanner(entry, recipient)
            else this.fallback(entry)
        }
        return () => this.retire(entry, Mode.RESOLVED)
    }

    private deliverBanner(entry: Entry, controller: Controller): void {
        const send = this.streams.get(controller)
        if (!send) {
            this.fallback(entry)
            return
        }
        entry.recipient = controller
        entry.mode = Mode.DESKTOP
        const timer = setTimeout(() => this.fallback(entry), ACK_TIMEOUT_MS)
        entry.timeout = timer.unref()
        const notice = TaskNotice.create({ id: entry.id, mode: Mode.DESKTOP, title: "Dline", body: entry.body })
        void send(notice).catch(() => {
            if (entry.timeout === timer) this.fallback(entry)
        })
    }

    private fallback(entry: Entry): void {
        if (!this.entries.has(entry.id)) return
        this.stopDelivery(entry)
        if (entry.fallback || (entry.review && !entry.review.current())) {
            this.retire(entry)
            return
        }
        entry.fallback = true
        // The retired surface can still send a late acknowledgement for the old id.
        this.entries.delete(entry.id)
        entry.id = randomUUID()
        this.entries.set(entry.id, entry)
        void this.host
            .prompt(entry.body, entry.review ? (this.host.language() === "zh-CN" ? "查看任务" : "View task") : entry.action)
            .then(async (chosen) => {
                if (chosen) await this.open(entry)
                else this.retire(entry)
            })
            .catch(() => {
                Logger.warn("[Notifications] Could not display the window notification")
                this.retire(entry)
            })
    }

    private async open(entry: Entry): Promise<TaskNoticeResult> {
        if (!this.entries.has(entry.id)) return stale
        this.retire(entry)
        await this.host.focus(entry.target)
        return accepted
    }

    async act(controller: Controller, request: TaskNoticeRequest): Promise<TaskNoticeResult> {
        const entry = this.entries.get(request.id)
        if (!entry || entry.recipient !== controller || !this.streams.has(controller) || entry.mode !== Mode.DESKTOP) return stale
        switch (request.action) {
            case Action.SHOWN:
                this.confirm(entry)
                return accepted
            case Action.UNAVAILABLE:
                this.fallback(entry)
                return accepted
            case Action.OPEN:
                return this.open(entry)
            default:
                return invalid
        }
    }

    private async reviewAction(entry: Entry, id: string, request: TaskNoticeRequest): Promise<TaskNoticeResult> {
        if (request.id !== id || this.entries.get(id) !== entry || entry.mode !== Mode.CARD || !entry.review) return stale
        if (!entry.review.current()) {
            this.retire(entry, Mode.EXPIRED)
            return stale
        }
        switch (request.action) {
            case Action.RECEIVED:
                return accepted
            case Action.DISMISS:
                this.retire(entry)
                return accepted
            case Action.FOCUS:
                await this.host.focus(entry.target)
                return accepted
            case Action.APPROVE:
            case Action.REJECT:
            case Action.REPLY:
                if (entry.submitting) return { accepted: false, result: "duplicate_response" }
                entry.submitting = true
                try {
                    const review = entry.review
                    const result = await review.respond(request, () => this.entries.get(id) === entry && review.current())
                    if (result.accepted || !entry.review.current()) this.retire(entry, Mode.RESOLVED)
                    return result
                } finally {
                    entry.submitting = false
                }
            default:
                return invalid
        }
    }

    private confirm(entry: Entry): void {
        clearTimeout(entry.timeout)
        entry.timeout = undefined
    }

    private stopDelivery(entry: Entry, mode = Mode.WITHDRAW): void {
        this.confirm(entry)
        // The submitting surface gets the precise result from its RPC, not an early 'handled elsewhere'.
        if (entry.mode === Mode.CARD) this.host.reviews?.retire(entry.id, mode)
        const send = entry.recipient && this.streams.get(entry.recipient)
        entry.recipient = undefined
        entry.mode = undefined
        if (send) void send(TaskNotice.create({ id: entry.id, mode })).catch(() => undefined)
    }

    private retire(entry: Entry, mode = Mode.WITHDRAW): void {
        if (this.entries.delete(entry.id)) this.stopDelivery(entry, mode)
    }

    release(owner: Controller): void {
        for (const entry of this.entries.values()) {
            if (entry.review?.owner === owner) this.retire(entry, Mode.EXPIRED)
        }
    }

    detach(controller: Controller): void {
        this.release(controller)
        this.streams.delete(controller)
        for (const entry of this.entries.values()) {
            if (entry.recipient === controller) this.fallback(entry)
        }
    }

    dispose(): void {
        for (const entry of this.entries.values()) this.retire(entry)
        this.streams.clear()
        this.host.reviews?.dispose()
    }
}
