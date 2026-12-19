import type { Settings, SettingsKey } from "@shared/storage/state-keys"
import { writeTaskSettingsToStorage } from "../disk"

interface PendingTask {
    keys: Set<SettingsKey>
    writing?: Promise<void>
}

/** One writer per Task document, shared by debounce, explicit commits, close and shutdown. */
export class TaskSettingsWriter {
    private readonly pending = new Map<string, PendingTask>()

    constructor(private readonly cache: ReadonlyMap<string, Partial<Settings>>) {}

    get size(): number {
        return this.pending.size
    }

    has(taskId: string): boolean {
        return this.pending.has(taskId)
    }

    mark(taskId: string, keys: readonly SettingsKey[]): void {
        if (!keys.length) return
        let task = this.pending.get(taskId)
        if (!task) {
            task = { keys: new Set() }
            this.pending.set(taskId, task)
        }
        for (const key of keys) task.keys.add(key)
    }

    async flushAll(): Promise<void> {
        const results = await Promise.allSettled(Array.from(this.pending.keys(), (id) => this.flush(id)))
        const failed = results.find((result) => result.status === "rejected")
        if (failed) throw failed.reason
    }

    async flush(taskId: string): Promise<void> {
        for (;;) {
            const task = this.pending.get(taskId)
            if (!task) return
            task.writing ??= this.commit(taskId, task)
            await task.writing
        }
    }

    private async commit(taskId: string, task: PendingTask): Promise<void> {
        const keys = task.keys
        task.keys = new Set()
        const cache = this.cache.get(taskId)
        const patch: Partial<Settings> = {}
        for (const key of keys) Object.assign(patch, { [key]: cache?.[key] })
        try {
            await writeTaskSettingsToStorage(taskId, patch)
        } catch (error) {
            // Retry the newest values, never the failed snapshot or another Task's keys.
            for (const key of keys) task.keys.add(key)
            throw error
        } finally {
            task.writing = undefined
            if (!task.keys.size) this.pending.delete(taskId)
        }
    }

    /** Normal shutdown flushes first. Test resets may discard uncommitted edits. */
    async dispose(): Promise<void> {
        await Promise.allSettled(Array.from(this.pending.values(), (task) => task.writing))
        this.pending.clear()
    }
}
