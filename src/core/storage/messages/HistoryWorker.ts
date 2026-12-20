import { parentPort } from "node:worker_threads"
import { SqliteUnifyStoreBackend } from "../backend/sqlite/SqliteUnifyStore"
import type { HistoryRead, HistoryReply } from "./HistoryReadPool"
import { UiMessageRowStore } from "./UiMessageRowStore"

const backend = new SqliteUnifyStoreBackend()

async function snapshot({ location, head }: HistoryRead) {
    const database = await backend.open(location, { readonly: true })
    try {
        const store = await UiMessageRowStore.open(database, () => database.close(), undefined, "existing")
        const current = await store.commitLog.head()
        if (current.logId !== head.logId || current.headSeq !== head.headSeq) return undefined
        return await store.readPages(head, (records) => send({ kind: "page", records }))
    } finally {
        await database.close()
    }
}

// A terminal reply acknowledges handle closure. The host publishes only complete, revalidated snapshots.
const port = parentPort!
const send = (message: HistoryReply) => port.postMessage(message)
port.on("message", async (request: HistoryRead) => {
    try {
        const count = await snapshot(request)
        send(count === undefined ? { kind: "changed" } : { kind: "done", count })
    } catch {
        send({ kind: "failed" })
    }
})
