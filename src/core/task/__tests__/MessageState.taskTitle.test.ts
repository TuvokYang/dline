import { UIMessage } from "@core/storage/UIMessage"
import { MessageStateHandler } from "@core/task/message-state"
import type { UiMessage } from "@shared/ExtensionMessage"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { closeInstanceStoragesUnder } from "@/core/storage/instance"

/**
 * Another active task's title is one row of a chat history that can hold tens of
 * thousands of them, and every task lists every other task on each request. The
 * title therefore has to be readable without ordering and merging the whole
 * history, while still following the edits, overlays and rewinds that move it.
 */
describe("task title read", () => {
    let dlineDocsDir: string

    beforeEach(async () => {
        dlineDocsDir = await fs.mkdtemp(path.join(os.tmpdir(), "dline-task-title-"))
        vi.stubEnv("DLINE_DOCS_DIR", dlineDocsDir)
    })

    afterEach(async () => {
        vi.unstubAllEnvs()
        await closeInstanceStoragesUnder(dlineDocsDir)
        await fs.rm(dlineDocsDir, { recursive: true, force: true })
    })

    function titleRow(ts: number, text: string): UiMessage {
        return { ts, type: "say", say: "task", text }
    }

    function feedbackRow(ts: number, text: string): UiMessage {
        return { ts, type: "say", say: "user_feedback", text }
    }

    /**
     * Counts the history rows the handler actually reads.
     *
     * The count is deterministic work, not a duration: a reader that walks the
     * stored sequence hands over one row per stored message, a reader that probes
     * the leading row hands over one. That separates full-history work from a
     * single read without depending on machine speed.
     */
    function countedStore(store: UIMessage, counted: { rows: number }): UIMessage {
        const countRow = <T>(row: T | undefined): T | undefined => {
            if (row !== undefined) counted.rows++
            return row
        }
        const countRows = (rows: ReadonlyArray<UiMessage>): ReadonlyArray<UiMessage> =>
            new Proxy(rows as UiMessage[], {
                get(target, property, receiver) {
                    if (typeof property === "string" && /^(0|[1-9]\d*)$/.test(property)) counted.rows++
                    return Reflect.get(target, property, receiver)
                },
            })
        return new Proxy(store, {
            get(target, property, receiver) {
                if (property === "getAll") return () => countRows(target.getAll())
                if (property === "getAt") return (index: number) => countRow(target.getAt(index))
                if (property === "getByTs") return (ts: number) => countRow(target.getByTs(ts))
                const value = Reflect.get(target, property, receiver)
                return typeof value === "function" ? value.bind(target) : value
            },
        })
    }

    async function openState(taskId: string, rows: UiMessage[]) {
        const writer = await UIMessage.open(taskId)
        await writer.overwrite(rows)
        const counted = { rows: 0 }
        const state = new MessageStateHandler({
            taskId,
            ulid: "test-ulid",
            updateTaskHistory: async () => [],
            uiMessage: countedStore(writer, counted),
        })
        return { state, counted }
    }

    function storedHistory(): UiMessage[] {
        const rows: UiMessage[] = [titleRow(1_000, "Original title")]
        for (let index = 1; index < 400; index++) rows.push(feedbackRow(1_000 + index, `feedback ${index}`))
        return rows
    }

    it("reads the title from the leading row instead of walking the history", async () => {
        const rows = storedHistory()
        const { state, counted } = await openState("title-probe", rows)

        expect(state.getTaskTitleMessage()?.text).toBe("Original title")
        const rowsReadForTitle = counted.rows
        expect(rowsReadForTitle).toBeGreaterThan(0)
        expect(rowsReadForTitle).toBeLessThan(5)

        // The same question asked through the merged history reads every stored
        // row: ordering scans the sequence and the projection copies it.
        counted.rows = 0
        expect(state.clineMessages.find((message) => message.say === "task")?.text).toBe("Original title")
        expect(counted.rows).toBeGreaterThanOrEqual(rows.length)
    })

    it("follows an edit, a transient overlay and a rewind", async () => {
        const { state } = await openState("title-updates", [titleRow(100, "First title"), feedbackRow(200, "hello")])
        expect(state.getTaskTitleMessage()?.text).toBe("First title")

        await state.updateClineMessage(0, { text: "Edited title" })
        expect(state.getTaskTitleMessage()?.text).toBe("Edited title")

        // A held overlay is the row the chat shows for that timestamp.
        state.upsertTransientClineMessage({ ...titleRow(100, "Overlay title"), partial: true })
        expect(state.getTaskTitleMessage()?.text).toBe("Overlay title")

        // Restore drops the superseded continuation's overlays before rebuilding.
        state.clearTransientClineMessages()
        expect(state.getTaskTitleMessage()?.text).toBe("Edited title")

        // Replacing the stored sequence lets the rebuilt task row title it.
        await state.replaceClineMessages([titleRow(300, "Rewound title"), feedbackRow(400, "after")])
        expect(state.getTaskTitleMessage()?.text).toBe("Rewound title")
    })

    it("keeps the earliest task row reachable when it is not the leading row", async () => {
        const { state } = await openState("title-fallback", [feedbackRow(100, "hello"), titleRow(200, "Late title")])
        expect(state.getTaskTitleMessage()?.text).toBe("Late title")

        await state.deleteClineMessage(1)
        expect(state.getTaskTitleMessage()).toBeUndefined()
    })

    it("counts durable and non-overlapping transient messages without materializing the history", async () => {
        const rows = storedHistory()
        const { state, counted } = await openState("message-count-probe", rows)

        expect(state.getMessageCount()).toBe(rows.length)
        expect(counted.rows).toBe(0)

        // An overlay sharing an existing durable timestamp replaces rather than increases the count.
        state.upsertTransientClineMessage({ ...feedbackRow(1_001, "overlay replacement"), partial: true })
        expect(state.getMessageCount()).toBe(rows.length)
        expect(counted.rows).toBeLessThan(5)

        // A purely transient tail row adds one without scanning the full history.
        counted.rows = 0
        state.upsertTransientClineMessage({ ...feedbackRow(9_999, "streaming tail"), partial: true })
        expect(state.getMessageCount()).toBe(rows.length + 1)
        expect(counted.rows).toBeLessThan(5)
    })
})
