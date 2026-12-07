import type { AccountUsage } from "@core/api"

interface CacheEntry {
    value: AccountUsage | undefined
    fetchedAt: number | undefined
    inFlight?: Promise<AccountUsage | undefined>
}

/**
 * Process-wide cache and in-flight deduplication for provider account usage.
 *
 * Controllers intentionally keep their own presentation timers, but identical
 * profiles share the same network request. This prevents one balance request
 * per editor tab while still allowing every tab to display the latest value.
 * Absent (`undefined`) and rejected reads are never cached so retry schedules
 * can re-probe immediately without hitting a stale empty entry.
 */
export class AccountUsageCoordinator {
    private readonly entries = new Map<string, CacheEntry>()

    constructor(
        private readonly ttlMs = 55_000,
        private readonly now: () => number = Date.now,
    ) {}

    async get(key: string, loader: () => Promise<AccountUsage | undefined>): Promise<AccountUsage | undefined> {
        const existing = this.entries.get(key)
        if (existing?.inFlight) {
            return existing.inFlight
        }
        if (
            existing &&
            existing.value !== undefined &&
            existing.fetchedAt !== undefined &&
            this.now() - existing.fetchedAt < this.ttlMs
        ) {
            return existing.value
        }

        const entry: CacheEntry = existing ?? { value: undefined, fetchedAt: undefined }
        const inFlight = loader()
            .then((value) => {
                if (value !== undefined) {
                    entry.value = value
                    entry.fetchedAt = this.now()
                } else if (entry.value === undefined) {
                    if (this.entries.get(key) === entry) this.entries.delete(key)
                }
                return value
            })
            .finally(() => {
                if (entry.inFlight === inFlight) {
                    entry.inFlight = undefined
                }
                if (entry.value === undefined && entry.fetchedAt === undefined && this.entries.get(key) === entry) {
                    this.entries.delete(key)
                }
            })
        entry.inFlight = inFlight
        this.entries.set(key, entry)
        return inFlight
    }

    delete(key: string): void {
        this.entries.delete(key)
    }

    deleteByPrefix(prefix: string): void {
        for (const key of this.entries.keys()) {
            if (key.startsWith(prefix)) this.entries.delete(key)
        }
    }

    clear(): void {
        this.entries.clear()
    }
}

export const accountUsageCoordinator = new AccountUsageCoordinator()
