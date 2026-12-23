import { createHash, randomUUID } from "node:crypto"
import type {
    TodoEvent,
    TodoList,
    TodoMutation,
    TodoPage,
    TodoReceipt,
    TodoRecords,
    TodoSource,
} from "@core/storage/activities/TodoRecords"
import { TaskActivityPersistence } from "@core/task/activity/TaskActivityPersistence"
import { type FocusChainTiming, recordedItemMs } from "@shared/focus-chain-utils"
import { writeFileAtomic } from "@shared/storage/atomic-file"
import { createItem, identifiedMarkdown, itemLines, matchItems } from "./ChecklistIdentity"
import { createFocusChainMarkdownContent, readChecklistDocument } from "./file-utils"
import { advanceClock, type ClockSample, listTiming, startItem } from "./ItemClock"

type Document = Awaited<ReturnType<typeof readChecklistDocument>>

export interface ChecklistAccess {
    open: (writable: () => boolean) => Promise<TodoRecords>
    read: (before?: number, signal?: AbortSignal) => Promise<TodoPage>
}

export interface ChecklistEdit {
    markdown: string
    current?: number | null
    archive?: boolean
    source?: TodoSource
    receipt?: TodoReceipt
    external?: Document
}

function digest(text: string): string {
    return createHash("sha256").update(text).digest("hex")
}

export function toolReceipt(source: TodoSource, report: string, revision: number): TodoReceipt {
    return {
        action: source.tool === "change_todo_list" ? "update_todos" : "task_progress",
        operation: digest(JSON.stringify([source.turnId, source.blockId])),
        digest: digest(JSON.stringify([source.tool, report])),
        turnId: source.turnId,
        revision,
        outcome: "applied",
    }
}

function imported(document: Document): TodoList {
    const timing = document.timing
    const markdown = document.checklist ?? ""
    const items = itemLines(markdown).map(({ text, checked }, index) => {
        const item = createItem(text, checked)
        const elapsedMs = recordedItemMs({ checked, elapsedMs: timing?.run?.itemMs[index] })
        if (elapsedMs !== undefined) item.elapsedMs = elapsedMs
        return item
    })
    const current = timing?.run?.current ?? items.findIndex((item) => !item.checked)
    return {
        listId: randomUUID(),
        revision: 1,
        markdown,
        items,
        current: current >= 0 && !items[current]?.checked ? current : null,
        startedAt: timing?.startedAt,
        endedAt: timing?.endedAt,
        elapsedMs: timing?.run?.elapsedMs ?? 0,
        lastCompletionMs: timing?.run?.lastCompletionMs ?? 0,
    }
}

function revision(previous: TodoList | undefined, edit: ChecklistEdit, now: ClockSample, working: boolean): TodoMutation {
    const prior = edit.archive ? undefined : previous
    const old = prior?.items ?? []
    // Incremental reports cannot reorder rows. Use the accepted positions even for duplicate labels.
    const structural = edit.receipt?.action === "update_todos"
    const matches = edit.external || structural ? matchItems(old, edit.external?.markdown ?? edit.markdown, !!edit.external) : old
    const events: TodoEvent[] = []
    const at = now.wall
    const items = itemLines(edit.markdown).map(({ text, checked }, index) => {
        const before = matches[index]
        const item = before ? { ...before, text, checked } : createItem(text, checked, at)
        if (!before) events.push({ itemId: item.id, kind: "created", at })
        if (checked && !before?.checked && (before || structural)) {
            item.completedAt = item.endedAt = at
            events.push({ itemId: item.id, kind: "completed", at, elapsedMs: item.elapsedMs })
        } else if (!checked && before?.checked) {
            delete item.endedAt
            delete item.completedAt
            events.push({ itemId: item.id, kind: "reopened", at })
        } else if (before && text !== before.text) {
            events.push({ itemId: item.id, kind: "updated", at })
        }
        return item
    })
    const kept = new Set(items.map((item) => item.id))
    const removed = old.filter((item) => !kept.has(item.id)).map((item) => ({ ...item, endedAt: item.endedAt ?? at }))
    for (const item of removed) events.push({ itemId: item.id, kind: "removed", at, elapsedMs: item.elapsedMs })
    const active = prior && prior.current !== null ? prior.items[prior.current]?.id : undefined
    let index = edit.current ?? items.findIndex((item) => item.id === active)
    if (!items[index] || items[index].checked) index = items.findIndex((item) => !item.checked)
    const current = index < 0 ? null : index
    const elapsedMs = prior?.elapsedMs ?? 0
    const completed = events.some((event) => event.kind === "completed")
    let list: TodoList = {
        listId: prior?.listId ?? randomUUID(),
        revision: (previous?.revision ?? 0) + 1,
        markdown: edit.markdown,
        items,
        current,
        elapsedMs,
        startedAt: prior ? prior.startedAt : at,
        endedAt: current === null && items.length ? (prior?.endedAt ?? at) : undefined,
        lastCompletionMs: completed ? elapsedMs : (prior?.lastCompletionMs ?? 0),
    }
    if (current !== null && items[current].id !== active) events.push({ itemId: items[current].id, kind: "selected", at })
    if (working) list = startItem(list, now, events)
    const archive = edit.archive && previous ? { ...previous, current: null, endedAt: previous.endedAt ?? at } : undefined
    return {
        expected: previous?.revision ?? 0,
        list,
        archive,
        removed,
        receipt: edit.receipt,
        events: events.map((event) => ({ ...event, source: edit.source })),
    }
}

/** All operations are serialized by the owning FocusChainManager, including clock and file edges. */
export class ChecklistSession {
    private records?: TodoRecords
    private current?: TodoList
    private running?: ClockSample
    private fileHash?: string
    private pending = false

    constructor(
        private readonly taskId: string,
        private readonly access: ChecklistAccess,
        private readonly writable: () => boolean,
    ) {}

    /** History and non-owning windows never construct the writer or reconcile the editor file. */
    static async readOnlyPage(taskId: string, before?: number, signal?: AbortSignal, revision?: number) {
        const page = await TaskActivityPersistence.readTodos(taskId, before, signal)
        signal?.throwIfAborted()
        if (revision !== undefined && page.current?.revision !== revision) throw new Error("Stale TODO revision")
        return page
    }

    get list() {
        return this.current
    }
    get timing(): FocusChainTiming | undefined {
        return this.current && listTiming(this.current, this.running?.wall)
    }

    async store(): Promise<TodoRecords> {
        if (!this.writable()) throw new Error("Read-only TODO session")
        return (this.records ??= await this.access.open(this.writable))
    }

    async load(document: Document, now: ClockSample, working: boolean) {
        this.fileHash = digest(document.markdown)
        if (!this.writable()) {
            this.current = (await this.access.read()).current
            return
        }
        const records = await this.store()
        const pending = await records.pending()
        if (pending) {
            if (this.fileHash === pending.after) await records.commit(pending.mutation)
            else await records.stage(pending.mutation.expected, null)
        }
        this.pending = false
        this.running = undefined
        this.current = await records.read()
        if (!this.current && document.checklist) {
            const list = imported(document)
            await this.persist({ expected: 0, list, events: [] }, document, document.markdown, now, false)
        } else if (this.current && document.checklist !== null && this.changed(document)) {
            await this.edit({ markdown: document.checklist, external: document }, now, false)
        }
        if (this.current) {
            await this.markRead({ current: this.current, history: [] }, now.wall)
            if (working) await this.sample(now, true)
        }
    }

    private changed(document: Document) {
        if (this.current?.markdown !== (document.checklist ?? "")) return true
        return itemLines(document.markdown).some(({ id }, i) => id && this.current?.items[i]?.id !== id)
    }

    async synchronize(document: Document, now: ClockSample, working: boolean) {
        const hash = digest(document.markdown)
        if (this.pending) {
            const records = await this.store()
            const intent = await records.pending()
            if (intent && intent.after === hash) await records.commit(intent.mutation)
            else if (intent) await records.stage(intent.mutation.expected, null)
            this.current = await records.read()
            this.running = undefined
            this.pending = false
            if (working) await this.sample(now, true)
        } else if (hash === this.fileHash) return false
        if (this.changed(document)) await this.edit({ markdown: document.checklist ?? "", external: document }, now, working)
        else this.fileHash = hash
        return true
    }

    async sample(now: ClockSample, working: boolean) {
        const before = this.current
        if (!before || !this.writable() || this.pending) return
        const events: TodoEvent[] = []
        const settled = advanceClock(before, now, this.running?.monotonic)
        const list = working ? startItem(settled, now, events) : settled
        // A failed pause must never charge the following wait as work.
        this.running = working && list.current !== null ? now : undefined
        if (list !== before) await (await this.store()).sample(list, before, events)
        this.current = list
    }

    async edit(edit: ChecklistEdit, now: ClockSample, working: boolean) {
        if (this.pending) throw new Error("Unresolved TODO write")
        const previous = this.current && advanceClock(this.current, now, this.running?.monotonic)
        const mutation = revision(previous, edit, now, working)
        const document = edit.external ?? (await readChecklistDocument(this.taskId))
        if (!edit.external && this.fileHash !== digest(document.markdown)) {
            // The watcher may have exclusively created an absent file after loading the database.
            const restored = this.current ? identifiedMarkdown(this.current.markdown, this.current) : ""
            if (this.fileHash !== digest("") || document.markdown !== createFocusChainMarkdownContent(this.taskId, restored)) {
                throw new Error("Checklist changed in editor")
            }
        }
        const template = edit.external?.markdown ?? createFocusChainMarkdownContent(this.taskId, mutation.list.markdown)
        await this.persist(mutation, document, template, now, working)
    }

    private async persist(mutation: TodoMutation, document: Document, template: string, now: ClockSample, working: boolean) {
        const records = await this.store()
        const { list } = mutation
        const before = digest(document.markdown)
        const content = identifiedMarkdown(template, list)
        const after = digest(content)
        await records.stage(mutation.expected, { before, after, mutation })
        try {
            if (digest((await readChecklistDocument(this.taskId)).markdown) !== before || !this.writable()) {
                throw new Error("Stale TODO document")
            }
            if (before !== after) await writeFileAtomic(document.file, content)
        } catch (error) {
            if (this.writable()) await records.stage(mutation.expected, null)
            throw error
        }
        this.pending = true
        if (digest((await readChecklistDocument(this.taskId)).markdown) !== after) throw new Error("TODO document superseded")
        await records.commit(mutation, this.current)
        this.pending = false
        this.current = list
        this.fileHash = after
        this.running = working && list.current !== null ? now : undefined
    }

    async page(before: number | undefined, active: boolean, signal?: AbortSignal, readAt?: number): Promise<TodoPage> {
        if (!this.writable()) return this.access.read(before, signal)
        const page = await (await this.store()).page(before, signal)
        signal?.throwIfAborted()
        if (!active) return page
        return this.markRead(page, readAt ?? Date.now())
    }

    private async markRead(page: TodoPage, at: number): Promise<TodoPage> {
        await (await this.store()).markRead(page, at)
        const mark = (list: TodoList) => ({
            ...list,
            items: list.items.map((item) => ({ ...item, lastReadAt: Math.max(item.lastReadAt ?? 0, at) })),
        })
        if (page.current) this.current = mark(page.current)
        return { ...page, current: this.current, history: page.history.map(mark) }
    }
}
