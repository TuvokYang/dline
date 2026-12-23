import { workspaceAccountUsageService } from "@core/account-usage/WorkspaceAccountUsageService"
import { Controller } from "@core/controller"
import { getRequestRegistry } from "@core/controller/grpc-handler"
import { ProviderUsageRequest } from "@shared/proto/dline/account"
import { ApiProfile } from "@shared/proto/dline/profile"
import { AccountUsage } from "@shared/proto/dline/state"
import { afterEach, beforeEach, expect, it, vi } from "vitest"
import { getProviderUsage } from "./getProviderUsage"
import { subscribeToProviderUsage } from "./subscribeToProviderUsage"

const mocks = vi.hoisted(() => ({ profiles: vi.fn(), build: vi.fn() }))
vi.mock("@core/controller/file/getApiProfiles", async (original) => ({
    ...(await original<typeof import("@core/controller/file/getApiProfiles")>()),
    readApiProfiles: mocks.profiles,
    readApiProfilesFresh: mocks.profiles,
}))
vi.mock("@core/api", async (original) => ({
    ...(await original<typeof import("@core/api")>()),
    buildApiHandlerFromProfile: mocks.build,
}))
vi.mock("@core/account-usage/WorkspaceAccountUsageService", async (original) => {
    const api = await original<typeof import("@core/account-usage/WorkspaceAccountUsageService")>()
    return {
        ...api,
        workspaceAccountUsageService: new api.WorkspaceAccountUsageService(
            () => Date.now(),
            () => 0,
        ),
    }
})

function surface(): Controller {
    return Object.assign(Object.create(Controller.prototype), {
        stateManager: {
            getRequestDefaults: () => ({ workspaceId: "demo" }),
            getWorkspaceApiConfiguration: () => ({}),
            getSettingsKeyForTask: () => "act",
        },
        providerUsageSubscribers: new Set(),
        accountUsagePollingEnabled: true,
        uiDetached: false,
        disposed: false,
    })
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.clearAllMocks()
})

afterEach(() => {
    for (const id of ["first", "second"]) getRequestRegistry().cancelRequest(id)
    workspaceAccountUsageService.clear()
    vi.useRealTimers()
})

it("fans out the same reading through Profile RPCs and releases a cancelled observer", async () => {
    const profile = ApiProfile.create({ id: "settings", provider: "deepseek", enabled: true, apiKey: "fixture" })
    mocks.profiles.mockReturnValue([profile])
    const read = vi.fn(async () => ({ currency: "USD", isAvailable: true, remainingBalance: 37 }))
    mocks.build.mockReturnValue({ getAccountUsage: read, abort: vi.fn() })
    const first = surface()
    const second = surface()
    const request = ProviderUsageRequest.create({ profileId: profile.id })
    const a: AccountUsage[] = []
    const b: AccountUsage[] = []
    const collect = (values: AccountUsage[]) => async (value: AccountUsage) => {
        values.push(AccountUsage.fromJSON(AccountUsage.toJSON(value)))
    }
    await subscribeToProviderUsage(first, request, collect(a), "first")
    await subscribeToProviderUsage(second, request, collect(b), "second")
    await vi.advanceTimersByTimeAsync(0)
    expect(read).toHaveBeenCalledOnce()
    expect(a.at(-1)).toMatchObject({ profileId: "settings", remainingBalance: 37 })
    expect(b.at(-1)).toEqual(a.at(-1))
    expect(getRequestRegistry().cancelRequest("first")).toBe(true)
    read.mockRejectedValueOnce(new Error("offline"))
    const failed = await getProviderUsage(second, request)
    await vi.advanceTimersByTimeAsync(0)
    expect(failed).toMatchObject({ lastError: "offline", remainingBalance: 37, retrievedAt: a.at(-1)?.retrievedAt })
    expect(b.at(-1)?.lastError).toBe("offline")
    expect(a.at(-1)?.lastError).toBeFalsy()
    second.setAccountUsagePollingEnabled(false)
    await vi.advanceTimersByTimeAsync(20_000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(getRequestRegistry().cancelRequest("second")).toBe(true)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(read).toHaveBeenCalledTimes(2)
})

it("retries only the read after credit consumption, never the credit action", async () => {
    const profile = ApiProfile.create({ id: "credits", provider: "openai-codex", enabled: true })
    mocks.profiles.mockReturnValue([profile])
    const actions: string[] = []
    const consume = vi.fn(async () => {
        actions.push("reset")
        return { outcome: "reset", quotaTypesReset: ["weekly"] }
    })
    const read = vi.fn(async () => {
        actions.push("read")
        if (actions.length === 3) throw new Error("temporary error")
        return { currency: "USD", remainingBalance: 17 }
    })
    mocks.build.mockReturnValue({ consumeAccountUsageResetCredit: consume, getAccountUsage: read, abort: vi.fn() })
    const controller = surface()
    const request = ProviderUsageRequest.create({ profileId: profile.id })
    await subscribeToProviderUsage(controller, request, async () => undefined, "first")
    await vi.advanceTimersByTimeAsync(0)
    const response = await controller.consumeProviderUsageResetCredit(profile.id, "one")
    expect(response.usage.lastError).toBe("temporary error")
    await vi.advanceTimersByTimeAsync(15_000)
    expect(actions).toEqual(["read", "reset", "read", "read"])
    expect(consume).toHaveBeenCalledOnce()
})

it("does not build a handler during a manual-only subscription and reads after a single explicit action", async () => {
    const controller = surface()
    const profile = ApiProfile.create({ id: "manual", provider: "claude-code", enabled: true })
    mocks.profiles.mockReturnValue([profile])
    const read = vi.fn(async () => ({ currency: "", quotas: [{ type: "weekly", label: "Week", used: 5, limit: 100 }] }))
    mocks.build.mockReturnValue({ getAccountUsage: read, abort: vi.fn() })
    const request = ProviderUsageRequest.create({ profileId: profile.id })
    const stream = vi.fn(async (_response: AccountUsage) => undefined)
    await subscribeToProviderUsage(controller, request, stream, "first")
    await vi.advanceTimersByTimeAsync(600_000)
    expect(mocks.build).not.toHaveBeenCalled()
    expect(stream.mock.calls[0][0].providerId).toBe("claude-code")
    const result = await getProviderUsage(controller, request)
    expect(result.quotas[0]?.used).toBe(5)
    await vi.advanceTimersByTimeAsync(600_000)
    expect(read).toHaveBeenCalledOnce()
})
