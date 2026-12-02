import { workspaceAccountUsageService } from "@core/account-usage/WorkspaceAccountUsageService"
import type { AccountUsage } from "@core/api"
import { ApiProfile } from "@shared/proto/dline/profile"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { Controller } from "../index"

const mocks = vi.hoisted(() => ({
    buildHandler: vi.fn(),
    readProfiles: vi.fn(),
    publish: vi.fn(),
}))

vi.mock("@core/api", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@core/api")>()),
    buildApiHandler: mocks.buildHandler,
}))
vi.mock("@core/controller/file/getApiProfiles", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@core/controller/file/getApiProfiles")>()),
    readApiProfiles: mocks.readProfiles,
}))
vi.mock("../state/subscribeToState", async (importOriginal) => ({
    ...(await importOriginal<typeof import("../state/subscribeToState")>()),
    sendAccountUsageUpdate: mocks.publish,
}))

const profile = ApiProfile.create({ id: "profile-a", provider: "claude-code", enabled: true })
const remote: AccountUsage = {
    currency: "USD",
    planType: "pro",
    quotas: [{ type: "5hour", label: "5 hour", used: 25, limit: 100 }],
    isAvailable: true,
    retrievedAt: "2026-11-05T00:00:00.000Z",
}

const flushAsync = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function controllerFor(selectedProfile = profile) {
    mocks.readProfiles.mockReturnValue([selectedProfile])
    let activeProfile = selectedProfile
    const controller = Object.create(Controller.prototype) as Controller & {
        readLocalDailyTokens: ReturnType<typeof vi.fn>
        setProfile: (next: ApiProfile) => void
    }
    Object.assign(controller, {
        task: { taskId: "task-a" },
        disposed: false,
        accountUsagePollingEnabled: true,
        accountUsageSubscriberId: `sub-${Math.random().toString(36).slice(2)}`,
        accountUsageProfileKey: undefined,
        _accountUsage: undefined as AccountUsage | undefined,
        readLocalDailyTokens: vi.fn(),
        stateManager: {
            getApiConfigurationForTask: () => ({ actModeProfileId: activeProfile.id }),
            getSettingsKeyForTask: () => "act",
        },
        setProfile: (next: ApiProfile) => {
            activeProfile = next
            mocks.readProfiles.mockReturnValue([next])
        },
    })
    return controller
}

describe("Controller account usage refresh", () => {
    beforeEach(() => {
        vi.clearAllMocks()
        workspaceAccountUsageService.clear()
        mocks.publish.mockResolvedValue(undefined)
    })

    afterEach(() => workspaceAccountUsageService.clear())

    it("keeps the last subscription reading when its polling policy skips a repeat", async () => {
        const getAccountUsage = vi.fn().mockResolvedValue(remote)
        mocks.buildHandler.mockReturnValue({ getAccountUsage, supportsAccountUsagePolling: false, abort: vi.fn() })
        const controller = controllerFor()

        controller.restartAccountUsagePolling()
        await flushAsync()
        const firstReading = controller.getAccountUsage()
        controller.restartAccountUsagePolling()
        await flushAsync()

        expect(getAccountUsage).toHaveBeenCalledTimes(1)
        expect(controller.getAccountUsage()).toBe(firstReading)
        expect(controller.getAccountUsage()).toMatchObject({ planType: "pro", quotas: remote.quotas })
        expect(controller.getAccountUsage()?.local).toBeUndefined()
        expect(controller.readLocalDailyTokens).not.toHaveBeenCalled()
    })

    it.each([
        "openai-native",
        "openrouter",
        "anthropic",
    ])("does not construct usage for %s without a capability", async (provider) => {
        mocks.buildHandler.mockReturnValue({ abort: vi.fn() })
        const controller = controllerFor(ApiProfile.create({ id: "profile-a", provider, enabled: true }))
        Reflect.set(controller, "_accountUsage", remote)

        controller.restartAccountUsagePolling()
        await flushAsync()

        expect(controller.getAccountUsage()).toBeUndefined()
        expect(controller.readLocalDailyTokens).not.toHaveBeenCalled()
        expect(mocks.publish.mock.calls.every(([, usage]) => usage === undefined)).toBe(true)
    })

    it.each([
        "claude-code",
        "openai-codex",
        "opencode",
        "antigravity",
    ])("does not attach local statistics to %s", async (provider) => {
        mocks.buildHandler.mockReturnValue({ getAccountUsage: vi.fn().mockResolvedValue(remote), abort: vi.fn() })
        const controller = controllerFor(ApiProfile.create({ id: "profile-a", provider, enabled: true }))

        controller.restartAccountUsagePolling()
        await flushAsync()

        expect(controller.getAccountUsage()?.quotas).toEqual(remote.quotas)
        expect(controller.getAccountUsage()?.local).toBeUndefined()
        expect(controller.getAccountUsage()?.dailyInputTokens).toBeUndefined()
        expect(controller.readLocalDailyTokens).not.toHaveBeenCalled()
    })

    it.each(["missing", "failed"])("does not replace a %s provider reading with local statistics", async (outcome) => {
        const getAccountUsage = vi.fn()
        if (outcome === "failed") getAccountUsage.mockRejectedValue(new Error("usage unavailable"))
        else getAccountUsage.mockResolvedValue(undefined)
        mocks.buildHandler.mockReturnValue({ getAccountUsage, abort: vi.fn() })
        const controller = controllerFor()

        controller.restartAccountUsagePolling()
        await flushAsync()

        expect(controller.getAccountUsage()).toBeUndefined()
        expect(controller.readLocalDailyTokens).not.toHaveBeenCalled()
        expect(mocks.publish.mock.calls.every(([, usage]) => usage === undefined)).toBe(true)
    })

    it("never leaks stale previous-profile usage from getAccountUsage() after switching profiles", async () => {
        mocks.buildHandler.mockReturnValue({ getAccountUsage: vi.fn().mockResolvedValue(remote), abort: vi.fn() })
        const controller = controllerFor()

        controller.restartAccountUsagePolling()
        await flushAsync()
        expect(controller.getAccountUsage()?.profileId).toBe("profile-a")

        const anthropicProfile = ApiProfile.create({ id: "profile-b", provider: "anthropic", enabled: true })
        mocks.buildHandler.mockReturnValue({ abort: vi.fn() })
        controller.setProfile(anthropicProfile)

        // Even before restartAccountUsagePolling finishes, getAccountUsage() checks the current target's profileKey.
        expect(controller.getAccountUsage()).toBeUndefined()
    })
})
