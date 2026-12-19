import type { Controller } from "@core/controller"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import {
    type AutomaticModelProvider,
    AutomaticModelRefresh,
    resolveAutomaticModelProvider,
    stopAutomaticModelRefresh,
    syncAutomaticModelRefresh,
} from "../automaticModelRefresh"

const mocks = vi.hoisted(() => ({
    profiles: vi.fn(),
    openrouter: vi.fn(),
    vercel: vi.fn(),
}))
vi.mock("@core/controller/file/getApiProfiles", () => ({ readApiProfiles: mocks.profiles }))
vi.mock("../refreshOpenRouterModels", () => ({ refreshOpenRouterModels: mocks.openrouter }))
vi.mock("../refreshVercelAiGatewayModels", () => ({ refreshVercelAiGatewayModels: mocks.vercel }))
vi.mock("@shared/services/Logger", () => ({ Logger: { warn: vi.fn() } }))

function fixture(taskId: string | undefined = "task-a") {
    let shown: string | undefined = taskId
    let attached = true
    let mode = "plan"
    let planModeProfileId = "router-profile"
    let actModeProfileId = "vercel-profile"
    const resolveApiConfiguration = vi.fn((id: string) => {
        expect(id).toBe(shown)
        return { configuration: { planModeProfileId, actModeProfileId } }
    })
    const getSettingsKeyForTask = vi.fn((key: string, id: string) => {
        expect(key).toBe("mode")
        expect(id).toBe(shown)
        return mode
    })
    const controller = {
        isUiAttached: () => attached,
        getCurrentTaskId: () => shown,
        stateManager: { resolveApiConfiguration, getSettingsKeyForTask },
    } as unknown as Controller
    return {
        controller,
        resolveApiConfiguration,
        getSettingsKeyForTask,
        show: (id: string | undefined) => {
            shown = id
        },
        detach: () => {
            attached = false
        },
        setMode: (value: string) => {
            mode = value
        },
        setProfile: (id: string) => {
            planModeProfileId = id
            actModeProfileId = id
        },
    }
}

beforeEach(() => {
    vi.useFakeTimers()
    mocks.profiles.mockReturnValue([
        { id: "router-profile", name: "Router name", provider: "openrouter", enabled: true },
        { id: "vercel-profile", name: "Gateway name", provider: "vercel-ai-gateway", enabled: true },
        { id: "other-profile", name: "Other", provider: "openai", enabled: true },
        { id: "disabled", name: "Disabled", provider: "openrouter", enabled: false },
    ])
    mocks.openrouter.mockResolvedValue({})
    mocks.vercel.mockResolvedValue({})
})
afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    vi.clearAllMocks()
})

describe("automatic model refresh eligibility", () => {
    it("does not resolve a workspace/global Profile when no task is open", () => {
        const empty = fixture()
        empty.show(undefined)
        expect(resolveAutomaticModelProvider(empty.controller)).toBeUndefined()
        expect(empty.resolveApiConfiguration).not.toHaveBeenCalled()
        empty.detach()
        expect(resolveAutomaticModelProvider(empty.controller)).toBeUndefined()
        expect(empty.resolveApiConfiguration).not.toHaveBeenCalled()
    })

    it("uses the explicit task and its active mode, not both configured providers", () => {
        const panel = fixture()
        expect(resolveAutomaticModelProvider(panel.controller)).toBe("openrouter")
        panel.setMode("act")
        expect(resolveAutomaticModelProvider(panel.controller)).toBe("vercel-ai-gateway")
        expect(panel.getSettingsKeyForTask).toHaveBeenLastCalledWith("mode", "task-a")
    })

    it("prefers this opening's committed Profile and mode over a shared configuration cursor", () => {
        const panel = fixture()
        panel.controller.task = {
            taskId: "task-a",
            owners: { settings: { mode: "act", actModeProfileId: "router-profile" } },
        } as Controller["task"]
        expect(resolveAutomaticModelProvider(panel.controller)).toBe("openrouter")
    })

    it.each(["other-profile", "disabled", "missing"])("does not refresh an ineligible Profile: %s", (profile) => {
        const panel = fixture()
        panel.setProfile(profile)
        expect(resolveAutomaticModelProvider(panel.controller)).toBeUndefined()
    })

    it("resolves unique legacy Profile names but rejects ambiguous names", () => {
        const panel = fixture()
        panel.setProfile("Router name")
        expect(resolveAutomaticModelProvider(panel.controller)).toBe("openrouter")
        mocks.profiles.mockReturnValue([
            { id: "a", name: "Router name", provider: "openrouter" },
            { id: "b", name: "Router name", provider: "vercel-ai-gateway" },
        ])
        expect(resolveAutomaticModelProvider(panel.controller)).toBeUndefined()
    })

    it("fails closed when task settings are not available", () => {
        const panel = fixture()
        panel.resolveApiConfiguration.mockImplementation(() => {
            throw new Error("opening")
        })
        expect(resolveAutomaticModelProvider(panel.controller)).toBeUndefined()
    })
})

describe("automatic model refresh lifecycle", () => {
    it("does no work and holds no timer without an eligible task", async () => {
        const refresh = vi.fn()
        const scheduler = new AutomaticModelRefresh(() => undefined, refresh)
        scheduler.sync()
        await vi.advanceTimersByTimeAsync(2 * MODEL_LIST_TTL_MS)
        expect(refresh).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
    })

    it("refreshes once on activation and once per TTL, not per state publication", async () => {
        const refresh = vi.fn().mockResolvedValue({})
        const scheduler = new AutomaticModelRefresh(() => "openrouter", refresh)
        scheduler.sync()
        scheduler.sync()
        scheduler.sync()
        await vi.advanceTimersByTimeAsync(0)
        expect(refresh.mock.calls).toEqual([["openrouter"]])
        await vi.advanceTimersByTimeAsync(MODEL_LIST_TTL_MS - 1)
        expect(refresh).toHaveBeenCalledTimes(1)
        scheduler.sync()
        await vi.advanceTimersByTimeAsync(1)
        expect(refresh).toHaveBeenCalledTimes(2)
        expect(vi.getTimerCount()).toBe(1)
        scheduler.stop()
        expect(vi.getTimerCount()).toBe(0)
    })

    it("revokes the old provider on switch and stops on close even without a final publication", async () => {
        let provider: AutomaticModelProvider | undefined = "openrouter"
        const refresh = vi.fn().mockResolvedValue({})
        const scheduler = new AutomaticModelRefresh(() => provider, refresh)
        scheduler.sync()
        await vi.advanceTimersByTimeAsync(0)
        provider = "vercel-ai-gateway"
        scheduler.sync()
        await vi.advanceTimersByTimeAsync(0)
        expect(refresh.mock.calls).toEqual([["openrouter"], ["vercel-ai-gateway"]])
        provider = undefined
        await vi.advanceTimersByTimeAsync(2 * MODEL_LIST_TTL_MS)
        expect(refresh).toHaveBeenCalledTimes(2)
        expect(vi.getTimerCount()).toBe(0)
    })

    it("rechecks eligibility before starting a queued refresh", async () => {
        const refresh = vi.fn().mockResolvedValue({})
        let provider: AutomaticModelProvider | undefined = "openrouter"
        const scheduler = new AutomaticModelRefresh(() => provider, refresh)
        scheduler.sync()
        provider = undefined
        scheduler.stop()
        await vi.advanceTimersByTimeAsync(0)
        expect(refresh).not.toHaveBeenCalled()
        expect(vi.getTimerCount()).toBe(0)
    })

    it("recovers on the next TTL after rejection without an immediate retry loop", async () => {
        const refresh = vi.fn().mockRejectedValueOnce(new Error("offline")).mockResolvedValue({})
        const scheduler = new AutomaticModelRefresh(() => "openrouter", refresh)
        scheduler.sync()
        await vi.advanceTimersByTimeAsync(0)
        scheduler.sync()
        expect(refresh).toHaveBeenCalledTimes(1)
        await vi.advanceTimersByTimeAsync(MODEL_LIST_TTL_MS)
        expect(refresh).toHaveBeenCalledTimes(2)
        scheduler.stop()
    })

    it("keeps panel eligibility independent and tears down only the detached panel", async () => {
        const a = fixture("task-a")
        const b = fixture("task-b")
        b.setMode("act")
        syncAutomaticModelRefresh(a.controller)
        syncAutomaticModelRefresh(b.controller)
        syncAutomaticModelRefresh(a.controller)
        await vi.advanceTimersByTimeAsync(0)
        expect(mocks.openrouter).toHaveBeenCalledExactlyOnceWith(a.controller)
        expect(mocks.vercel).toHaveBeenCalledExactlyOnceWith(b.controller)
        a.detach()
        stopAutomaticModelRefresh(a.controller)
        await vi.advanceTimersByTimeAsync(MODEL_LIST_TTL_MS)
        expect(mocks.openrouter).toHaveBeenCalledTimes(1)
        expect(mocks.vercel).toHaveBeenCalledTimes(2)
        b.show(undefined)
        syncAutomaticModelRefresh(b.controller)
        expect(vi.getTimerCount()).toBe(0)
        stopAutomaticModelRefresh(b.controller)
    })
})
