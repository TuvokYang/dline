import { mkdtemp, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, expect, it, vi } from "vitest"
import { ensureInstanceLayout } from "@/core/storage/instance"
import { openUiMessageRows, UI_MESSAGE_WRITER } from "@/core/storage/messages/openUiMessageRows"
import { UiMessageRowStore } from "@/core/storage/messages/UiMessageRowStore"
import { deferred } from "@/core/task/runtime/deferred"
import { HistoryDisplaySession } from "../HistoryDisplaySession"

const task = { id: "promotion", task: "resume", ts: 1, tokensIn: 0, tokensOut: 0, totalCost: 0 }

afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
})

it.each(["scan", "commit"] as const)("promotion only drains a started maintenance writer: %s", async (stage) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "dline-display-"))
    vi.stubEnv("DLINE_DOCS_DIR", root)
    const layout = await ensureInstanceLayout({ taskId: task.id })
    const rows = await openUiMessageRows(layout.root, UI_MESSAGE_WRITER)
    await rows.insert([
        { ordinal: 0, ts: 1, message: { ts: 1, type: "say", say: "text", activityId: "orphan", commandStatus: "running" } },
    ])
    await rows.close()
    const session = new HistoryDisplaySession(task)
    const started = deferred<void>()
    const release = deferred<void>()
    const scan = UiMessageRowStore.prototype.pendingCommands
    const commit = UiMessageRowStore.prototype.settleCommands
    vi.spyOn(session.activityStore, "interruptedIds").mockReturnValue(new Set(["orphan"]))
    vi.spyOn(UiMessageRowStore.prototype, "pendingCommands").mockImplementation(async function (
        this: UiMessageRowStore,
        start,
        end,
    ) {
        const batch = await scan.call(this, start, end)
        if (stage === "scan") {
            started.resolve()
            await release.promise
        }
        return batch
    })
    const writes = vi.spyOn(UiMessageRowStore.prototype, "settleCommands").mockImplementation(async function (
        this: UiMessageRowStore,
        batch,
        signal,
    ) {
        await commit.call(this, batch, signal)
        started.resolve()
        await release.promise
    })
    try {
        await session.load({ ownerless: Promise.resolve(true), stillOwnerless: async () => true })
        await session.fetchMessages(-1, 200)
        await started.promise
        let promoted = false
        const promotion = session.disposeForPromotion().then(() => {
            promoted = true
        })
        await new Promise<void>((resolve) => setImmediate(resolve))
        expect(promoted).toBe(stage === "scan")
        release.resolve()
        await promotion
        await session.whenMaintained()
        expect(writes).toHaveBeenCalledTimes(stage === "scan" ? 0 : 1)
    } finally {
        release.resolve()
        await session.dispose()
        await rm(root, { recursive: true, force: true })
    }
})
