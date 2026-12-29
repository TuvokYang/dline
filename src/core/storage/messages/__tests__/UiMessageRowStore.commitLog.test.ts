import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { build } from "esbuild"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UiMessage } from "@/shared/ExtensionMessage"
import { Logger } from "@/shared/services/Logger"
import type { StoredEntityClass } from "../../backend/api/EntitySchema"
import type { TransactionalUnifyStoreDatabase, UnifyStoreCollectionTransaction } from "../../backend/api/UnifyStore"
import { asc } from "../../backend/api/UnifyStoreQuery"
import { closeInstanceStoragesUnder, ensureInstanceLayout, InstanceDatabase, openInstanceStorage } from "../../instance"
import { databaseLocation, INSTANCE_BACKEND_ENV, InstanceBackend } from "../../instance/InstanceBackends"
import { InstanceLayout } from "../../instance/InstanceLayout"
import { UIMessage } from "../../UIMessage"
import { HistoryReadPool } from "../HistoryReadPool"
import { importLegacyUiMessages } from "../importLegacyUiMessages"
import { openStoredUiMessageRows, UI_MESSAGE_READER, UI_MESSAGE_WRITER } from "../openUiMessageRows"
import { subscribeUiMessageCommits, UiMessageRowStore } from "../UiMessageRowStore"
import {
    encodeUiMessage,
    UiMessageAttachmentRow,
    UiMessageCommitRow,
    UiMessageCommitStateRow,
    type UiMessageRecord,
    UiMessageRow,
} from "../UiMessageRows"

function say(ts: number, text = `row ${ts}`, extra: Partial<UiMessage> = {}): UiMessage {
    return { ts, type: "say", say: "text", text, ...extra } as UiMessage
}

function record(ordinal: number, message: UiMessage): UiMessageRecord {
    return { ordinal, ts: message.ts, message }
}

/** Ordinal i holds ts 1000 + 10 * i, so every row keeps the order. */
function rows(count: number, from = 0): UiMessageRecord[] {
    return Array.from({ length: count }, (_, index) => record(from + index, say(1_000 + (from + index) * 10)))
}

interface ReadCounter {
    rows: number
}

/** Counts every record a transaction reads, across all collections. */
function countingReads(database: TransactionalUnifyStoreDatabase, counter: ReadCounter): TransactionalUnifyStoreDatabase {
    return {
        hasStore: (entity) => database.hasStore(entity),
        openStore: (entity) => database.openStore(entity),
        collections: () => database.collections(),
        close: () => database.close(),
        transaction: (operation) =>
            database.transaction((transaction) =>
                operation({
                    store: <TEntity extends object>(
                        entity: StoredEntityClass<TEntity>,
                    ): UnifyStoreCollectionTransaction<TEntity> => {
                        const store: UnifyStoreCollectionTransaction<TEntity> = transaction.store(entity)
                        const counted: UnifyStoreCollectionTransaction<TEntity> = {
                            query: async (query) => {
                                const records = await store.query(query)
                                counter.rows += records.length
                                return records
                            },
                            insert: (records) => store.insert(records),
                            upsert: (records) => store.upsert(records),
                            replaceAll: (records) => store.replaceAll(records),
                            deleteWhere: (where) => store.deleteWhere(where),
                        }
                        return counted
                    },
                }),
            ),
    }
}

describe("SQLite history snapshots", () => {
    let root: string

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "dline-readers-"))
        vi.stubEnv(INSTANCE_BACKEND_ENV, InstanceBackend.Sqlite)
    })

    afterEach(async () => {
        await closeInstanceStoragesUnder(root)
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
    })

    it("loads ordered rows and attachments off-thread but rejects a same-length replacement before publication", async () => {
        const worker = path.join(root, "reader.cjs")
        await build({
            entryPoints: [path.resolve(__dirname, "../HistoryWorker.ts")],
            bundle: true,
            platform: "node",
            outfile: worker,
        })
        const pool = new HistoryReadPool(worker)
        const storage = openInstanceStorage(root)
        const database = await storage.openDatabase(InstanceDatabase.Messages, UI_MESSAGE_WRITER)
        const location = storage.layout.database(InstanceDatabase.Messages)
        const items = rows(1100)
        items[129] = record(129, say(items[129].ts, "before", { files: ["one", "two"] }))
        const updated = record(129, say(items[129].ts, "after", { images: ["image"] }))
        let snapshot: UiMessageRecord[] | undefined
        const store = await UiMessageRowStore.open(
            database,
            () => storage.close(),
            root,
            "create",
            async (head) => {
                snapshot = await pool.read({ location, head })
                await store.replaceAll([...items.slice(0, 129), updated, ...items.slice(130)])
                return snapshot
            },
        )
        try {
            await store.insert(items)
            const original = await store.commitLog.head()
            const result = await store.query()
            expect(snapshot).toEqual(items)
            expect(result.records[129]).toEqual(updated)
            expect(await pool.read({ location, head: original })).toBeUndefined()
            expect((await pool.read({ location, head: await store.commitLog.head() }))?.[129]).toEqual(updated)
        } finally {
            pool.dispose()
            await store.close()
        }
    })

    it("falls back to committed data if the worker exits before replying", async () => {
        const worker = path.join(root, "exit.cjs")
        await writeFile(
            worker,
            `require('node:worker_threads').parentPort.postMessage({kind: 'page', records: [{ordinal: 9000}]}); process.exit(0)`,
        )
        const pool = new HistoryReadPool(worker)
        const storage = openInstanceStorage(root)
        const database = await storage.openDatabase(InstanceDatabase.Messages, UI_MESSAGE_WRITER)
        const location = storage.layout.database(InstanceDatabase.Messages)
        const items = rows(1024)
        const store = await UiMessageRowStore.open(
            database,
            () => storage.close(),
            root,
            "create",
            (head) => storage.withReader(() => pool.read({ location, head })),
        )
        try {
            await store.insert(items)
            expect((await store.query()).records).toEqual(items)
        } finally {
            pool.dispose()
            await store.close()
        }
    })

    it("holds task deletion until auxiliary readers release and refuses late admission", async () => {
        const storage = openInstanceStorage(root)
        let release!: () => void
        const barrier = new Promise<void>((resolve) => {
            release = resolve
        })
        const reading = storage.withReader(() => barrier)
        let closed = false
        const closing = closeInstanceStoragesUnder(root).then(() => {
            closed = true
        })
        try {
            await expect(storage.withReader(async () => undefined)).rejects.toThrow()
            await new Promise<void>((resolve) => setImmediate(resolve))
            expect(closed).toBe(false)
        } finally {
            release()
            await Promise.all([reading, closing])
        }
        expect(closed).toBe(true)
    })
})

describe.each([InstanceBackend.Sqlite, InstanceBackend.Jsonl])("UiMessageRowStore commit log on %s", (backend) => {
    let documentsRoot: string

    beforeEach(async () => {
        documentsRoot = await mkdtemp(path.join(os.tmpdir(), "dline-commit-log-"))
        vi.stubEnv("DLINE_DOCS_DIR", documentsRoot)
        vi.stubEnv(INSTANCE_BACKEND_ENV, backend)
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await closeInstanceStoragesUnder(documentsRoot)
        vi.unstubAllEnvs()
        await rm(documentsRoot, { recursive: true, force: true })
    })

    async function open(taskId: string, counter?: ReadCounter) {
        const layout = await ensureInstanceLayout({ taskId })
        const storage = openInstanceStorage(layout.root)
        const raw = await storage.openDatabase(InstanceDatabase.Messages, UI_MESSAGE_WRITER)
        const database = counter ? countingReads(raw, counter) : raw
        const store = await UiMessageRowStore.open(database, () => storage.close(), layout.root)
        const commits = await raw.openStore(UiMessageCommitRow)
        const entries = async () =>
            (await commits.query({ orderBy: [asc(UiMessageCommitRow.storage.fields.seq)] })).records.map((entry) => ({
                seq: entry.seq,
                firstChangedOrdinal: entry.firstChangedOrdinal,
                committedLength: entry.committedLength,
                tsViolation: entry.tsViolation,
            }))
        return { root: layout.root, store, entries, database: raw }
    }

    /** Creates `messages.db` holding only what `create` opens, as an older or partial writer left it. */
    async function writeCollections(
        taskId: string,
        create: (database: TransactionalUnifyStoreDatabase) => Promise<void>,
    ): Promise<string> {
        const layout = await ensureInstanceLayout({ taskId })
        const storage = openInstanceStorage(layout.root)
        await create(await storage.openDatabase(InstanceDatabase.Messages, UI_MESSAGE_WRITER))
        await storage.close()
        return layout.root
    }

    async function storedCollections(root: string): Promise<string[]> {
        const storage = openInstanceStorage(root)
        try {
            const database = await storage.openDatabase(InstanceDatabase.Messages, UI_MESSAGE_WRITER)
            return (await database.collections()).map((collection) => collection.schemaId).sort()
        } finally {
            await storage.close()
        }
    }

    it("reuses only the stable committed tail and refreshes row identity and count across another handle", async () => {
        const { store } = await open("window-tail")
        const original = rows(205)
        await store.insert(original)
        const reader = await UIMessage.openWindow("window-tail")
        const read = vi.spyOn(UiMessageRowStore.prototype, "readRange")
        try {
            await reader.getLatest(200)
            const synthetic = say(9999, "synthetic")
            const page = await reader.getPage(-1, 200, synthetic)
            expect(page.startIndex).toBe(6)
            expect(page.messages[0].messageIndex).toBe(6)
            expect(page.messages.at(-1)).toEqual(synthetic)
            expect(page.messages.at(-1)?.messageIndex).toBeUndefined()
            expect(read).toHaveBeenCalledTimes(1)
            await reader.getLatest(200)
            await store.replaceAll([...original.slice(0, -1), record(204, say(3040, "updated"))])
            expect((await reader.getPage(-1, 1)).messages[0]).toMatchObject({ messageIndex: 204, text: "updated" })
            await reader.getLatest(200)
            await store.insert([record(205, say(3050, "new"))])
            expect(await reader.getPage(-1, 1)).toMatchObject({ totalCount: 206, startIndex: 205, messages: [{ text: "new" }] })
            expect((await reader.getPage(0, 1)).messages[0]).toMatchObject({ messageIndex: 0, ts: 1000 })
        } finally {
            await reader.close()
            await store.close()
        }
    })

    it("yields between committed batches and never combines revisions or assigns transient source positions", async () => {
        const { store } = await open("ordered")
        const items = rows(310)
        await store.insert(items)
        let yielded = false
        setImmediate(() => {
            yielded = true
        })
        const result = await store.query()
        expect(yielded).toBe(true)
        expect(result.records.map((row) => row.ts)).toEqual(items.map((row) => row.ts))
        await store.insert([record(310, say(1000, "duplicate"))])
        expect(await store.sourceOrdinals([1000, 1010, 1000, 8888])).toEqual(
            new Map([
                [1000, 310],
                [1010, 1],
            ]),
        )
        await store.close()
    })

    it("rechecks interrupted activity identity in the commit and preserves attachments, completed rows and cancellation", async () => {
        const { store } = await open("commands")
        const commands = ["a", "b", "c"].map((activityId, i) =>
            record(i, say(10 + i, "cmd", { activityId, commandStatus: "running", files: ["file.txt"] })),
        )
        await store.insert(commands)
        const pending = await store.pendingCommands(0, 3)
        await store.replaceAll([
            commands[0],
            record(1, say(11, "replacement", { activityId: "other", commandStatus: "running" })),
            record(2, say(12, "finished", { activityId: "c", commandStatus: "completed" })),
        ])
        const before = await store.commitLog.head()
        await store.settleCommands(pending, AbortSignal.abort())
        expect(await store.commitLog.head()).toEqual(before)
        const signal = new AbortController().signal
        await store.settleCommands(pending, signal)
        await store.settleCommands(pending, signal)
        expect((await store.commitLog.head()).headSeq).toBe(before.headSeq + 1)
        expect((await store.readRange(0, 3)).map((row) => row.message)).toMatchObject([
            { commandStatus: "interrupted", files: ["file.txt"] },
            { commandStatus: "running" },
            { commandStatus: "completed" },
        ])
        await store.close()
    })

    it("reopens the first task with its attachments and index after startup hooks leave the visible window", async () => {
        const taskId = "task-after-hooks"
        const { store } = await open(taskId)
        const title = say(40, "Review README.md", { say: "task", files: ["README.md"] })
        await store.insert([
            record(0, say(10, "TaskStart", { say: "hook_status" })),
            record(1, say(20, "starting", { say: "hook_output_stream" })),
            record(2, say(30, "done", { say: "hook_output_stream" })),
            record(3, title),
            record(4, say(50, "Later task", { say: "task" })),
            ...rows(201, 5),
        ])
        await store.close()

        const reader = await UIMessage.openWindow(taskId)
        try {
            expect((await reader.getLatest(200))[0].messageIndex).toBe(6)
            expect(await reader.getTaskTitle()).toMatchObject({ ...title, messageIndex: 3 })
            expect((await reader.getPage(0, 1)).messages[0].say).toBe("hook_status")
        } finally {
            await reader.close()
        }
    })

    it("reads a history written before the commit log as an empty log and leaves its schema unchanged", async () => {
        const root = await writeCollections("task-before-log", async (database) => {
            await database.openStore(UiMessageRow)
            await database.openStore(UiMessageAttachmentRow)
        })
        const before = await storedCollections(root)
        expect(before).toEqual([UiMessageAttachmentRow.storage.schemaId, UiMessageRow.storage.schemaId].sort())

        const reader = await openStoredUiMessageRows(root)
        if (!reader) throw new Error("the stored rows were not opened")
        expect(await reader.count()).toBe(0)
        expect(await reader.commitLog.head()).toEqual({ logId: null, headSeq: 0, violationTs: null })
        expect(await reader.commitLog.since(0)).toMatchObject({ headSeq: 0, minFirstChangedOrdinal: null })
        await reader.close()

        expect(await storedCollections(root)).toEqual(before)
    })

    it("adopts the commit log once the writer creates it, so a held reader keeps following commits", async () => {
        const root = await writeCollections("task-adopt-log", async (database) => {
            await database.openStore(UiMessageRow)
            await database.openStore(UiMessageAttachmentRow)
        })
        const reader = await openStoredUiMessageRows(root)
        if (!reader) throw new Error("the stored rows were not opened")
        expect((await reader.commitLog.head()).headSeq).toBe(0)

        const { store: writer } = await open("task-adopt-log")
        await writer.insert(rows(2))
        await writer.insert(rows(1, 2))

        const head = await reader.commitLog.head()
        expect(head.logId).not.toBeNull()
        expect(head.headSeq).toBe(2)
        expect(await reader.commitLog.since(1)).toMatchObject({ headSeq: 2, minFirstChangedOrdinal: 2 })
        await reader.close()
    })

    it("reads the commit log without opening a transaction, which on JSONL would take the writer lock", async () => {
        const { root, store: writer } = await open("task-reader-log")
        await writer.insert(rows(3))
        await writer.insert(rows(1, 3))
        await writer.close()

        const storage = openInstanceStorage(root)
        const raw = await storage.openDatabase(InstanceDatabase.Messages, UI_MESSAGE_READER)
        const readOnly: TransactionalUnifyStoreDatabase = {
            hasStore: (entity) => raw.hasStore(entity),
            openStore: (entity) => raw.openStore(entity),
            collections: () => raw.collections(),
            close: () => raw.close(),
            transaction: () => Promise.reject(new Error("a reader opened a transaction")),
        }
        const reader = await UiMessageRowStore.open(readOnly, () => storage.close(), root, "existing")

        expect(await reader.commitLog.since(0)).toMatchObject({ headSeq: 2, minFirstChangedOrdinal: 0, tsViolation: null })
        expect(await reader.commitLog.since(1)).toMatchObject({ headSeq: 2, minFirstChangedOrdinal: 3 })
        await reader.close()
    })

    it("treats a messages.db without its chat row collections as holding no rows and creates none", async () => {
        const root = await writeCollections("task-partial", async (database) => {
            await database.openStore(UiMessageCommitStateRow)
        })
        const before = await storedCollections(root)

        expect(await openStoredUiMessageRows(root)).toBeUndefined()

        expect(await storedCollections(root)).toEqual(before)
    })

    it("appends one entry per row transaction with the first ordinal it changed", async () => {
        const { store, entries } = await open("task-kinds")

        await store.insert(rows(3))
        await store.insert(rows(1, 3))
        await store.replaceTail({
            durableCount: 4,
            expectedTailTimestamps: [1_020, 1_030],
            replacedCount: 1,
            entries: [say(1_030, "final")],
        })
        await store.replaceAll([...rows(2), record(2, say(1_020, "edited")), ...rows(1, 3)], { firstChangedIndex: 2 })
        await store.replaceAll(rows(2))
        await store.transaction((transaction) => transaction.insert(rows(1, 2)))

        expect(await entries()).toEqual([
            { seq: 1, firstChangedOrdinal: 0, committedLength: 3, tsViolation: null },
            { seq: 2, firstChangedOrdinal: 3, committedLength: 4, tsViolation: null },
            { seq: 3, firstChangedOrdinal: 3, committedLength: 4, tsViolation: null },
            { seq: 4, firstChangedOrdinal: 2, committedLength: 4, tsViolation: null },
            { seq: 5, firstChangedOrdinal: 0, committedLength: 2, tsViolation: null },
            { seq: 6, firstChangedOrdinal: 2, committedLength: 3, tsViolation: null },
        ])
        const since = await store.commitLog.since(3)
        expect(since).toMatchObject({ headSeq: 6, minFirstChangedOrdinal: 0, tsViolation: null, violationTs: null })
        expect((await store.commitLog.since(5)).minFirstChangedOrdinal).toBe(2)
        expect((await store.commitLog.since(6)).minFirstChangedOrdinal).toBeNull()
    })

    it("appends no entry for a refused tail, a read-only transaction or a failed transaction", async () => {
        const { store, entries } = await open("task-noop")
        await store.insert(rows(2))

        expect(
            await store.replaceTail({ durableCount: 2, expectedTailTimestamps: [9], replacedCount: 1, entries: [say(9)] }),
        ).toBe(false)
        await store.transaction((transaction) => transaction.query())
        await expect(
            store.transaction(async (transaction) => {
                await transaction.insert(rows(1, 2))
                throw new Error("abort")
            }),
        ).rejects.toThrow()
        await expect(store.insert(rows(1, 1))).rejects.toThrow()

        expect((await entries()).map((entry) => entry.seq)).toEqual([1])
        expect((await store.commitLog.head()).headSeq).toBe(1)
        expect((await store.query()).records).toHaveLength(2)
    })

    it("logs a legacy import as one commit from ordinal 0", async () => {
        const { root, store, entries } = await open("task-legacy")
        const legacy = [say(1_000), say(1_010), say(1_020)]
        await writeFile(path.join(root, "ui_messages.jsonl"), `${legacy.map((message) => JSON.stringify(message)).join("\n")}\n`)

        await importLegacyUiMessages(root, store)

        expect(await entries()).toEqual([{ seq: 1, firstChangedOrdinal: 0, committedLength: 3, tsViolation: null }])
    })

    it("keeps the log bounded, never under-reports through the floor, and keeps the first violation", async () => {
        const retention = 1_024
        const { root, store, entries, database } = await open("task-retention")
        await store.insert(rows(1))
        await store.insert([record(1, say(900))]) // violation: 900 after 1000
        await store.replaceAll(rows(2), { firstChangedIndex: 1 }) // repair
        const { logId, headSeq, violationTs } = await store.commitLog.head()
        if (!logId) throw new Error("missing commit log after three commits")

        // Seed only the routine appends below the boundary. The writer must still trim every overflow.
        const history = rows(retention - 1 - headSeq, 2)
        await database.transaction(async (tx) => {
            await tx.store(UiMessageRow).insert(history.map(({ ordinal, message }) => encodeUiMessage(message, ordinal).row))
            const commits = history.map(
                ({ ordinal }, index) => new UiMessageCommitRow(headSeq + index + 1, ordinal, ordinal + 1, null),
            )
            await tx.store(UiMessageCommitRow).insert(commits)
            const state = new UiMessageCommitStateRow(logId, retention - 1, 0, null, violationTs)
            await tx.store(UiMessageCommitStateRow).upsert([state])
        })

        await store.insert(rows(1, retention - 2))
        const full = await entries()
        expect(full).toHaveLength(retention)
        expect(full[0].seq).toBe(1)
        expect(full.at(-1)?.seq).toBe(retention)
        expect(await store.commitLog.since(0)).toMatchObject({ headSeq: retention, tsViolation: 900 })

        await store.insert(rows(1, retention - 1))
        expect((await entries())[0].seq).toBe(2)
        await store.insert(rows(1, retention))
        await store.insert(rows(1, retention + 1))
        const kept = await entries()
        expect(kept).toHaveLength(retention)
        expect(kept[0].seq).toBe(4)
        expect(kept.at(-1)?.seq).toBe(retention + 3)
        await store.close()

        const reopened = await openStoredUiMessageRows(root)
        if (!reopened) throw new Error("the stored rows were not opened")
        try {
            const log = reopened.commitLog
            expect(await log.head()).toEqual({ logId, headSeq: retention + 3, violationTs: 900 })
            expect(await log.since(0)).toMatchObject({ minFirstChangedOrdinal: 0, tsViolation: null })
            expect(await log.since(3)).toMatchObject({ minFirstChangedOrdinal: 2, tsViolation: null })
            expect((await log.since(retention - 7)).minFirstChangedOrdinal).toBe(retention - 8)
        } finally {
            await reopened.close()
        }
    })

    it("keeps the log identity across reopen and gives a replaced messages.db a new one", async () => {
        const first = await open("task-identity")
        await first.store.insert(rows(1))
        const { logId } = await first.store.commitLog.head()
        expect(logId).toEqual(expect.any(String))
        await first.store.close()

        const reopened = await open("task-identity")
        await reopened.store.insert(rows(1, 1))
        expect(await reopened.store.commitLog.head()).toMatchObject({ logId, headSeq: 2 })
        await reopened.store.close()
        await closeInstanceStoragesUnder(documentsRoot)

        const location = databaseLocation(new InstanceLayout(reopened.root), InstanceDatabase.Messages, backend)
        for (const suffix of ["", "-wal", "-shm"]) await rm(`${location}${suffix}`, { recursive: true, force: true })

        const replaced = await open("task-identity")
        expect(await replaced.store.commitLog.head()).toEqual({ logId: null, headSeq: 0, violationTs: null })
        await replaced.store.insert(rows(1))
        const fresh = await replaced.store.commitLog.head()
        expect(fresh.headSeq).toBe(1)
        expect(fresh.logId).not.toBe(logId)
    })

    it("flags a ts that does not increase, reports only the ts at debug level, and still writes the rows", async () => {
        const debug = vi.spyOn(Logger, "debug").mockImplementation(() => undefined)
        const warn = vi.spyOn(Logger, "warn").mockImplementation(() => undefined)
        const { store, entries } = await open("task-ts-order")
        await store.insert(rows(2)) // 1000, 1010
        await store.insert([record(2, say(1_010, "same ts"))])

        expect((await entries()).at(-1)?.tsViolation).toBe(1_010)
        expect((await store.query()).records).toHaveLength(3)
        const reports = debug.mock.calls.filter(([line]) => String(line).includes("UiMessageTsOrderViolation"))
        expect(reports).toEqual([["[messages.db] UiMessageTsOrderViolation: ts=1010"]])
        expect(warn.mock.calls.filter(([line]) => String(line).includes("UiMessageTsOrderViolation"))).toEqual([])
        expect(await store.commitLog.head()).toMatchObject({ violationTs: 1_010 })
    })

    it("raises nothing when a partial row becomes final or a say becomes an ask at the same ordinal", async () => {
        const debug = vi.spyOn(Logger, "debug").mockImplementation(() => undefined)
        const warn = vi.spyOn(Logger, "warn").mockImplementation(() => undefined)
        const { store, entries } = await open("task-ts-same-ordinal")
        await store.insert([...rows(2), record(2, say(1_020, "partial", { partial: true }))])

        await store.replaceTail({
            durableCount: 3,
            expectedTailTimestamps: [1_010, 1_020],
            replacedCount: 1,
            entries: [say(1_020, "final", { partial: false })],
        })
        await store.replaceTail({
            durableCount: 3,
            expectedTailTimestamps: [1_010, 1_020],
            replacedCount: 1,
            entries: [{ ts: 1_020, type: "ask", ask: "followup", text: "question" } as UiMessage],
        })

        expect((await entries()).map((entry) => entry.tsViolation)).toEqual([null, null, null])
        expect(debug.mock.calls.filter(([line]) => String(line).includes("UiMessageTsOrderViolation"))).toEqual([])
        expect(warn.mock.calls.filter(([line]) => String(line).includes("UiMessageTsOrderViolation"))).toEqual([])
        expect(await store.commitLog.head()).toMatchObject({ violationTs: null })
    })

    it("wakes subscribers of the root once per committed row transaction", async () => {
        const { root, store } = await open("task-signal")
        const other = await open("task-signal-other")
        let wakeups = 0
        let otherWakeups = 0
        const stop = subscribeUiMessageCommits(root, () => {
            wakeups++
        })
        subscribeUiMessageCommits(other.root, () => {
            otherWakeups++
        })
        subscribeUiMessageCommits(root, () => {
            throw new Error("listener failure stays with the listener")
        })
        vi.spyOn(Logger, "warn").mockImplementation(() => undefined)

        const legacy = [say(1_000), say(1_010)]
        await writeFile(path.join(root, "ui_messages.jsonl"), `${legacy.map((message) => JSON.stringify(message)).join("\n")}\n`)
        await importLegacyUiMessages(root, store)
        expect(wakeups).toBe(1)

        await store.insert(rows(1, 2))
        await store.transaction((transaction) => transaction.insert(rows(1, 3)))
        await store.transaction((transaction) => transaction.query())
        await expect(
            store.transaction(async (transaction) => {
                await transaction.insert(rows(1, 4))
                throw new Error("abort")
            }),
        ).rejects.toThrow()
        expect(wakeups).toBe(3)

        stop()
        await store.insert(rows(1, 4))
        expect(wakeups).toBe(3)
        expect(otherWakeups).toBe(0)
    })

    it("reads a constant number of rows per commit whatever the history length", async () => {
        async function readsPerAppend(taskId: string, historyLength: number): Promise<number[]> {
            const counter: ReadCounter = { rows: 0 }
            const { store } = await open(taskId, counter)
            await store.insert(rows(historyLength))
            const measured: number[] = []
            counter.rows = 0
            await store.insert(rows(1, historyLength))
            measured.push(counter.rows)
            counter.rows = 0
            await store.replaceTail({
                durableCount: historyLength + 1,
                expectedTailTimestamps: [1_000 + historyLength * 10],
                replacedCount: 1,
                entries: [say(1_000 + historyLength * 10, "final")],
            })
            // The tail check of replaceTail itself reads the one expected row.
            measured.push(counter.rows - 1)
            return measured
        }

        const short = await readsPerAppend("task-reads-short", 20)
        const long = await readsPerAppend("task-reads-long", 600)
        expect(long).toEqual(short)
        for (const reads of long) expect(reads).toBeLessThanOrEqual(3)
    }, 60_000)
})
