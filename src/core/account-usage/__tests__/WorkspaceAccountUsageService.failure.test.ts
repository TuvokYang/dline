import type { AccountUsage } from "@core/api"
import { OpenAiCodexHandler } from "@core/api/providers/openai-codex"
import { probeAntigravityBinary } from "@integrations/antigravity-acp/binary"
import { fetchAntigravityUsage } from "@integrations/antigravity-acp/usage"
import { openAiCodexUsageClient, parseOpenAiCodexUsage } from "@integrations/openai-codex/usage"
import { ApiProfile } from "@shared/proto/dline/profile"
import { OpenCodeMode } from "@shared/proto/dline/provider/opencode"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { UsageTarget } from "../provider-usage"
import { UsageSchedule } from "../UsageSchedule"
import { WorkspaceAccountUsageService, type WorkspaceAccountUsageSubscriber } from "../WorkspaceAccountUsageService"

vi.mock("@integrations/antigravity-acp/binary", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@integrations/antigravity-acp/binary")>()),
    probeAntigravityBinary: vi.fn(),
    spawnAntigravityProcess: vi.fn(() => {
        throw new Error("Unexpected CLI launch")
    }),
}))

function target(load: () => Promise<AccountUsage | undefined>, provider = "antigravity"): UsageTarget {
    return {
        profile: ApiProfile.create({ id: "profile-1", provider, apiKey: "test-key", enabled: true }),
        workspaceId: "workspace-a",
        buildHandler: () => ({ getAccountUsage: load, abort: () => undefined }),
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
function subscriber(target: () => UsageTarget | undefined): {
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

describe("workspace usage refresh", () => {
    let service: WorkspaceAccountUsageService
    const random = vi.fn(() => 0)
    const tick = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
    function watch(active: UsageTarget, id = "view") {
        const surface = subscriber(() => active)
        service.registerSubscriber(id, surface.subscriber, { visible: true })
        return surface.published
    }

    beforeEach(() => {
        vi.useFakeTimers()
        random.mockReset().mockReturnValue(0)
        service = new WorkspaceAccountUsageService(Date.now, random)
    })

    afterEach(() => {
        service.clear()
        vi.restoreAllMocks()
        vi.useRealTimers()
    })

    it("retries a failed CLI probe, shares recovery and resumes normal polling", async () => {
        vi.mocked(probeAntigravityBinary).mockResolvedValueOnce({
            found: true,
            binaryPath: "fixture-agy",
            meetsMinVersion: false,
            error: "Timed out running fixture-agy --version",
        })
        const load = vi.fn<() => Promise<AccountUsage | undefined>>().mockResolvedValue(usage(24))
        load.mockImplementationOnce(() => fetchAntigravityUsage())
        const active = target(load)
        const first = subscriber(() => active)
        const second = subscriber(() => active)
        service.registerSubscriber("sidebar", first.subscriber, { visible: true })
        service.registerSubscriber("panel", second.subscriber, { visible: true })
        await vi.advanceTimersByTimeAsync(14_999)
        expect(first.published.at(-1)?.lastError).toBeTruthy()
        expect(load).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(1)
        for (const surface of [first, second]) {
            expect(surface.published.at(-1)?.quotas?.[0].used).toBe(24)
            expect(surface.published.at(-1)?.lastError).toBeUndefined()
        }
        await tick(59_999)
        expect(load).toHaveBeenCalledTimes(2)
        await tick(1)
        expect(load).toHaveBeenCalledTimes(3)
    })

    it("recovers from a handler setup error on initial and explicit reads without losing the last reading", async () => {
        const active = target(async () => usage(12))
        const build = vi.fn(active.buildHandler)
        const fail = (): never => {
            throw new Error("Usage setup failed")
        }
        const current = { ...active, buildHandler: build.mockImplementationOnce(fail) }
        const surface = subscriber(() => current)
        service.registerSubscriber("view", surface.subscriber, { visible: true })
        await vi.advanceTimersByTimeAsync(15_000)
        expect(surface.published.at(-1)?.quotas?.[0].used).toBe(12)
        build.mockImplementationOnce(fail)
        const failed = await service.refreshProfile(current)
        expect(failed?.lastError).toBeTruthy()
        expect(failed?.quotas?.[0].used).toBe(12)
        await vi.advanceTimersByTimeAsync(15_000)
        expect(build).toHaveBeenCalledTimes(4)
        expect(surface.published.at(-1)?.lastError).toBeUndefined()
    })

    it("does not let slow error delivery to one view delay recovery in another", async () => {
        const load = vi.fn(async () => usage(52)).mockRejectedValueOnce(new Error("usage timeout"))
        const active = target(load)
        const surface = subscriber(() => active)
        const slow: WorkspaceAccountUsageSubscriber = {
            resolveTarget: () => active,
            onUsage: (value) => (value?.lastError ? new Promise<void>((resolve) => setTimeout(resolve, 90_000)) : undefined),
        }
        service.registerSubscriber("slow", slow, { visible: true })
        service.registerSubscriber("view", surface.subscriber, { visible: true })
        await vi.advanceTimersByTimeAsync(15_000)
        expect(surface.published.at(-1)?.quotas?.[0].used).toBe(52)
        await tick(90_000)
        expect(load).toHaveBeenCalledTimes(3)
        expect(service.getCachedUsage(active)?.lastError).toBeUndefined()
    })

    it.each([
        "deepseek",
        "moonshot",
        "openai-codex",
        "antigravity",
    ])("polls %s once across surfaces and renames", async (provider) => {
        const load = vi.fn(async () => usage(11))
        const active = target(load, provider)
        watch(active)
        await tick(30_000)
        watch({ ...active, profile: { ...active.profile, name: "Alias" } }, "panel")
        await tick(29_999)
        expect(load).toHaveBeenCalledTimes(1)
        await tick(1)
        expect(load).toHaveBeenCalledTimes(2)
        expect(service.slotCount()).toBe(1)
    })

    it.each([
        OpenCodeMode.OPEN_CODE_MODE_GO,
        OpenCodeMode.OPEN_CODE_MODE_GO_PLUS,
        OpenCodeMode.OPEN_CODE_MODE_GO_TEAMS,
    ])("polls subscription %i but not the Console", async (mode) => {
        const load = vi.fn(async () => usage(17))
        const active = target(load, "opencode")
        watch(active)
        await tick(360_000)
        expect(load).not.toHaveBeenCalled()
        watch({ ...active, profile: ApiProfile.create({ ...active.profile, opencode: { mode } }) }, "go")
        await tick(60_000)
        expect(load).toHaveBeenCalledTimes(2)
    })

    it("never constructs a Claude handler before manual intent, even after a failure, invalidation or rebind", async () => {
        const load = vi.fn(async () => usage(50)).mockRejectedValueOnce(new Error("manual failure"))
        const base = target(load, "claude-code")
        const buildHandler = vi.fn(base.buildHandler)
        const active = { ...base, buildHandler, policy: { mode: "automatic" as const } }
        const updates = watch(active)
        service.invalidateProfile(active.profile.id)
        service.restartSubscriber("view")
        await tick(600_000)
        expect(buildHandler).not.toHaveBeenCalled()
        expect(updates.at(-1)).toMatchObject({ profileId: active.profile.id, providerId: "claude-code" })
        expect((await service.refreshProfile(active))?.lastError).toBeTruthy()
        service.setSubscriberVisible("view", false)
        service.setSubscriberVisible("view", true)
        await tick(600_000)
        expect(buildHandler).toHaveBeenCalledTimes(1)
        await service.refreshProfile(active)
        expect(updates.at(-1)?.quotas?.[0].used).toBe(50)
        expect(random).not.toHaveBeenCalled()
    })

    it("merges overlapping manual reads with an automatic read and isolates workspaces and profile IDs", async () => {
        let finish!: (value: AccountUsage) => void
        const pending = new Promise<AccountUsage>((resolve) => {
            finish = resolve
        })
        const load = vi.fn(() => pending)
        const active = target(load)
        watch(active)
        await tick()
        const first = service.refreshProfile(active)
        expect(service.refreshProfile(active)).toBe(first)
        service.setSubscriberVisible("view", false)
        finish(usage(10))
        expect((await first)?.quotas?.[0].used).toBe(10)
        expect(load).toHaveBeenCalledTimes(1)
        const other = target(async () => usage(78))
        watch({ ...other, workspaceId: "workspace-b" }, "another workspace")
        watch({ ...other, profile: { ...other.profile, id: "other" } }, "another profile")
        await tick()
        expect(service.slotCount()).toBe(3)
        expect(service.getCachedUsage(active)?.quotas?.[0].used).toBe(10)
    })

    it("discards stale failures and forces a read started after reset", async () => {
        let reject!: (e: Error) => void
        const pending = new Promise<AccountUsage>((_resolve, fail) => {
            reject = fail
        })
        const load = vi.fn(async () => usage(47)).mockReturnValueOnce(pending)
        const active = target(load)
        const updates = watch(active)
        await tick()
        await service.refreshProfile(active, true)
        reject(new Error("stale timeout"))
        await tick(15_000)
        expect(load).toHaveBeenCalledTimes(2)
        expect(updates.at(-1)?.lastError).toBeUndefined()
        expect(updates.at(-1)?.quotas?.[0].used).toBe(47)
    })

    it("aborts the last hidden automatic request and cannot commit obsolete successes", async () => {
        let finish!: (value: AccountUsage) => void
        const pending = new Promise<AccountUsage>((resolve) => {
            finish = resolve
        })
        const load = vi.fn(async () => usage(88)).mockReturnValueOnce(pending)
        const abort = vi.fn()
        const active = { ...target(load), buildHandler: () => ({ getAccountUsage: load, abort }) }
        const updates = watch(active)
        await tick()
        service.setSubscriberVisible("view", false)
        expect(abort).toHaveBeenCalledOnce()
        await tick(120_000)
        expect(load).toHaveBeenCalledOnce()
        service.setSubscriberVisible("view", true)
        await tick()
        finish(usage(10))
        await tick()
        expect(updates.at(-1)?.quotas?.[0].used).toBe(88)
        expect(random).toHaveBeenCalledOnce()
        service.unregisterSubscriber("view")
        await tick(360_000)
        expect(load).toHaveBeenCalledTimes(2)
    })

    it("keeps readings and timestamps on empty and failed responses, sanitizes errors and recovers inside the former TTL", async () => {
        const load = vi.fn<() => Promise<AccountUsage | undefined>>().mockResolvedValue(usage(40))
        const active = target(load)
        const updates = watch(active)
        await tick()
        const previous = updates.at(-1)
        load.mockResolvedValueOnce(undefined)
        const failed = await service.refreshProfile(active)
        expect(failed?.lastError).toBeTruthy()
        expect(failed?.retrievedAt).toBe(previous?.retrievedAt)
        expect(failed?.quotas).toEqual(previous?.quotas)
        await tick(15_000)
        expect(load).toHaveBeenCalledTimes(3)
        expect(updates.at(-1)?.lastError).toBeUndefined()
        load.mockRejectedValueOnce(new Error("agy usage timed out after Bearer abc123"))
        const rejected = await service.refreshProfile(active)
        expect(rejected?.lastError).toContain("agy usage timed out")
        expect(rejected?.lastError).not.toContain("abc123")
        expect(rejected?.quotas).toEqual(previous?.quotas)
    })

    it("distinguishes a transient empty response, unavailable CLI and a valid zero balance", async () => {
        const load = vi
            .fn<() => Promise<AccountUsage | undefined>>()
            .mockResolvedValueOnce(undefined)
            .mockResolvedValueOnce({ currency: "", isAvailable: false })
            .mockResolvedValue({ currency: "USD", remainingBalance: 0, isAvailable: false })
        const active = target(load)
        const updates = watch(active)
        await tick()
        expect(updates.at(-1)?.lastError).toBeTruthy()
        expect(updates.at(-1)?.quotas).toBeUndefined()
        await tick(600_000)
        expect(load).toHaveBeenCalledTimes(2)
        await service.refreshProfile(active)
        expect(updates.at(-1)?.remainingBalance).toBe(0)
        expect(updates.at(-1)?.lastError).toBeUndefined()
    })

    it("preserves a Moonshot balance on throttling, suspends on auth rejection and resumes on manual recovery", async () => {
        const read = vi
            .fn<() => Promise<AccountUsage>>()
            .mockResolvedValueOnce({ currency: "CNY", remainingBalance: 3 })
            .mockResolvedValueOnce({ currency: "CNY", lastError: "HTTP 429" })
            .mockResolvedValueOnce({ currency: "CNY", isAvailable: false, lastError: "HTTP 401" })
            .mockResolvedValueOnce({ currency: "CNY", isAvailable: false, remainingBalance: 0 })
            .mockResolvedValue({ currency: "CNY", remainingBalance: 9 })
        const active = target(read, "moonshot")
        const updates = watch(active)
        await tick()
        const first = updates.at(-1)
        await tick(60_000)
        expect(updates.at(-1)).toMatchObject({ remainingBalance: 3, retrievedAt: first?.retrievedAt, lastError: "HTTP 429" })
        await tick(15_000)
        expect(updates.at(-1)?.lastError).toBe("HTTP 401")
        expect(updates.at(-1)?.remainingBalance).toBeUndefined()
        await tick(600_000)
        expect(read).toHaveBeenCalledTimes(3)
        await service.refreshProfile(active)
        expect(updates.at(-1)?.remainingBalance).toBe(0)
        expect(updates.at(-1)?.lastError).toBeUndefined()
        await tick(60_000)
        expect(updates.at(-1)?.remainingBalance).toBe(9)
    })

    it("isolates Moonshot regions and keys, including a manual refresh sharing an obsolete read", async () => {
        let finish!: (usage: AccountUsage) => void
        const pending = new Promise<AccountUsage>((resolve) => {
            finish = resolve
        })
        const old = vi.fn(() => pending)
        let active = target(old, "moonshot")
        const view = subscriber(() => active)
        service.registerSubscriber("chat", view.subscriber, { visible: true })
        const obsolete = service.refreshProfile(active)
        await tick()
        expect(old).toHaveBeenCalledOnce()
        const china = target(async () => ({ currency: "CNY", remainingBalance: 5 }), "moonshot")
        active = { ...china, profile: ApiProfile.create({ ...china.profile, moonshot: { moonshotApiLine: "china" } }) }
        service.restartSubscriber("chat")
        await tick()
        finish({ currency: "USD", remainingBalance: 100 })
        await expect(obsolete).resolves.toBeUndefined()
        expect(view.published.at(-1)).toMatchObject({ currency: "CNY", remainingBalance: 5 })
        active = { ...active, profile: { ...active.profile, apiKey: "" } }
        service.invalidateProfile(active.profile.id)
        await tick(90_000)
        expect(view.published.at(-1)?.remainingBalance).toBeUndefined()
        active = { ...active, profile: { ...active.profile, apiKey: "new-test-key" } }
        service.invalidateProfile(active.profile.id)
        await tick()
        expect(view.published.at(-1)?.remainingBalance).toBe(5)
    })

    it("retries an unreadable Codex response without retrying missing credentials", async () => {
        const read = vi
            .spyOn(openAiCodexUsageClient, "getUsage")
            .mockResolvedValueOnce(parseOpenAiCodexUsage({ credits: { balance: 12 } }))
            .mockResolvedValueOnce(parseOpenAiCodexUsage({}))
            .mockResolvedValueOnce(parseOpenAiCodexUsage({ credits: { balance: 7 } }))
            .mockResolvedValue(undefined)
        const profile = ApiProfile.create({ id: "codex", provider: "openai-codex", enabled: true })
        const updates = watch({
            profile,
            workspaceId: "workspace-a",
            buildHandler: () => new OpenAiCodexHandler({ profile, mode: "act" }),
        })
        await tick()
        const initial = updates.at(-1)
        expect(initial?.remainingBalance).toBe(12)
        await tick(60_000)
        expect(updates.at(-1)?.lastError).toBeTruthy()
        expect(updates.at(-1)?.remainingBalance).toBe(12)
        expect(updates.at(-1)?.retrievedAt).toBe(initial?.retrievedAt)
        await tick(14_999)
        expect(read).toHaveBeenCalledTimes(2)
        await tick(1)
        expect(updates.at(-1)?.remainingBalance).toBe(7)
        expect(updates.at(-1)?.lastError).toBeUndefined()
        await tick(60_000)
        await tick(600_000)
        expect(read).toHaveBeenCalledTimes(4)
        expect(updates.at(-1)?.lastError).toBeUndefined()
    })

    it("repeats the three retry delays, goes slow at ten, and requires three consecutive scheduled successes", async () => {
        const load = vi.fn(async () => usage(17)).mockRejectedValue(new Error("offline"))
        const active = target(load)
        const updates = watch(active)
        await tick()
        const next = async (seconds: number) => {
            const before = load.mock.calls.length
            await tick(seconds * 1000 - 1)
            expect(load).toHaveBeenCalledTimes(before)
            await tick(1)
            expect(load).toHaveBeenCalledTimes(before + 1)
        }
        for (const delay of [15, 60, 120, 15, 60, 120, 15, 60, 120]) await next(delay)
        load.mockResolvedValue(usage(17))
        await next(300)
        expect(updates.at(-1)?.lastError).toBeUndefined()
        load.mockRejectedValueOnce(new Error("offline"))
        await next(300)
        await service.refreshProfile(active)
        await next(300)
        await next(300)
        await next(300)
        await next(60)
        load.mockRejectedValueOnce(new Error("new round"))
        await next(60)
        await next(15)
    })

    it("preserves accumulated failures across ordinary successes", async () => {
        const load = vi.fn(async () => usage(20))
        const active = target(load)
        watch(active)
        await tick()
        for (let n = 0; n < 10; n++) {
            load.mockRejectedValueOnce(new Error("temporary"))
            await service.refreshProfile(active)
            if (n < 9) await tick(15_000)
        }
        await tick(299_999)
        expect(load).toHaveBeenCalledTimes(20)
        await tick(1)
        expect(load).toHaveBeenCalledTimes(21)
    })

    it("samples positive jitter once per deadline and resumes only the remainder", async () => {
        random.mockReturnValue(1)
        const load = vi.fn(async () => usage(15)).mockRejectedValueOnce(new Error("retry"))
        const active = target(load)
        watch(active)
        await tick(5000)
        service.setSubscriberVisible("view", false)
        await tick(5000)
        service.setSubscriberVisible("view", true)
        await tick(7999)
        expect(load).toHaveBeenCalledOnce()
        expect(random).toHaveBeenCalledOnce()
        await tick(1)
        expect(load).toHaveBeenCalledTimes(2)
        await tick(71_999)
        expect(load).toHaveBeenCalledTimes(2)
        await tick(1)
        expect(load).toHaveBeenCalledTimes(3)
    })

    it("uses profile overrides without letting a manual request override a policy restriction", async () => {
        const load = vi.fn(async () => usage(22))
        const active = { ...target(load), policy: { refreshOnActivate: false, allowManualRefresh: false, intervalMs: 8000 } }
        watch(active)
        await service.refreshProfile(active)
        await tick(7999)
        expect(load).not.toHaveBeenCalled()
        await tick(1)
        expect(load).toHaveBeenCalledOnce()
    })

    it("disables an unavailable Profile and isolates a replacement with the same ID", async () => {
        const load = vi.fn(async () => usage(25))
        let active = target(load)
        const surface = subscriber(() => active)
        service.registerSubscriber("view", surface.subscriber, { visible: true })
        await tick()
        expect(surface.published.at(-1)?.quotas?.[0].used).toBe(25)
        active = { ...active, profile: { ...active.profile, enabled: false } }
        service.invalidateProfile(active.profile.id)
        await tick(90_000)
        expect(load).toHaveBeenCalledOnce()
        expect(surface.published.at(-1)).toBeUndefined()
        active = { ...target(async () => usage(37)), credentialRevision: 2 }
        service.restartSubscriber("view")
        expect(service.getCachedUsage(active)).toBeUndefined()
        await tick()
        expect(surface.published.at(-1)?.quotas?.[0].used).toBe(37)
    })

    it("revokes a pending manual result when the credential generation changes", async () => {
        let finish!: (value: AccountUsage) => void
        const pending = new Promise<AccountUsage>((resolve) => {
            finish = resolve
        })
        let active = target(() => pending, "claude-code")
        const surface = subscriber(() => active)
        service.registerSubscriber("view", surface.subscriber, { visible: true })
        const obsolete = service.refreshProfile(active)
        await tick()
        active = { ...target(async () => usage(84), "claude-code"), credentialRevision: 1 }
        service.restartSubscriber("view")
        await service.refreshProfile(active)
        finish(usage(10))
        await expect(obsolete).resolves.toBeUndefined()
        expect(surface.published.at(-1)?.quotas?.[0].used).toBe(84)
        expect(service.slotCount()).toBe(1)
    })

    it.each([true, false])("observes retry recovery only with the failure-to-deadline link connected: %s", async (connected) => {
        const load = vi.fn(async () => usage(19)).mockRejectedValueOnce(new Error("offline"))
        const active = target(load)
        if (!connected) {
            vi.spyOn(UsageSchedule.prototype, "failure").mockImplementationOnce(function (this: UsageSchedule) {
                this.suspend()
            })
        }
        const updates = watch(active)
        await tick(14_999)
        expect(updates.at(-1)?.lastError).toBe("offline")
        await tick(1)
        expect(updates.at(-1)?.quotas?.[0].used === 19).toBe(connected)
        expect(load).toHaveBeenCalledTimes(connected ? 2 : 1)
    })
})
