import type { TodoEvent, TodoList } from "@core/storage/activities/TodoRecords"
import type { FocusChainTiming } from "@shared/focus-chain-utils"

export interface ClockSample {
    wall: number
    monotonic: number
}

/** Charge only the previously running interval, never a wall-clock gap across openings. */
export function advanceClock(list: TodoList, now: ClockSample, since?: number): TodoList {
    if (since === undefined || list.current === null) return list
    const index = list.current
    const delta = Math.max(0, Math.floor(now.monotonic) - Math.floor(since))
    const items = [...list.items]
    const item = items[index]
    items[index] = { ...item, elapsedMs: (item.elapsedMs ?? 0) + delta, sampledAt: now.wall }
    return { ...list, items, elapsedMs: list.elapsedMs + delta }
}

export function startItem(list: TodoList, now: ClockSample, events: TodoEvent[]): TodoList {
    if (list.current === null) return list
    const item = list.items[list.current]
    if (item.startedAt !== undefined) return list
    const items = [...list.items]
    items[list.current] = { ...item, startedAt: now.wall, sampledAt: now.wall, elapsedMs: item.elapsedMs ?? 0 }
    events.push({ itemId: item.id, kind: "started", at: now.wall })
    return { ...list, items }
}

export function listTiming(list: TodoList, activeSince?: number): FocusChainTiming {
    return {
        startedAt: list.startedAt,
        endedAt: list.endedAt,
        listId: list.listId,
        revision: list.revision,
        run: {
            elapsedMs: list.elapsedMs,
            lastCompletionMs: list.lastCompletionMs,
            current: list.current,
            activeSince,
            itemMs: list.items.map((item) => item.elapsedMs ?? 0),
            itemIds: list.items.map((item) => item.id),
        },
    }
}
