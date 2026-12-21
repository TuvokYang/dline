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
import type { DesktopDelivery } from "./DesktopDelivery"

export interface NoticeHost {
    readonly native?: DesktopDelivery
    readonly remote?: string
    readonly desktop: boolean
    focused(): boolean | Promise<boolean>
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
        if (this.host.native) {
            this.deliverNative(entry, this.host.native, review ? Mode.CARD : Mode.DESKTOP)
        } else {
            void this.deliverClient(entry).catch(() => this.fallback(entry))
        }
        return () => this.retire(entry, Mode.RESOLVED)
    }

    private async deliverClient(entry: Entry): Promise<void> {
        const state = this.host.desktop ? this.host.focused() : true
        const focused = typeof state === "boolean" ? state : await state
        if (this.entries.get(entry.id) !== entry) return
        const recipient = focused ? undefined : this.host.recipient((candidate) => this.streams.has(candidate), false)
        if (recipient) this.deliverBanner(entry, recipient)
        else this.fallback(entry)
    }

    private deliverNative(entry: Entry, delivery: DesktopDelivery, mode: Mode.CARD | Mode.DESKTOP): void {
        const { id, review } = entry
        entry.mode = mode
        const notice = TaskNotice.create({
            id,
            mode,
            title: review ? "Dline" : entry.action,
            body: entry.body,
            card: mode === Mode.CARD ? review?.card : undefined,
        })
        void delivery
            .show(
                notice,
                (request) => {
                    if (request.id !== id || this.entries.get(id) !== entry) return Promise.resolve(stale)
                    if (mode === Mode.CARD) return this.reviewAction(entry, id, request)
                    // Plain reminders are never an approval surface, even for a live review.
                    return request.action === Action.FOCUS ? this.open(entry) : Promise.resolve(invalid)
                },
                () => {
                    if (this.entries.get(id) === entry) this.retire(entry)
                },
            )
            .catch(() => {
                if (this.entries.get(id) !== entry) return
                if (mode === Mode.CARD && review?.current()) {
                    this.retire(entry)
                    Logger.warn("[Notifications] Interactive delivery failed; sending a view-only desktop notice")
                    entry.id = randomUUID()
                    this.entries.set(entry.id, entry)
                    this.deliverNative(entry, delivery, Mode.DESKTOP)
                } else {
                    this.fallback(entry)
                }
            })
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
        const zh = this.host.language() === "zh-CN"
        const action = entry.review || this.host.native ? (zh ? "查看任务" : "View task") : entry.action
        const body = this.host.native && !entry.review ? (zh ? "Dline：任务已完成" : "Dline: Task completed") : entry.body
        void this.host
            .prompt(body, action)
            .then(async (chosen) => {
                if (chosen && (!entry.review || entry.review.current())) await this.open(entry)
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
        if (!entry.recipient) this.host.native?.retire(entry.id, mode)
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
    }
}
