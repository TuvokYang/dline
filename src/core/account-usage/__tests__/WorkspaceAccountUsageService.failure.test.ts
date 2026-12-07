import type { AccountUsage } from "@core/api"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { describe, expect, it, vi } from "vitest"
import { AccountUsageCoordinator } from "../AccountUsageCoordinator"
import {
    WorkspaceAccountUsageService,
    type WorkspaceAccountUsageSubscriber,
    type WorkspaceAccountUsageTarget,
} from "../WorkspaceAccountUsageService"

/** A coordinator that always calls the loader, so the service's own cadence is under test. */
function passThroughCoordinator(): AccountUsageCoordinator {
    return {
        get: (_key: string, loader: () => Promise<AccountUsage | undefined>) => loader(),
        deleteByPrefix: () => undefined,
        clear: () => undefined,
    } as unknown as AccountUsageCoordinator
}

function target(load: () => Promise<AccountUsage | undefined>, polling = true): WorkspaceAccountUsageTarget {
    const profile = { id: "profile-1", provider: "antigravity" } as ApiProfile
    return {
        profile,
        profileKey: "profile-1:signature:0",
        buildHandler: () => ({
            getAccountUsage: load,
            ...(polling ? {} : { supportsAccountUsagePolling: false }),
            abort: () => undefined,
        }),
    }
}

function usage(used: number): AccountUsage {
    return {
        currency: "",
        isAvailable: true,
        quotas: [{ type: "5hour", label: "5h", used, limit: 100 }],
    }
}

/** A subscriber that records every published snapshot. */
function subscriber(target: () => WorkspaceAccountUsageTarget | undefined): {
    readonly subscriber: WorkspaceAccountUsageSubscriber
    readonly published: Array<AccountUsage | undefined>
} {
    const published: Array<AccountUsage | undefined> = []
    return {
        published,
        subscriber: {
            resolveTarget: target,
            onUsage: (value) => {
                published.push(value)
            },
        },
    }
}

/** Let the fire-and-forget fetch settle, including its fan-out. */
async function settle(): Promise<void> {
    for (let index = 0; index < 8; index += 1) {
        await Promise.resolve()
    }
}

describe("workspace account usage failure handling", () => {
    it("keeps the last reading and states the failure instead of dropping the snapshot", async () => {
        let mode: "ok" | "fail" = "ok"
        const load = () =>
            mode === "ok" ? Promise.resolve(usage(30)) : Promise.reject(new Error("agy usage timed out after Bearer abc123"))
        const service = new WorkspaceAccountUsageService(passThroughCoordinator(), 60_000, () => 0)
        const surface = subscriber(() => target(load, false))
        service.registerSubscriber("surface", surface.subscriber, { visible: true })
        await settle()
        await service.refreshProfile(target(load, false))
        expect(surface.published.at(-1)?.quotas).toEqual([{ type: "5hour", label: "5h", used: 30, limit: 100 }])

        mode = "fail"
        await service.refreshProfile(target(load, false))

        const last = surface.published.at(-1)
        expect(last?.quotas).toEqual([{ type: "5hour", label: "5h", used: 30, limit: 100 }])
        expect(last?.lastError).toContain("agy usage timed out")
        // Credential-shaped fragments must not reach a surface.
        expect(last?.lastError).not.toContain("abc123")
        expect(service.getCachedUsage("profile-1:signature:0")?.lastError).toBeDefined()
    })

    it("retries a failed read on its own, even for a provider that does not poll", async () => {
        vi.useFakeTimers()
        try {
            let attempts = 0
            let now = 0
            const load = () => {
                attempts += 1
                return attempts === 1 ? Promise.reject(new Error("timed out")) : Promise.resolve(usage(20))
            }
            const service = new WorkspaceAccountUsageService(passThroughCoordinator(), 60_000, () => now)
            const surface = subscriber(() => target(load, false))
            service.registerSubscriber("surface", surface.subscriber, { visible: true })
            await settle()
            expect(attempts).toBe(1)
            expect(surface.published.at(-1)?.lastError).toBeDefined()

            // The first retry delay is 15s; no visibility change or Refresh is involved.
            now = 15_000
            await vi.advanceTimersByTimeAsync(15_000)
            await settle()

            expect(attempts).toBe(2)
            const last = surface.published.at(-1)
            expect(last?.lastError).toBeUndefined()
            expect(last?.quotas).toEqual([{ type: "5hour", label: "5h", used: 20, limit: 100 }])
        } finally {
            vi.useRealTimers()
        }
    })

    it("publishes a failure-only snapshot before any reading ever succeeded", async () => {
        const service = new WorkspaceAccountUsageService(passThroughCoordinator(), 60_000, () => 0)
        const surface = subscriber(() => target(() => Promise.reject(new Error("cli missing")), false))
        service.registerSubscriber("surface", surface.subscriber, { visible: true })
        await settle()

        const last = surface.published.at(-1)
        expect(last?.profileId).toBe("profile-1")
        expect(last?.lastError).toContain("cli missing")
        expect(last?.quotas).toBeUndefined()
    })

    it("retries through a real AccountUsageCoordinator without hitting a 55s stale cache and returns status-enriched snapshot from refreshProfile", async () => {
        vi.useFakeTimers()
        try {
            let now = 100_000
            let attempts = 0
            let mode: "ok" | "undefined" | "reject" = "ok"
            const load = () => {
                attempts += 1
                if (mode === "ok") return Promise.resolve(usage(40))
                if (mode === "undefined") return Promise.resolve(undefined)
                return Promise.reject(new Error("agy usage timed out"))
            }
            const coordinator = new AccountUsageCoordinator(55_000, () => now)
            const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => now)
            const surface = subscriber(() => target(load, false))
            service.registerSubscriber("surface", surface.subscriber, { visible: true })
            await settle()
            expect(attempts).toBe(1)

            // Manual refresh fails with undefined after an established reading: must return preserved snapshot + lastError (not undefined).
            mode = "undefined"
            const returned = await service.refreshProfile(target(load, false))
            expect(attempts).toBe(2)
            expect(returned?.quotas).toEqual([{ type: "5hour", label: "5h", used: 40, limit: 100 }])
            expect(returned?.lastError).toBeDefined()

            // First retry at 15s (well inside 55s coordinator TTL) must actually call loader and recover.
            mode = "ok"
            now += 15_000
            await vi.advanceTimersByTimeAsync(15_000)
            await settle()
            expect(attempts).toBe(3)
            expect(surface.published.at(-1)?.lastError).toBeUndefined()
            expect(surface.published.at(-1)?.quotas).toEqual([{ type: "5hour", label: "5h", used: 40, limit: 100 }])

            // Manual refresh rejecting also returns preserved snapshot with lastError intact.
            mode = "reject"
            const rejectedReturn = await service.refreshProfile(target(load, false))
            expect(rejectedReturn?.quotas).toEqual([{ type: "5hour", label: "5h", used: 40, limit: 100 }])
            expect(rejectedReturn?.lastError).toContain("agy usage timed out")
        } finally {
            vi.useRealTimers()
        }
    })

    it("resumes non-polling failure backoff when the surface hides and becomes visible again", async () => {
        vi.useFakeTimers()
        try {
            let now = 100_000
            let attempts = 0
            const load = () => {
                attempts += 1
                return attempts === 1 ? Promise.reject(new Error("timed out")) : Promise.resolve(usage(15))
            }
            const coordinator = new AccountUsageCoordinator(55_000, () => now)
            const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => now)
            const surface = subscriber(() => target(load, false))
            service.registerSubscriber("surface", surface.subscriber, { visible: true })
            await settle()
            expect(attempts).toBe(1)

            // Hide at +5s, then reopen at +10s (still 5s before the 15s retry deadline).
            now += 5_000
            await vi.advanceTimersByTimeAsync(5_000)
            service.setSubscriberVisible("surface", false)

            now += 5_000
            await vi.advanceTimersByTimeAsync(5_000)
            service.setSubscriberVisible("surface", true)
            await settle()
            expect(attempts).toBe(1)

            // Remaining 5s elapses: retry must fire and recover without manual refresh.
            now += 5_000
            await vi.advanceTimersByTimeAsync(5_000)
            await settle()
            expect(attempts).toBe(2)
            expect(surface.published.at(-1)?.lastError).toBeUndefined()
            expect(surface.published.at(-1)?.quotas).toEqual([{ type: "5hour", label: "5h", used: 15, limit: 100 }])
        } finally {
            vi.useRealTimers()
        }
    })

    it("treats an initial undefined reading as legitimately absent instead of a failing retry loop", async () => {
        vi.useFakeTimers()
        try {
            let now = 100_000
            let attempts = 0
            const load = () => {
                attempts += 1
                return Promise.resolve(undefined)
            }
            const coordinator = new AccountUsageCoordinator(55_000, () => now)
            const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => now)
            const surface = subscriber(() => target(load, false))
            service.registerSubscriber("surface", surface.subscriber, { visible: true })
            await settle()

            expect(attempts).toBe(1)
            expect(surface.published.at(-1)).toBeUndefined()

            now += 60_000
            await vi.advanceTimersByTimeAsync(60_000)
            await settle()
            expect(attempts).toBe(1)
        } finally {
            vi.useRealTimers()
        }
    })
})
