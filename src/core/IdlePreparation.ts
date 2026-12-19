import { Logger } from "@shared/services/Logger"

// One bounded, synchronous preparation per host turn. No foreground operation awaits this queue.
const pending = new Map<object, () => void>()
let scheduled = false
let inputs = 0

/** Readers may shorten a slice, but must never wait on a potentially dependent input. */
export function inputPending(): boolean {
    return inputs > 0
}

function schedule(): void {
    if (inputs || scheduled || !pending.size) return
    scheduled = true
    setImmediate(() => {
        scheduled = false
        if (inputs) return
        const next = pending.entries().next()
        if (next.done) return
        const [owner, prepare] = next.value
        pending.delete(owner)
        try {
            prepare()
        } catch {
            Logger.debug("[Task] Discarded unsuccessful idle preparation")
        }
        schedule()
    })
}

export function prepareWhenIdle(owner: object, prepare: () => void): void {
    pending.set(owner, prepare)
    schedule()
}

export function cancelPreparation(owner: object): void {
    pending.delete(owner)
}

export async function prioritizeInput<T>(operation: () => Promise<T>): Promise<T> {
    inputs++
    try {
        return await operation()
    } finally {
        inputs--
        schedule()
    }
}
