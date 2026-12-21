import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises"
import path from "node:path"
import { TaskActivityPersistence } from "@core/task/activity/TaskActivityPersistence"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TodoList, TodoMutation } from "../activities/TodoRecords"
import { closeInstanceStoragesUnder, hasOpenInstanceStoragesUnder } from "../instance"

let root: string
beforeEach(async () => {
    await mkdir("tmp", { recursive: true })
    root = await mkdtemp(path.resolve("tmp", "todos-"))
    vi.stubEnv("DLINE_DOCS_DIR", root)
})
afterEach(async () => {
    await closeInstanceStoragesUnder(root)
    await rm(root, { recursive: true, force: true })
    vi.unstubAllEnvs()
})

function update(expected = 0): TodoMutation {
    const list: TodoList = {
        listId: "plan",
        revision: expected + 1,
        markdown: "# Plan\n- [x] Same\n- [ ] Same",
        current: 1,
        elapsedMs: 1500,
        lastCompletionMs: 1000,
        items: [
            { id: "a", text: "Same", checked: true, startedAt: 200, completedAt: 1200, endedAt: 1200, elapsedMs: 1000 },
            { id: "b", text: "Same", checked: false, startedAt: 1200, elapsedMs: 500 },
        ],
    }
    return {
        expected,
        list,
        events: [
            {
                itemId: "a",
                kind: "completed",
                at: 1200,
                source: {
                    turnId: "turn-7",
                    blockId: "b-3",
                    generation: 2,
                    functionId: "call-2",
                    attempt: "try-1",
                    tool: "read_file",
                    index: 0,
                },
            },
        ],
    }
}

describe.each(["sqlite", "jsonl"])("Task activity persistence: %s", (backend) => {
    beforeEach(() => {
        vi.stubEnv("DLINE_INSTANCE_STORAGE_BACKEND", backend)
    })

    it("keeps independent item identities, history, source and the last read after reopening", async () => {
        const owner = new TaskActivityPersistence("test")
        const records = await owner.todos(() => true)
        await records.commit(update())
        const page = await records.page()
        await records.markRead(page, 1800)
        expect(await owner.load()).toEqual([])
        await owner.close()
        expect(hasOpenInstanceStoragesUnder(root)).toBe(false)
        const saved = (await TaskActivityPersistence.readTodos("test")).current!
        expect(saved.items.map((item) => [item.id, item.completedAt, item.lastReadAt])).toEqual([
            ["a", 1200, 1800],
            ["b", undefined, 1800],
        ])
        const next = new TaskActivityPersistence("test")
        const reopened = await next.todos(() => true)
        expect((await reopened.events("a")).map((event) => event.source?.turnId)).toEqual(["turn-7"])
        expect(await reopened.events("b")).toEqual([])
        await reopened.commit({
            expected: 1,
            archive: saved,
            list: { ...saved, revision: 2, listId: "next", items: [], markdown: "", current: null },
            events: [],
        })
        await next.close()
        const history = await TaskActivityPersistence.readTodos("test")
        expect(history.history).toEqual([saved])
        expect(history.current?.listId).toBe("next")
        expect(hasOpenInstanceStoragesUnder(root)).toBe(false)
    })

    it("never creates a missing history and rolls back a lost owner after staging changes", async () => {
        expect(await TaskActivityPersistence.readTodos("test")).toEqual({ history: [] })
        expect(await readdir(root)).toEqual([])
        const owner = new TaskActivityPersistence("test")
        await expect(owner.todos(() => false)).rejects.toThrow(/Read-only/)
        let allowed = true
        const records = await owner.todos(() => allowed)
        await records.commit(update())
        const other = new TaskActivityPersistence("test")
        const intruder = await other.todos(() => true)
        await expect(intruder.commit(update(1))).rejects.toThrow(/WriterConflict/)
        await other.close()
        await expect(records.commit(update())).rejects.toThrow(/Stale/)
        const owned = vi.fn(() => true)
        const failing = await owner.todos(owned)
        // Lose the lease between the staged upsert and physical commit.
        owned.mockReturnValueOnce(true).mockReturnValueOnce(true).mockReturnValue(false)
        await expect(failing.commit(update(1))).rejects.toThrow(/ownership/)
        allowed = false
        await expect(records.commit(update(1))).rejects.toThrow(/Read-only/)
        await owner.close()
        expect((await TaskActivityPersistence.readTodos("test")).current?.revision).toBe(1)
        expect(hasOpenInstanceStoragesUnder(root)).toBe(false)
    })
})
