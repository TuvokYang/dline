import type { TodoPage } from "@core/storage/activities/TodoRecords"
import { ChecklistSession } from "@core/task/focus-chain/ChecklistSession"
import type { GetTodoPageRequest } from "@shared/proto/dline/task"
import type { Controller } from ".."
import { currentOpening, type TaskOpening } from "./opened-task"

/** Keep only small read receipts. Closing the opening releases its receipts as well. */
const reads = new WeakMap<TaskOpening, Map<string, { key: string; at: number }>>()

export class TodoPageSource {
    constructor(private readonly controller: Controller) {}

    async read(request: GetTodoPageRequest) {
        const opening = currentOpening(this.controller, request)
        if (!opening || !request.readId || request.readId.length > 128) throw new Error("Invalid TODO opening or read identity")
        for (const n of [request.before, request.revision]) {
            if (n !== undefined && (!Number.isSafeInteger(n) || n <= 0)) throw new Error("Invalid TODO cursor or revision")
        }
        const task = this.controller.task
        const readOnly = !task?.writable
        const signal = this.controller.previewSignal(opening)
        signal.throwIfAborted()
        const receipts = reads.get(opening) ?? new Map<string, { key: string; at: number }>()
        const key = JSON.stringify([request.before, request.revision, request.active])
        const receipt = receipts.get(request.readId)
        if (receipt && key !== receipt.key) throw new Error("Conflicting TODO read")
        const readAt = receipt?.at ?? Date.now()
        if (!receipt && request.active) {
            if (receipts.size >= 64) receipts.delete(receipts.keys().next().value!)
            receipts.set(request.readId, { key, at: readAt })
            reads.set(opening, receipts)
        }
        let page: TodoPage
        if (readOnly) {
            page = await ChecklistSession.readOnlyPage(opening.taskId, request.before, signal, request.revision)
        } else {
            const checklist = task.owners.focusChain
            if (!checklist?.readPage || request.revision === undefined) throw new Error("Missing TODO revision")
            page = await checklist.readPage(request.before, request.active, signal, request.revision, readAt)
        }
        signal.throwIfAborted()
        if (this.controller.currentOpening() !== opening || (!readOnly && !task?.writable)) {
            throw new Error("Stale TODO page")
        }
        return { page, readOnly, readAt }
    }
}
