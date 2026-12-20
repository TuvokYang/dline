import { mkdir, mkdtemp, rm } from "node:fs/promises"
import path from "node:path"
import type { Controller } from "@core/controller/index"
import { StateManager } from "@core/storage/StateManager"
import { focusSettings } from "@shared/FocusChainSettings"
import { UpdateSettingsRequest } from "@shared/proto/dline/state"
import { createStorageContext } from "@shared/storage/storage-context"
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

describe("Context Manager Focus Chain settings", () => {
    it("merges sparse wire updates into the latest value and reads all thresholds after a restart", async () => {
        await mkdir("tmp", { recursive: true })
        const root = await mkdtemp(path.resolve("tmp", "focus-settings-"))
        vi.stubEnv("DLINE_DOCS_DIR", root)
        try {
            const sm = await StateManager.initialize(createStorageContext({ clineDir: root }))
            const { controller } = createController()
            Object.assign(controller, { stateManager: sm })
            sm.setGlobalState("focusChainSettings", { enabled: true, remindClineInterval: 8 })
            expect(focusSettings(sm.getGlobalSettingsKey("focusChainSettings"))).toMatchObject({
                progressRounds: 3,
                progressMinutes: 5,
                slowItemMinutes: 30,
            })
            for (const focusChainPatch of [
                { progressMinutes: 12 },
                { slowItemMinutes: 45 },
                { progressRounds: 4 },
                { enabled: false },
            ]) {
                const request = UpdateSettingsRequest.create({ focusChainPatch })
                await updateSettings(controller, UpdateSettingsRequest.decode(UpdateSettingsRequest.encode(request).finish()))
            }
            expect(sm.getGlobalSettingsKey("focusChainSettings")).toEqual({
                enabled: false,
                remindClineInterval: 8,
                progressRounds: 4,
                progressMinutes: 12,
                slowItemMinutes: 45,
            })
            const legacy = UpdateSettingsRequest.create({ focusChainSettings: { enabled: false, remindClineInterval: 9 } })
            await updateSettings(controller, UpdateSettingsRequest.decode(UpdateSettingsRequest.encode(legacy).finish()))
            sm.setTaskSettings("older-task", "focusChainSettings", { enabled: true, remindClineInterval: 1 })
            await sm.flushPendingState()
            await StateManager.resetForTest()
            const reopened = await StateManager.initialize(createStorageContext({ clineDir: root }))
            await reopened.loadTaskSettings("older-task")
            expect(reopened.getScopedCapabilityToggles("task", "focusChainSettings")).toMatchObject({
                enabled: true,
                remindClineInterval: 1,
            })
            expect(reopened.getGlobalSettingsKey("focusChainSettings")).toEqual({
                enabled: false,
                remindClineInterval: 9,
                progressRounds: 4,
                progressMinutes: 12,
                slowItemMinutes: 45,
            })
        } finally {
            await StateManager.resetForTest()
            vi.unstubAllEnvs()
            await rm(root, { recursive: true, force: true })
        }
    })

    it("rejects invalid thresholds before any sibling setting is written", async () => {
        const { controller, setGlobalState } = createController()
        const request = UpdateSettingsRequest.create({ focusChainPatch: { progressMinutes: 0 }, useAutoCondense: false })
        await expect(updateSettings(controller, request)).rejects.toThrow(/progressMinutes/)
        expect(setGlobalState).not.toHaveBeenCalled()
    })
})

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
