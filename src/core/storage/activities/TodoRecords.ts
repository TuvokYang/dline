import { column, defineEntity } from "../backend/api/EntitySchema"
import { queryRecords, type TransactionalUnifyStoreDatabase, type UnifyStore } from "../backend/api/UnifyStore"
import { and, desc, eq, lt } from "../backend/api/UnifyStoreQuery"

export interface TodoSource {
    turnId: string
    generation: number
    blockId: string
    functionId: string
    attempt: string
    tool: string
    index: number
}

export interface TodoItem {
    id: string
    text: string
    checked: boolean
    createdAt?: number
    startedAt?: number
    endedAt?: number
    completedAt?: number
    lastReadAt?: number
    sampledAt?: number
    elapsedMs?: number
}

export interface TodoList {
    listId: string
    revision: number
    markdown: string
    startedAt?: number
    endedAt?: number
    current: number | null
    elapsedMs: number
    lastCompletionMs: number
    items: TodoItem[]
}

export interface TodoEvent {
    itemId: string
    kind: "created" | "started" | "completed" | "reopened" | "removed" | "selected" | "updated"
    at: number
    elapsedMs?: number
    source?: TodoSource
}

export interface TodoReceipt {
    action: "update_todos" | "task_progress"
    operation: string
    digest: string
    outcome: "warned" | "applied"
    turnId: string
    revision: number
}

export interface TodoMutation {
    expected: number
    list: TodoList
    archive?: TodoList
    removed?: TodoItem[]
    events: TodoEvent[]
    receipt?: TodoReceipt
}

export interface TodoIntent {
    before: string
    after: string
    mutation: TodoMutation
}

interface ListHeader extends Omit<TodoList, "items"> {
    ids: string[]
}

type Value =
    | { kind: "current" | "archive"; data: ListHeader }
    | { kind: "item"; data: TodoItem }
    | { kind: "event"; data: TodoEvent }
    | { kind: "receipt"; data: TodoReceipt }
    | { kind: "intent"; data: TodoIntent | null }
    | { kind: "warning"; data: TodoReceipt | null }

function validValue(value: unknown): value is Value {
    if (!value || typeof value !== "object" || !("kind" in value) || !("data" in value)) return false
    const data = value.data
    if (data === null) return value.kind === "intent" || value.kind === "warning"
    if (typeof data !== "object") return false
    switch (value.kind) {
        case "archive":
        case "current":
            return (
                "ids" in data &&
                Array.isArray(data.ids) &&
                "markdown" in data &&
                typeof data.markdown === "string" &&
                "listId" in data &&
                typeof data.listId === "string" &&
                "revision" in data &&
                Number.isSafeInteger(data.revision)
            )
        case "item":
            return (
                "id" in data &&
                typeof data.id === "string" &&
                "text" in data &&
                typeof data.text === "string" &&
                "checked" in data &&
                typeof data.checked === "boolean" &&
                Object.entries(data).every(
                    ([key, n]) => !/(At|Ms)$/.test(key) || (typeof n === "number" && Number.isSafeInteger(n) && n >= 0),
                )
            )
        case "event":
            return "itemId" in data && typeof data.itemId === "string" && "at" in data && Number.isSafeInteger(data.at)
        case "receipt":
        case "warning":
            return (
                "operation" in data &&
                typeof data.operation === "string" &&
                "digest" in data &&
                typeof data.digest === "string" &&
                "outcome" in data &&
                (data.outcome === "warned" || data.outcome === "applied") &&
                "revision" in data &&
                Number.isSafeInteger(data.revision)
            )
        case "intent":
            return (
                "before" in data &&
                typeof data.before === "string" &&
                "after" in data &&
                typeof data.after === "string" &&
                "mutation" in data &&
                !!data.mutation &&
                typeof data.mutation === "object"
            )
        default:
            return false
    }
}

/** One collection, separate from activity retention and orphan recovery. */
export class TodoRow {
    static readonly storage = defineEntity<TodoRow>()({
        schemaId: "task-todos",
        version: 1,
        columns: {
            id: column.text({ primary: true }),
            scope: column.text({ indexed: true }),
            revision: column.integer(),
            value: column.json({ validate: validValue }),
        },
        indexes: [{ name: "todo-scope-revision", fields: ["scope", "revision"] }],
        hydrate: (row) => new TodoRow(row.id, row.scope, row.revision, row.value),
    })

    constructor(
        readonly id: string,
        readonly scope: string,
        readonly revision: number,
        readonly value: Value,
    ) {}
}

const fields = TodoRow.storage.fields
const key = (id: string) => ({ where: eq(fields.id, id), limit: 1 })
const state = (id: string, revision: number, value: Value) => new TodoRow(id, "state", revision, value)

function listRows(list: TodoList, archive: boolean, previous?: TodoList): TodoRow[] {
    const { items, ...metadata } = list
    const ids = items.map((item) => item.id)
    if (new Set(ids).size !== ids.length) throw new Error("Duplicate TODO identity")
    const data = { ...metadata, ids }
    const rows = [
        archive
            ? new TodoRow(`archive:${list.listId}`, "archive", list.revision, { kind: "archive", data })
            : state("current", list.revision, { kind: "current", data }),
    ]
    const prior = new Map(previous?.items.map((item) => [item.id, item]))
    for (const item of items) {
        if (JSON.stringify(prior.get(item.id)) !== JSON.stringify(item)) {
            rows.push(
                new TodoRow(`item:${list.listId}:${item.id}`, `items:${list.listId}`, list.revision, {
                    kind: "item",
                    data: item,
                }),
            )
        }
    }
    return rows
}

export interface TodoPage {
    current?: TodoList
    history: TodoList[]
    next?: number
}

/** Borrows the instance connection; its owner drains operations and closes the database. */
export class TodoRecords {
    private constructor(
        private readonly rows: UnifyStore<TodoRow>,
        private readonly writable: () => boolean,
    ) {}

    static async open(database: TransactionalUnifyStoreDatabase, writable: () => boolean): Promise<TodoRecords | undefined> {
        if (!writable() && !(await database.hasStore(TodoRow))) return undefined
        return new TodoRecords(await database.openStore(TodoRow), writable)
    }

    private async value(id: string) {
        return (await queryRecords(this.rows, key(id)))[0]?.value
    }

    private async list(header: ListHeader): Promise<TodoList> {
        const { ids, ...list } = header
        const rows = await queryRecords(this.rows, { where: eq(fields.scope, `items:${list.listId}`) })
        const items = new Map(rows.flatMap(({ value }) => (value.kind === "item" ? [[value.data.id, value.data] as const] : [])))
        return {
            ...list,
            items: ids.map((id) => {
                const item = items.get(id)
                if (!item) throw new Error("Missing TODO item")
                return item
            }),
        }
    }

    async read(): Promise<TodoList | undefined> {
        const header = await this.value("current")
        if (header?.kind !== "current") return undefined
        const list = await this.list(header.data)
        const latest = await this.value("current")
        if (latest?.kind !== "current" || latest.data.revision !== list.revision) throw new Error("Stale TODO revision")
        return list
    }

    async page(before = Number.MAX_SAFE_INTEGER, signal?: AbortSignal): Promise<TodoPage> {
        signal?.throwIfAborted()
        const current = await this.read()
        const history: TodoList[] = []
        let budget = 256 * 1024
        const rows = await queryRecords(this.rows, {
            where: and(eq(fields.scope, "archive"), lt(fields.revision, before)),
            orderBy: [desc(fields.revision)],
            limit: 21,
        })
        for (const { value } of rows) {
            signal?.throwIfAborted()
            if (value.kind !== "archive") throw new Error("Invalid TODO archive")
            const list = await this.list(value.data)
            budget -= Buffer.byteLength(JSON.stringify(list))
            if (history.length && (budget < 0 || history.length === 20)) break
            history.push(list)
        }
        const latest = await this.value("current")
        if ((latest?.kind === "current" ? latest.data.revision : undefined) !== current?.revision)
            throw new Error("Stale TODO page")
        return { current, history, next: history.length < rows.length ? history.at(-1)?.revision : undefined }
    }

    async removedItem(listId: string, itemId: string) {
        const [row] = await queryRecords(this.rows, key(`item:${listId}:${itemId}`))
        return row?.scope === `removed:${listId}` && row.value.kind === "item" ? row.value.data : undefined
    }

    async events(itemId: string): Promise<TodoEvent[]> {
        const rows = await queryRecords(this.rows, { where: eq(fields.scope, `events:${itemId}`) })
        // A start sampled outside a structural edit follows that revision's ordered tool events.
        const order = (id: string) => (id.startsWith("start:") ? Number.MAX_SAFE_INTEGER : Number(id.split(":")[2]))
        return [...rows]
            .sort((a, b) => a.revision - b.revision || order(a.id) - order(b.id))
            .flatMap(({ value }) => (value.kind === "event" ? [value.data] : []))
    }

    async pending() {
        const value = await this.value("intent")
        return value?.kind === "intent" ? value.data : undefined
    }

    async receipt(operation: string) {
        const value = await this.value(`op:${operation}`)
        return value?.kind === "receipt" ? value.data : undefined
    }

    async warning() {
        const value = await this.value("warning")
        return value?.kind === "warning" ? value.data : undefined
    }

    private async write(expected: number, changes: TodoRow[]) {
        if (!this.writable()) throw new Error("Read-only TODO session")
        await this.rows.transaction(async (tx) => {
            const [current] = await tx.query(key("current"))
            if ((current?.revision ?? 0) !== expected) throw new Error("Stale TODO write")
            if (!this.writable()) throw new Error("Lost TODO ownership")
            await tx.upsert(changes)
            if (!this.writable()) throw new Error("Lost TODO ownership")
        })
    }

    stage(expected: number, intent: TodoIntent | null) {
        return this.write(expected, [state("intent", expected, { kind: "intent", data: intent })])
    }

    warn(receipt: TodoReceipt) {
        return this.write(receipt.revision, [
            state("warning", receipt.revision, { kind: "warning", data: receipt }),
            state(`op:${receipt.operation}`, receipt.revision, { kind: "receipt", data: receipt }),
        ])
    }

    async commit(change: TodoMutation, previous?: TodoList) {
        const { expected, list, events, archive, receipt } = change
        if (list.revision !== expected + 1) throw new Error("Invalid TODO revision")
        const rows = listRows(list, false, previous)
        if (archive) rows.push(...listRows(archive, true))
        for (const item of change.removed ?? []) {
            rows.push(
                new TodoRow(`item:${list.listId}:${item.id}`, `removed:${list.listId}`, list.revision, {
                    kind: "item",
                    data: item,
                }),
            )
        }
        events.forEach((data, index) =>
            rows.push(
                new TodoRow(`event:${list.revision}:${index}`, `events:${data.itemId}`, list.revision, { kind: "event", data }),
            ),
        )
        if (receipt) rows.push(state(`op:${receipt.operation}`, list.revision, { kind: "receipt", data: receipt }))
        rows.push(
            state("warning", list.revision, { kind: "warning", data: null }),
            state("intent", list.revision, { kind: "intent", data: null }),
        )
        await this.write(expected, rows)
    }

    async sample(list: TodoList, previous: TodoList, events: TodoEvent[] = []) {
        if (list.revision !== previous.revision || list.listId !== previous.listId) throw new Error("Stale TODO sample")
        const rows = listRows(list, false, previous)
        for (const data of events) {
            rows.push(new TodoRow(`start:${data.itemId}`, `events:${data.itemId}`, list.revision, { kind: "event", data }))
        }
        await this.write(previous.revision, rows)
    }

    async markRead(page: TodoPage, at: number) {
        const changes: TodoRow[] = []
        for (const list of [...(page.current ? [page.current] : []), ...page.history]) {
            for (const item of list.items) {
                if ((item.lastReadAt ?? -1) >= at) continue
                changes.push(
                    new TodoRow(`item:${list.listId}:${item.id}`, `items:${list.listId}`, list.revision, {
                        kind: "item",
                        data: { ...item, lastReadAt: at },
                    }),
                )
            }
        }
        if (changes.length) await this.write(page.current?.revision ?? 0, changes)
    }
}
