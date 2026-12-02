import type { AccountUsage } from "@core/api"
import { ApiProfile } from "@shared/proto/dline/profile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { AccountUsageCoordinator } from "../AccountUsageCoordinator"
import {
    buildAccountUsageProfileKey,
    WorkspaceAccountUsageService,
    type WorkspaceAccountUsageTarget,
} from "../WorkspaceAccountUsageService"

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

function makeTarget(
    profileId: string,
    provider: string,
    buildHandler: WorkspaceAccountUsageTarget["buildHandler"],
    modelId = "default",
): WorkspaceAccountUsageTarget {
    const profile = ApiProfile.create({
        id: profileId,
        name: `${provider}:${modelId}`,
        provider,
        modelId,
        enabled: true,
    })
    return {
        profile,
        profileKey: buildAccountUsageProfileKey(profile, 0),
        buildHandler,
    }
}

describe("WorkspaceAccountUsageService", () => {
    beforeEach(() => {
        vi.useFakeTimers()
    })

    afterEach(() => {
        vi.useRealTimers()
    })

    it("shares a single fetch, timer, and snapshot across multiple visible task windows", async () => {
        const coordinator = new AccountUsageCoordinator(55_000, () => Date.now())
        const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => Date.now())
        let pollIndex = 0
        const getAccountUsage = vi.fn(async (): Promise<AccountUsage> => {
            pollIndex += 1
            return {
                currency: "",
                isAvailable: true,
                quotas: [{ type: "5hour", label: "5 hour", used: pollIndex * 10, limit: 100 }],
            }
        })
        const target = makeTarget("codex-1", "openai-codex", () => ({
            supportsAccountUsagePolling: true,
            getAccountUsage,
            abort: vi.fn(),
        }))

        const seen1: Array<AccountUsage | undefined> = []
        const seen2: Array<AccountUsage | undefined> = []
        service.registerSubscriber(
            "win-1",
            { resolveTarget: () => target, onUsage: (u) => void seen1.push(u) },
            { visible: true },
        )
        service.registerSubscriber(
            "win-2",
            { resolveTarget: () => target, onUsage: (u) => void seen2.push(u) },
            { visible: true },
        )

        await vi.advanceTimersByTimeAsync(0)
        expect(service.slotCount()).toBe(1)
        expect(getAccountUsage).toHaveBeenCalledTimes(1)
        expect(seen1.at(-1)?.quotas?.[0]?.used).toBe(10)
        expect(seen2.at(-1)?.quotas?.[0]?.used).toBe(10)

        await vi.advanceTimersByTimeAsync(60_000)
        expect(getAccountUsage).toHaveBeenCalledTimes(2)
        expect(seen1.at(-1)?.quotas?.[0]?.used).toBe(20)
        expect(seen2.at(-1)?.quotas?.[0]?.used).toBe(20)

        service.clear()
    })

    it("enforces single-read policy across multiple controllers when polling is disabled", async () => {
        const coordinator = new AccountUsageCoordinator(55_000, () => Date.now())
        const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => Date.now())
        const getAccountUsage = vi.fn(
            async (): Promise<AccountUsage> => ({
                currency: "",
                isAvailable: true,
                quotas: [{ type: "5hour", label: "Gemini 5h", used: 21, limit: 100 }],
            }),
        )
        const target = makeTarget("ag-1", "antigravity", () => ({
            supportsAccountUsagePolling: false,
            getAccountUsage,
            abort: vi.fn(),
        }))

        const recentSeen: Array<AccountUsage | undefined> = []
        const tabSeen: Array<AccountUsage | undefined> = []
        service.registerSubscriber(
            "recent",
            { resolveTarget: () => target, onUsage: (u) => void recentSeen.push(u) },
            { visible: true },
        )
        await vi.advanceTimersByTimeAsync(0)

        service.registerSubscriber(
            "tab-1",
            { resolveTarget: () => target, onUsage: (u) => void tabSeen.push(u) },
            { visible: true },
        )
        await vi.advanceTimersByTimeAsync(120_000)

        expect(getAccountUsage).toHaveBeenCalledTimes(1)
        expect(recentSeen.at(-1)?.quotas?.[0]?.used).toBe(21)
        expect(tabSeen.at(-1)?.quotas?.[0]?.used).toBe(21)

        service.clear()
    })

    it("broadcasts manual refreshProfile results to all subscribers on that profile without touching other profiles", async () => {
        const coordinator = new AccountUsageCoordinator(55_000, () => Date.now())
        const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => Date.now())
        let used = 25
        const getUsage = vi.fn(
            async (): Promise<AccountUsage> => ({
                currency: "",
                isAvailable: true,
                quotas: [{ type: "5hour", label: "Gemini 5h", used, limit: 100 }],
            }),
        )
        const agTarget = makeTarget("ag-1", "antigravity", () => ({
            supportsAccountUsagePolling: false,
            getAccountUsage: getUsage,
            abort: vi.fn(),
        }))
        const otherTarget = makeTarget("codex-2", "openai-codex", () => ({
            supportsAccountUsagePolling: true,
            getAccountUsage: async () => ({
                currency: "",
                isAvailable: true,
                quotas: [{ type: "5hour", label: "5 hour", used: 5, limit: 100 }],
            }),
            abort: vi.fn(),
        }))

        const s1: Array<AccountUsage | undefined> = []
        const s2: Array<AccountUsage | undefined> = []
        const s3: Array<AccountUsage | undefined> = []
        service.registerSubscriber(
            "recent",
            { resolveTarget: () => agTarget, onUsage: (u) => void s1.push(u) },
            { visible: true },
        )
        service.registerSubscriber("tab-1", { resolveTarget: () => agTarget, onUsage: (u) => void s2.push(u) }, { visible: true })
        service.registerSubscriber(
            "tab-2",
            { resolveTarget: () => otherTarget, onUsage: (u) => void s3.push(u) },
            { visible: true },
        )
        await vi.advanceTimersByTimeAsync(0)

        used = 42
        const refreshed = await service.refreshProfile(agTarget)

        expect(getUsage).toHaveBeenCalledTimes(2)
        expect(refreshed?.quotas?.[0]?.used).toBe(42)
        expect(s1.at(-1)?.quotas?.[0]?.used).toBe(42)
        expect(s2.at(-1)?.quotas?.[0]?.used).toBe(42)
        expect(s3.at(-1)?.quotas?.[0]?.used).toBe(5)

        service.clear()
    })

    it("clears stale usage synchronously on profile switch and stops timers when all windows hide", async () => {
        const coordinator = new AccountUsageCoordinator(55_000, () => Date.now())
        const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => Date.now())
        const pollFn = vi.fn(
            async (): Promise<AccountUsage> => ({
                currency: "",
                isAvailable: true,
                quotas: [{ type: "5hour", label: "5 hour", used: 33, limit: 100 }],
            }),
        )
        const codexTarget = makeTarget("codex-1", "openai-codex", () => ({
            supportsAccountUsagePolling: true,
            getAccountUsage: pollFn,
            abort: vi.fn(),
        }))
        const anthropicTarget = makeTarget("anth-1", "anthropic", () => ({ abort: vi.fn() }))

        let activeTarget = codexTarget
        const seen1: Array<AccountUsage | undefined> = []
        const seen2: Array<AccountUsage | undefined> = []
        service.registerSubscriber(
            "win-1",
            { resolveTarget: () => activeTarget, onUsage: (u) => void seen1.push(u) },
            { visible: true },
        )
        service.registerSubscriber(
            "win-2",
            { resolveTarget: () => codexTarget, onUsage: (u) => void seen2.push(u) },
            { visible: true },
        )
        await vi.advanceTimersByTimeAsync(0)
        expect(seen1.at(-1)?.profileId).toBe("codex-1")

        // Switch win-1 to Anthropic -> synchronous clear to undefined without waiting for network
        activeTarget = anthropicTarget
        service.restartSubscriber("win-1")
        expect(seen1.at(-1)).toBeUndefined()
        expect(service.getCachedUsage(anthropicTarget.profileKey)).toBeUndefined()

        // Switch win-1 back to codex-1 -> immediately gets cached reading synchronously
        activeTarget = codexTarget
        service.restartSubscriber("win-1")
        expect(seen1.at(-1)?.profileId).toBe("codex-1")

        // Hide win-1 -> win-2 keeps polling alive
        service.setSubscriberVisible("win-1", false)
        await vi.advanceTimersByTimeAsync(60_000)
        expect(pollFn).toHaveBeenCalledTimes(2)

        // Hide win-2 too -> workspace polling stops completely
        service.setSubscriberVisible("win-2", false)
        await vi.advanceTimersByTimeAsync(180_000)
        expect(pollFn).toHaveBeenCalledTimes(2)

        service.clear()
    })

    it("aborts in-flight handlers and re-fetches on invalidateProfile and invalidateProvider", async () => {
        const coordinator = new AccountUsageCoordinator(55_000, () => Date.now())
        const service = new WorkspaceAccountUsageService(coordinator, 60_000, () => Date.now())
        const firstPending = deferred<AccountUsage | undefined>()
        const firstAbort = vi.fn()
        let attempt = 0
        const target = makeTarget("ag-1", "antigravity", () => {
            attempt += 1
            if (attempt === 1) {
                return {
                    supportsAccountUsagePolling: false,
                    getAccountUsage: () => firstPending.promise,
                    abort: firstAbort,
                }
            }
            return {
                supportsAccountUsagePolling: false,
                getAccountUsage: async () => ({
                    currency: "",
                    isAvailable: true,
                    quotas: [{ type: "5hour", label: "Gemini 5h", used: 12, limit: 100 }],
                }),
                abort: vi.fn(),
            }
        })

        const seen: Array<AccountUsage | undefined> = []
        service.registerSubscriber(
            "recent",
            { resolveTarget: () => target, onUsage: (u) => void seen.push(u) },
            { visible: true },
        )
        expect(attempt).toBe(1)

        service.invalidateProvider("antigravity")
        expect(firstAbort).toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(0)
        firstPending.resolve({
            currency: "",
            isAvailable: true,
            quotas: [{ type: "5hour", label: "stale", used: 99, limit: 100 }],
        })
        await vi.advanceTimersByTimeAsync(0)

        expect(attempt).toBe(2)
        expect(seen.at(-1)?.quotas?.[0]?.used).toBe(12)

        service.clear()
    })
})
