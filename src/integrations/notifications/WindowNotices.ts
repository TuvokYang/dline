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

export interface NoticeHost {
    readonly remote?: string
    readonly desktop: boolean
    focused(): boolean
    language(): string
    recipient(accept: (controller: Controller) => boolean, visibleOnly: boolean): Controller | undefined
    reveal(): Promise<Controller | undefined>
    focus(target: TaskFocusTarget): Promise<void>
    prompt(body: string, action: string): Promise<boolean>
}

export interface ReviewSource {
    readonly owner: Controller
    readonly card: TaskNoticeCard
    current(): boolean
    respond(request: TaskNoticeRequest): Promise<TaskNoticeResult>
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
        for (const entry of this.entries.values()) {
            if (entry.recipient === controller && entry.mode === Mode.CARD && entry.review?.current()) {
                this.deliver(entry, controller, Mode.CARD)
            }
        }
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
        const desktop = this.host.desktop && !this.host.focused()
        const recipient = this.host.recipient((candidate) => this.streams.has(candidate), !desktop)
        if (recipient && (desktop || review)) this.deliver(entry, recipient, desktop ? Mode.DESKTOP : Mode.CARD)
        else this.fallback(entry)
        return () => this.retire(entry, Mode.RESOLVED)
    }

    private deliver(entry: Entry, controller: Controller, mode: Mode.CARD | Mode.DESKTOP): void {
        const send = this.streams.get(controller)
        if (!send) {
            this.fallback(entry)
            return
        }
        // A card on the same surface replaces its banner. WITHDRAW would tombstone its id.
        if (entry.recipient === controller) this.confirm(entry)
        else this.stopDelivery(entry)
        entry.recipient = controller
        entry.mode = mode
        const timer = setTimeout(() => this.fallback(entry), ACK_TIMEOUT_MS)
        entry.timeout = timer.unref()
        const notice = TaskNotice.create({
            id: entry.id,
            mode,
            title: "Dline",
            body: entry.body,
            // No remote clock comparison: the host owns the timeout and sends a withdrawal.
            expiresAt: 0,
            card: mode === Mode.CARD ? entry.review?.card : undefined,
        })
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
            .prompt(entry.body, entry.action)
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
        if (!entry.review) {
            this.retire(entry)
            await this.host.focus(entry.target)
            return accepted
        }
        const id = entry.id
        let recipient = this.host.recipient((candidate) => this.streams.has(candidate), true)
        if (!recipient) {
            entry.timeout = setTimeout(() => this.fallback(entry), ACK_TIMEOUT_MS).unref()
            try {
                recipient = await this.host.reveal()
            } catch {
                Logger.warn("[Notifications] Could not reveal a quick review surface")
            }
        }
        if (this.entries.get(id) !== entry) return stale
        this.confirm(entry)
        if (!entry.review.current()) {
            this.retire(entry, Mode.EXPIRED)
            return stale
        }
        if (!recipient) {
            this.fallback(entry)
            return stale
        }
        if (!this.streams.has(recipient)) {
            // Focusing the sidebar may create its document. Its subscription completes the handoff.
            this.stopDelivery(entry)
            entry.recipient = recipient
            entry.mode = Mode.CARD
            entry.timeout = setTimeout(() => this.fallback(entry), ACK_TIMEOUT_MS).unref()
            return accepted
        }
        this.deliver(entry, recipient, Mode.CARD)
        return accepted
    }

    async act(controller: Controller, request: TaskNoticeRequest): Promise<TaskNoticeResult> {
        const entry = this.entries.get(request.id)
        if (!entry || entry.recipient !== controller || !this.streams.has(controller)) return stale
        if (entry.review && !entry.review.current()) {
            this.retire(entry, Mode.EXPIRED)
            return stale
        }
        if (entry.mode === Mode.DESKTOP) {
            switch (request.action) {
                case Action.SHOWN:
                    this.confirm(entry)
                    return accepted
                case Action.UNAVAILABLE:
                    this.fallback(entry)
                    return accepted
                case Action.OPEN:
                    this.confirm(entry)
                    return this.open(entry)
                default:
                    return invalid
            }
        }
        if (entry.mode !== Mode.CARD || !entry.review) return invalid
        this.confirm(entry)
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
                    const result = await entry.review.respond(request)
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
        const send = !(entry.submitting && mode === Mode.RESOLVED) && entry.recipient && this.streams.get(entry.recipient)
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
