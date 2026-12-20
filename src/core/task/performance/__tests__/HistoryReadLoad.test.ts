import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { DatabaseSync, StatementSync } from "node:sqlite"
import { prioritizeInput } from "@core/IdlePreparation"
import { SqliteUnifyStoreBackend } from "@core/storage/backend/sqlite/SqliteUnifyStore"
import { UiMessageRowStore } from "@core/storage/messages/UiMessageRowStore"
import { expect, it, vi } from "vitest"
import { taskPayloadRef } from "../../stores/payload/TaskPayloadRef"
import { PayloadRow } from "../../stores/sqlite/entities"
import { SqliteTaskPayloadStore } from "../../stores/sqlite/TaskJournalStores"

it.runIf(process.env.DLINE_PERF_GATES === "1")("reads 6000 payloads and 200 ordinals without per-record statistics", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dline-history-load-"))
    const backend = new SqliteUnifyStoreBackend()
    const opened: UiMessageRowStore[] = []
    try {
        const data = Array.from({ length: 6000 }, (_, ordinal) => ({
            ordinal,
            ts: ordinal + 1,
            message: { ts: ordinal + 1, type: "say" as const, say: "text" as const, text: `${ordinal}-${"x".repeat(800)}` },
        }))
        const blobs = data.map(({ message }) => {
            const bytes = new TextEncoder().encode(JSON.stringify(message))
            return new PayloadRow(taskPayloadRef(bytes), bytes)
        })
        const payloads: SqliteTaskPayloadStore[] = []
        for (let i = 0; i < 4; i++) {
            const db = await backend.open(path.join(root, `${i}.db`))
            const store = await UiMessageRowStore.open(db, () => db.close())
            opened.push(store)
            await store.insert(data)
            const payloadStore = await db.openStore(PayloadRow)
            await payloadStore.insert(blobs)
            payloads.push(new SqliteTaskPayloadStore(payloadStore))
        }
        const timestamps = data.slice(-200).map((row) => row.ts)
        const refs = blobs.map((blob) => blob.ref)
        for (const count of [1, 4]) {
            const tasks = opened.slice(0, count)
            for (const op of ["rows", "input", "ordinals", "payloads"]) {
                const elapsed: number[] = []
                const immediate: number[] = []
                let sql = 0
                let prepares = 0
                // Only instrument the counting pass. The remaining samples run without spies.
                let countingMs = 0
                let fetchMs = 0
                const prepare = vi.spyOn(DatabaseSync.prototype, "prepare")
                const fetch = StatementSync.prototype.all
                const all = vi.spyOn(StatementSync.prototype, "all").mockImplementation(function (
                    this: StatementSync,
                    ...args: Parameters<StatementSync["all"]>
                ) {
                    const start = performance.now()
                    const result = fetch.apply(this, args)
                    fetchMs += performance.now() - start
                    return result
                })
                const get = vi.spyOn(StatementSync.prototype, "get")
                for (let i = 0; i < 6; i++) {
                    const start = performance.now()
                    const tick = new Promise<number>((resolve) => setImmediate(() => resolve(performance.now() - start)))
                    const results = await Promise.all(
                        tasks.map(async (store, index) => {
                            if (op === "rows") return (await store.query()).records.length
                            if (op === "input") return (await prioritizeInput(() => store.query())).records.length
                            if (op === "ordinals") return (await store.sourceOrdinals(timestamps)).size
                            const bytes = await payloads[index].readMany(refs)
                            return bytes.map((value) => JSON.parse(Buffer.from(value).toString())).length
                        }),
                    )
                    const duration = performance.now() - start
                    const delay = await tick
                    expect(results).toEqual(tasks.map(() => (op === "ordinals" ? 200 : 6000)))
                    if (i === 0) {
                        countingMs = duration
                        sql = (all.mock.calls.length + get.mock.calls.length) / count
                        prepares = prepare.mock.calls.length / count
                        vi.restoreAllMocks()
                    } else {
                        elapsed.push(duration)
                        immediate.push(delay)
                    }
                }
                expect(sql).toBeGreaterThan(0)
                expect(sql).toBeLessThan(200)
                expect(prepares).toBeLessThan(200)
                console.log({
                    count,
                    op,
                    sql,
                    prepares,
                    countingMs,
                    fetchMs,
                    elapsed: elapsed.sort((a, b) => a - b)[2],
                    immediate: immediate.sort((a, b) => a - b)[2],
                })
            }
        }
    } finally {
        vi.restoreAllMocks()
        await Promise.all(opened.map((store) => store.close()))
        await rm(root, { recursive: true, force: true })
    }
})
