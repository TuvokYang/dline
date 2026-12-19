import type { Controller } from "@core/controller/index"
import { UpdateSettingsRequest } from "@shared/proto/dline/state"
import { describe, expect, it, vi } from "vitest"
import { updateSettings } from "../updateSettings"

function createController() {
    const setGlobalState = vi.fn()
    const controller = {
        stateManager: {
            setGlobalState,
            getGlobalSettingsKey: vi.fn(() => undefined),
            getWorkspaceSettingsKey: vi.fn(() => undefined),
            flushPendingState: vi.fn(async () => undefined),
        },
        configureGlobalComponents: vi.fn(async () => undefined),
        postStateToWebview: vi.fn(async () => undefined),
        task: undefined,
    } as unknown as Controller
    return { controller, setGlobalState }
}

describe("updateSettings environment reset cadence", () => {
    it("writes a whole number of turns", async () => {
        const { controller, setGlobalState } = createController()

        await updateSettings(controller, UpdateSettingsRequest.create({ environmentResetInterval: 12 }))

        expect(setGlobalState).toHaveBeenCalledWith("environmentResetInterval", 12)
    })

    it("writes 0 as an explicit off switch instead of dropping it as unset", async () => {
        const { controller, setGlobalState } = createController()

        await updateSettings(controller, UpdateSettingsRequest.create({ environmentResetInterval: 0 }))

        expect(setGlobalState).toHaveBeenCalledWith("environmentResetInterval", 0)
    })

    it("rejects a cadence outside 0 to 256 without writing anything", async () => {
        const { controller, setGlobalState } = createController()

        const invalid = UpdateSettingsRequest.create({ environmentResetInterval: 257, useAutoCondense: false })
        await expect(updateSettings(controller, invalid)).rejects.toThrow(
            "Environment reset interval must be an integer from 0 to 256 turns",
        )
        await expect(updateSettings(controller, UpdateSettingsRequest.create({ environmentResetInterval: -1 }))).rejects.toThrow(
            "Environment reset interval must be an integer from 0 to 256 turns",
        )

        expect(setGlobalState).not.toHaveBeenCalled()
    })

    it("carries the off switch and the upper bound over the wire", () => {
        const off = UpdateSettingsRequest.decode(
            UpdateSettingsRequest.encode(UpdateSettingsRequest.create({ environmentResetInterval: 0 })).finish(),
        )
        expect(off.environmentResetInterval).toBe(0)
        expect(UpdateSettingsRequest.decode(new Uint8Array()).environmentResetInterval).toBeUndefined()

        const atMaximum = UpdateSettingsRequest.decode(
            UpdateSettingsRequest.encode(UpdateSettingsRequest.create({ environmentResetInterval: 256 })).finish(),
        )
        expect(atMaximum.environmentResetInterval).toBe(256)
    })
})
