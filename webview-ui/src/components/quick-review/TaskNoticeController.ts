import {
    TaskNoticeRequest_Action as Action,
    type TaskNotice,
    TaskNotice_Mode,
    type TaskNoticeRequest,
} from "@shared/proto/dline/ui"
import type { UiServiceClient } from "@/services/grpc-client"
import type { ReviewDecision, ReviewItem, ReviewRequest, ReviewState } from "./QuickReview"

export type NoticeClient = Pick<typeof UiServiceClient, "subscribeToTaskNotices" | "actOnTaskNotice">

const RESULT_LINGER_MS = 3_000
const RECENTLY_CLOSED_LIMIT = 256
const MAX_TIMEOUT_MS = 2_147_483_647
const terminalResults = new Map<string, "expired" | "resolved">([
    ["stale_interaction", "expired"],
    ["duplicate_response", "resolved"],
    ["missing_task", "expired"],
    ["task_read_only", "resolved"],
])

type Timer = ReturnType<typeof setTimeout>
interface NoticeEntry {
    id: string
    expiresAt: number
    terminal: boolean
    desktopAttempted: boolean
    desktopActive: boolean
    unavailableSent: boolean
    item?: ReviewItem
    notification?: Notification
    expiry?: Timer
    removal?: Timer
    submission?: symbol
    focusing?: boolean
}

/** Host fields are display-only. Only the opaque notice id ever goes back in an action. */
function reviewRequest(id: string, card: TaskNotice["card"]): ReviewRequest | undefined {
    if (!card) return
    let content: ReviewRequest["content"]
    if (card.question !== undefined) {
        content = {
            kind: "question",
            prompt: card.question,
            options: card.options.map((label, index) => ({ id: String(index), label })),
        }
    } else if (card.command !== undefined) {
        content = { kind: "command", command: card.command, directory: card.directory ?? "", reason: card.reason }
    } else if (card.tool !== undefined && card.detail !== undefined) {
        content = { kind: "tool", tool: card.tool, detail: card.detail }
    } else {
        return
    }
    return {
        id,
        taskId: card.taskId,
        taskTitle: card.taskTitle,
        workspace: card.workspace,
        remote: card.remote,
        checklist: card.checklist,
        content,
    }
}

/** One mounted shell owns the stream, notifications, action locks and their cleanup. */
export class TaskNoticeController {
    private readonly entries = new Map<string, NoticeEntry>()
    private readonly closed = new Set<string>()
    private disposed = false

    constructor(
        private readonly client: NoticeClient,
        private readonly update?: (items: readonly ReviewItem[]) => void,
    ) {}

    receive = (notice: TaskNotice): void => {
        if (this.disposed || !notice.id || notice.mode === TaskNotice_Mode.NONE || this.closed.has(notice.id)) return
        if (notice.mode === TaskNotice_Mode.CARD && !this.update) return
        let entry = this.entries.get(notice.id)
        if (!entry) {
            entry = {
                id: notice.id,
                expiresAt: notice.expiresAt,
                terminal: false,
                desktopAttempted: false,
                desktopActive: false,
                unavailableSent: false,
            }
            this.entries.set(notice.id, entry)
        }
        switch (notice.mode) {
            case TaskNotice_Mode.WITHDRAW:
                this.remove(entry)
                return
            case TaskNotice_Mode.RESOLVED:
                this.finish(entry, "resolved")
                return
            case TaskNotice_Mode.EXPIRED:
                this.finish(entry, "expired")
                return
            case TaskNotice_Mode.DESKTOP:
                if (entry.terminal || entry.desktopAttempted || entry.item) return
                entry.desktopAttempted = true
                entry.desktopActive = true
                entry.expiresAt = notice.expiresAt
                this.desktop(entry, notice)
                break
            case TaskNotice_Mode.CARD: {
                // A replay must not replace content, remount the form or reset its draft/disclosure.
                if (entry.terminal || entry.item) return
                const request = reviewRequest(notice.id, notice.card)
                if (!request) return
                entry.desktopActive = false
                entry.expiresAt = notice.expiresAt
                this.closeDesktop(entry)
                entry.item = { ...request, state: "waiting" }
                this.publish()
                this.signal(entry.id, Action.RECEIVED)
                break
            }
            default:
                return
        }
        this.scheduleExpiry(entry)
    }

    focus = (id: string): void => {
        const entry = this.entries.get(id)
        if (this.disposed || !entry?.item || entry.focusing) return
        entry.focusing = true
        // Focusing neither answers the notice nor takes the submission lock.
        void this.client
            .actOnTaskNotice({ id, action: Action.FOCUS })
            .catch((error) => console.warn("Could not focus task notice:", error))
            .finally(() => {
                entry.focusing = false
            })
    }

    dismiss = (id: string): void => {
        const entry = this.entries.get(id)
        if (this.disposed || !entry?.item) return
        this.remove(entry)
        this.signal(id, Action.DISMISS)
    }

    submit = (id: string, decision: ReviewDecision): void => {
        const entry = this.entries.get(id)
        if (this.disposed || !entry?.item || entry.terminal || entry.submission) return
        if (this.isExpired(entry)) {
            this.expire(entry)
            return
        }
        const { content } = entry.item
        let request: TaskNoticeRequest
        let success: ReviewState
        if (content.kind === "question") {
            if (decision.action !== "reply") return
            const option = Number(decision.optionId)
            if (!Number.isInteger(option) || String(option) !== decision.optionId || !content.options[option]) return
            request = { id, action: Action.REPLY, option, text: decision.text }
            success = "answered"
        } else {
            if (decision.action === "reply") return
            request = { id, action: decision.action === "approve" ? Action.APPROVE : Action.REJECT, text: decision.text }
            success = decision.action === "approve" ? "approved" : "rejected"
        }
        const token = Symbol(id)
        entry.submission = token
        entry.item = { ...entry.item, state: "sending" }
        this.publish()
        void this.submitRequest(entry, token, request, success)
    }

    /** Recheck wall-clock deadlines when a throttled/hidden webview becomes visible. */
    checkExpiry = (): void => {
        if (this.disposed) return
        for (const entry of this.entries.values()) {
            if (!entry.terminal && this.isExpired(entry)) this.expire(entry)
        }
    }

    dispose(): void {
        this.disposed = true
        for (const entry of this.entries.values()) {
            this.clearTimers(entry)
            this.closeDesktop(entry)
        }
        this.entries.clear()
        this.closed.clear()
    }

    private async submitRequest(entry: NoticeEntry, token: symbol, request: TaskNoticeRequest, success: ReviewState) {
        try {
            const response = await this.client.actOnTaskNotice(request)
            if (this.disposed || entry.submission !== token || entry.terminal) return
            if (response.accepted) {
                this.finish(entry, success)
                return
            }
            const terminal = terminalResults.get(response.result)
            if (terminal) {
                this.finish(entry, terminal)
                return
            }
        } catch {
            // Includes the client's unary timeout: an unknown outcome is never automatically resubmitted.
        }
        if (this.disposed || entry.submission !== token || entry.terminal || !entry.item) return
        entry.submission = undefined
        entry.item = { ...entry.item, state: "failed" }
        this.publish()
    }

    private desktop(entry: NoticeEntry, notice: TaskNotice): void {
        if (this.isExpired(entry)) {
            this.expire(entry)
            return
        }
        try {
            const DesktopNotification = window.Notification
            if (!DesktopNotification || DesktopNotification.permission !== "granted") {
                this.unavailable(entry)
                return
            }
            const notification = new DesktopNotification(notice.title, { body: notice.body, tag: notice.id })
            entry.notification = notification
            let shown = false
            const current = () => !this.disposed && !entry.terminal && entry.notification === notification
            notification.onshow = () => {
                if (!current()) return
                if (this.isExpired(entry)) return this.expire(entry)
                if (!shown) {
                    shown = true
                    this.signal(entry.id, Action.SHOWN)
                }
            }
            notification.onclick = () => {
                if (!current()) return
                if (this.isExpired(entry)) return this.expire(entry)
                try {
                    window.focus()
                } catch {
                    // OPEN still lets the host focus its window when this engine cannot.
                }
                entry.desktopActive = false
                this.closeDesktop(entry)
                this.signal(entry.id, Action.OPEN)
            }
            notification.onerror = () => {
                if (current()) this.unavailable(entry)
            }
            notification.onclose = () => {
                // Never DISMISS or detach onclick here: a close event can precede the click event.
                // The host withdrawal, deadline or unmount releases the notification handle.
            }
        } catch {
            this.unavailable(entry)
        }
    }

    private unavailable(entry: NoticeEntry): void {
        entry.desktopActive = false
        this.closeDesktop(entry)
        if (!entry.unavailableSent) {
            entry.unavailableSent = true
            this.signal(entry.id, Action.UNAVAILABLE)
        }
    }

    private closeDesktop(entry: NoticeEntry): void {
        const notification = entry.notification
        if (!notification) return
        entry.notification = undefined
        notification.onshow = null
        notification.onclick = null
        notification.onerror = null
        notification.onclose = null
        try {
            notification.close()
        } catch {
            // Some webview engines throw after the native notification has already gone away.
        }
    }

    private isExpired(entry: NoticeEntry): boolean {
        return entry.expiresAt !== 0 && entry.expiresAt <= Date.now()
    }

    private scheduleExpiry(entry: NoticeEntry): void {
        clearTimeout(entry.expiry)
        if (entry.terminal || entry.expiresAt === 0) return
        if (this.isExpired(entry)) {
            this.expire(entry)
            return
        }
        entry.expiry = setTimeout(
            () => {
                if (!this.disposed) this.scheduleExpiry(entry)
            },
            Math.min(entry.expiresAt - Date.now(), MAX_TIMEOUT_MS),
        )
    }

    private expire(entry: NoticeEntry): void {
        if (entry.terminal) return
        if (entry.desktopActive) this.unavailable(entry)
        this.finish(entry, "expired")
    }

    private finish(entry: NoticeEntry, state: ReviewState): void {
        if (entry.terminal) return
        entry.terminal = true
        entry.submission = undefined
        this.clearTimers(entry)
        this.closeDesktop(entry)
        if (entry.item) {
            entry.item = { ...entry.item, state }
            this.publish()
            entry.removal = setTimeout(() => this.remove(entry), RESULT_LINGER_MS)
        } else {
            this.remove(entry)
        }
    }

    private remove(entry: NoticeEntry): void {
        entry.terminal = true
        entry.submission = undefined
        this.clearTimers(entry)
        this.closeDesktop(entry)
        if (entry.item) {
            entry.item = undefined
            this.publish()
        }
        this.entries.delete(entry.id)
        // Only the host can authorize an action. Keep recent ids to suppress late deliveries without retaining every form.
        this.closed.add(entry.id)
        if (this.closed.size > RECENTLY_CLOSED_LIMIT) {
            const oldest = this.closed.values().next().value
            if (oldest !== undefined) this.closed.delete(oldest)
        }
    }

    private clearTimers(entry: NoticeEntry): void {
        clearTimeout(entry.expiry)
        clearTimeout(entry.removal)
        entry.expiry = undefined
        entry.removal = undefined
    }

    private signal(id: string, action: Action): void {
        if (this.disposed) return
        void this.client
            .actOnTaskNotice({ id, action })
            .catch((error) => console.warn("Could not acknowledge task notice:", error))
    }

    private publish(): void {
        if (!this.disposed) this.update?.([...this.entries.values()].flatMap((entry) => (entry.item ? [entry.item] : [])))
    }
}
