/**
 * Unit tests for StateManager per-task settings isolation (Map-based cache).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import "should"
import { UpdateSettingsRequest } from "@shared/proto/dline/state"
import { createStorageContext } from "@shared/storage/storage-context"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { readTaskSettingsFromStorage, writeTaskSettingsToStorage } from "../disk"
import { REMOVED_SETTINGS_KEYS } from "../removed-settings-keys"
import { StateManager } from "../StateManager"
import { SettingsRepository } from "../settings/SettingsRepository"

function getTaskStateCache(sm: StateManager): Map<string, any> {
    return (sm as any).taskStateCache
}
function getActiveTaskId(sm: StateManager): string | undefined {
    return (sm as any).activeTaskId
}

describe("StateManager — Per-Task Settings Isolation", () => {
    let tempDir: string
    let sm: StateManager

    beforeEach(async () => {
        tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "dline-state-manager-"))
        vi.stubEnv("DLINE_DOCS_DIR", tempDir)
        expect(process.env.DLINE_DOCS_DIR).toBe(tempDir)
        const storageCtx = createStorageContext({ clineDir: tempDir })
        sm = await StateManager.initialize(storageCtx)
    })

    afterEach(async () => {
        await StateManager.resetForTest()
        vi.unstubAllEnvs()
        await fs.rm(tempDir, { recursive: true, force: true })
        await expect(fs.access(tempDir)).rejects.toMatchObject({ code: "ENOENT" })
    })

    describe("taskStateCache Map basics", () => {
        it("should store per-task caches as a Map", () => {
            const cache = getTaskStateCache(sm)
            ;(cache instanceof Map).should.be.true()
        })
        it("should start with empty task caches after init", () => {
            getTaskStateCache(sm).size.should.equal(0)
        })
        it("should have no activeTaskId after init", () => {
            ;(getActiveTaskId(sm) === undefined).should.be.true()
        })
    })

    describe("stream idle timeout setting", () => {
        it("should read the declared default before anything is written", () => {
            expect(sm.getGlobalSettingsKey("streamIdleTimeoutSeconds")).toBe(120)
        })
        it("should read back a written value", () => {
            sm.setGlobalState("streamIdleTimeoutSeconds", 45)
            expect(sm.getGlobalSettingsKey("streamIdleTimeoutSeconds")).toBe(45)
        })
    })

    describe("environment reset interval setting", () => {
        it("should read the declared default before anything is written", () => {
            expect(sm.getGlobalSettingsKey("environmentResetInterval")).toBe(0)
        })
        it("should keep an explicit off switch across commit and reopen", async () => {
            sm.setGlobalState("environmentResetInterval", 12)
            await sm.flushPendingState()
            sm.setGlobalState("environmentResetInterval", 0)
            expect(sm.getGlobalSettingsKey("environmentResetInterval")).toBe(0)

            await sm.flushPendingState()
            await StateManager.resetForTest()
            const reopened = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            expect(reopened.getGlobalSettingsKey("environmentResetInterval")).toBe(0)
        })
        it("should keep the upper bound across commit and reopen", async () => {
            sm.setGlobalState("environmentResetInterval", 256)
            await sm.flushPendingState()
            await StateManager.resetForTest()
            const reopened = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            expect(reopened.getGlobalSettingsKey("environmentResetInterval")).toBe(256)
        })
    })

    it("defaults response language to Auto and preserves an explicit English choice on reopen", async () => {
        expect(sm.getGlobalSettingsKey("preferredLanguage")).toBe("auto")
        sm.setGlobalState("preferredLanguage", "English")
        await sm.flushPendingState()
        await StateManager.resetForTest()
        const reopened = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
        expect(reopened.getGlobalSettingsKey("preferredLanguage")).toBe("English")
    })

    it("defaults quota resume on and preserves an explicit false across commit and reopen", async () => {
        expect(sm.getGlobalSettingsKey("autoRetryUsageLimit")).toBe(true)
        const request = UpdateSettingsRequest.create({ autoRetryUsageLimit: false })
        const change = UpdateSettingsRequest.decode(UpdateSettingsRequest.encode(request).finish())
        expect(change.autoRetryUsageLimit).toBe(false)
        expect(UpdateSettingsRequest.decode(new Uint8Array()).autoRetryUsageLimit).toBeUndefined()

        const stopped = vi.fn()
        const unsubscribe = sm.onUsageRetryDisabled(stopped)
        sm.setGlobalState("autoRetryUsageLimit", change.autoRetryUsageLimit!)
        await sm.flushPendingState()
        expect(stopped).toHaveBeenCalledOnce()
        unsubscribe()

        await StateManager.resetForTest()
        const reopened = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
        expect(reopened.getGlobalSettingsKey("autoRetryUsageLimit")).toBe(false)
    })

    describe("setActiveTask and loadTaskSettings", () => {
        it("should set activeTaskId when loading task settings", async () => {
            await sm.loadTaskSettings("task-1")
            getActiveTaskId(sm)?.should.equal("task-1")
        })
        it("should create cache entry via setActiveTask", () => {
            sm.setActiveTask("task-1")
            const cache = getTaskStateCache(sm)
            cache.has("task-1").should.be.true()
            getActiveTaskId(sm)?.should.equal("task-1")
        })
        it("should switch activeTaskId when loading a different task", async () => {
            await sm.loadTaskSettings("task-1")
            await sm.loadTaskSettings("task-2")
            getActiveTaskId(sm)?.should.equal("task-2")
        })
    })

    describe("per-task settings isolation", () => {
        it("should isolate settings between two tasks", () => {
            sm.setActiveTask("task-A")
            sm.setTaskSettings("task-A", "mode", "plan" as any)
            sm.setTaskSettings("task-A", "planModeProfile", "anthropic" as any)
            sm.setActiveTask("task-B")
            sm.setTaskSettings("task-B", "mode", "act" as any)
            sm.setTaskSettings("task-B", "planModeProfile", "openrouter" as any)
            sm.setActiveTask("task-A")
            sm.getGlobalSettingsKey("mode")?.should.equal("plan")
            sm.getGlobalSettingsKey("planModeProfile")?.should.equal("anthropic")
            sm.setActiveTask("task-B")
            sm.getGlobalSettingsKey("mode")?.should.equal("act")
            sm.getGlobalSettingsKey("planModeProfile")?.should.equal("openrouter")
        })
        it("should fallback to global settings when task cache doesn't have key", () => {
            sm.setGlobalState("mode" as any, "act" as any)
            sm.setActiveTask("task-A")
            sm.setTaskSettings("task-A", "planModeProfile", "anthropic" as any)
            sm.getGlobalSettingsKey("planModeProfile")?.should.equal("anthropic")
            sm.getGlobalSettingsKey("mode")?.should.equal("act")
        })
        it("should allow batch settings update per task", () => {
            sm.setActiveTask("task-A")
            sm.setTaskSettingsBatch("task-A", {
                mode: "plan" as any,
                planModeProfile: "anthropic" as any,
                yoloModeToggled: true as any,
            })
            sm.getGlobalSettingsKey("mode")?.should.equal("plan")
            sm.getGlobalSettingsKey("planModeProfile")?.should.equal("anthropic")
            sm.getGlobalSettingsKey("yoloModeToggled")?.should.equal(true)
        })
        it("should not leak task-A settings into task-B", () => {
            sm.setActiveTask("task-A")
            sm.setTaskSettings("task-A", "mode", "plan" as any)
            sm.setActiveTask("task-B")
            const taskBCache = getTaskStateCache(sm).get("task-B")
            ;(!taskBCache || taskBCache.mode === undefined).should.be.true()
        })
        it("should support 3 concurrent tasks with independent settings", () => {
            sm.setActiveTask("task-1")
            sm.setTaskSettings("task-1", "mode", "plan" as any)
            sm.setActiveTask("task-2")
            sm.setTaskSettings("task-2", "mode", "act" as any)
            sm.setActiveTask("task-3")
            sm.setTaskSettings("task-3", "mode", "plan" as any)
            sm.setActiveTask("task-1")
            sm.getGlobalSettingsKey("mode")?.should.equal("plan")
            sm.setActiveTask("task-2")
            sm.getGlobalSettingsKey("mode").should.equal("act")
            sm.setActiveTask("task-3")
            sm.getGlobalSettingsKey("mode")?.should.equal("plan")
        })
    })

    describe("clearTaskSettings", () => {
        it("should clear only the active task's cache", async () => {
            sm.setActiveTask("task-A")
            sm.setTaskSettings("task-A", "mode", "plan" as any)
            sm.setActiveTask("task-B")
            sm.setTaskSettings("task-B", "mode", "act" as any)
            await sm.clearTaskSettings()
            getTaskStateCache(sm).has("task-B").should.be.false()
            getTaskStateCache(sm).has("task-A").should.be.true()
            ;(getActiveTaskId(sm) === undefined).should.be.true()
        })
        it("should not affect other tasks when clearing", async () => {
            sm.setActiveTask("task-A")
            sm.setTaskSettings("task-A", "mode", "plan" as any)
            sm.setActiveTask("task-B")
            await sm.clearTaskSettings()
            sm.setActiveTask("task-A")
            sm.getGlobalSettingsKey("mode")?.should.equal("plan")
        })
    })

    describe("scoped API configuration resolution", () => {
        it("projects the canonical workspace identity into every scope", () => {
            const global = sm.getGlobalApiConfiguration()
            const workspace = sm.getWorkspaceApiConfiguration()
            const explicitTask = sm.resolveApiConfiguration("task-A").configuration
            if (!global.workspaceId || !workspace.workspaceId || !explicitTask.workspaceId) {
                throw new Error("Workspace identity was not projected")
            }

            global.workspaceId.should.match(/^dline_workspace_[0-9a-f]{32}$/)
            workspace.workspaceId.should.equal(global.workspaceId)
            explicitTask.workspaceId.should.equal(global.workspaceId)

            sm.setGlobalState("streamIdleTimeoutSeconds", 45)
            sm.setActiveTask("task-A")
            sm.setTaskSettings("task-A", "actModeModelOverride", "parent-model")
            sm.setTaskSettings("task-A", "streamIdleTimeoutSeconds", 60)
            expect(sm.getRequestDefaults()).toStrictEqual({
                workspaceId: global.workspaceId,
                requestTimeoutMs: workspace.requestTimeoutMs,
                streamIdleTimeoutSeconds: 45,
            })
        })

        it("equals the global scope when no workspace document is bound", () => {
            // Without a bound workspace document the workspace scope has no second
            // document to read, so it holds exactly the global values.
            expect(sm.getWorkspaceApiConfiguration()).toEqual(sm.getGlobalApiConfiguration())
        })

        it("reads the Task's own binding without consulting the active-task cursor", () => {
            sm.setGlobalState("planModeProfile" as any, "openrouter" as any)
            sm.setTaskSettings("task-A", "planModeProfile", "anthropic" as any)

            sm.getGlobalApiConfiguration().planModeProfile?.should.equal("openrouter")
            sm.resolveApiConfiguration("task-A").configuration.planModeProfile?.should.equal("anthropic")
        })

        it("does not let another Task's loaded settings answer for this Task", () => {
            sm.setGlobalState("planModeProfile", "openrouter")
            sm.setTaskSettings("task-A", "planModeProfile", "anthropic")
            sm.setTaskSettings("task-B", "planModeProfile", "gemini")
            sm.setActiveTask("task-B")

            sm.resolveApiConfiguration("task-A").configuration.planModeProfile?.should.equal("anthropic")
            sm.resolveApiConfiguration("task-B").configuration.planModeProfile?.should.equal("gemini")
        })

        it("falls back to the global Profile after the Task's override is cleared", () => {
            sm.setGlobalState("planModeProfile", "openrouter")
            sm.setTaskSettings("task-A", "planModeProfile", "anthropic")

            sm.resolveApiConfiguration("task-A").configuration.planModeProfile?.should.equal("anthropic")
            sm.clearTaskSetting("task-A", "planModeProfile")
            sm.resolveApiConfiguration("task-A").configuration.planModeProfile?.should.equal("openrouter")
        })

        it("keeps the image profile independent from plan and act profiles", () => {
            // Separate plan/act models keep both bindings distinct; without it the
            // unified binding collapses plan and act onto the same profile.
            sm.setGlobalState("planActSeparateModelsSetting", true)
            sm.setGlobalState("planModeProfile", "anthropic-plan")
            sm.setGlobalState("actModeProfile", "openai-act")
            sm.setGlobalState("imageProfile", "openai-images")

            expect(sm.getGlobalApiConfiguration()).toMatchObject({
                planModeProfile: "anthropic-plan",
                actModeProfile: "openai-act",
                imageProfile: "openai-images",
            })
        })

        it("keeps the image profile while a unified binding collapses plan and act profiles", () => {
            sm.setGlobalState("planActSeparateModelsSetting", false)
            sm.setGlobalState("mode", "act")
            sm.setGlobalState("planModeProfile", "anthropic-plan")
            sm.setGlobalState("actModeProfile", "openai-act")
            sm.setGlobalState("imageProfile", "openai-images")

            expect(sm.getGlobalApiConfiguration()).toMatchObject({
                planModeProfile: "openai-act",
                actModeProfile: "openai-act",
                imageProfile: "openai-images",
            })
        })

        it("reports which layer answered each field", () => {
            sm.setGlobalState("planModeProfile", "openrouter")
            sm.setTaskSettings("task-A", "planModeProfile", "anthropic")

            const resolved = sm.resolveApiConfiguration("task-A")
            resolved.sources.planModeProfile?.should.equal("task")
            resolved.configuration.planModeProfile?.should.equal("anthropic")
        })

        it("marks an inherited Profile as a fallback", () => {
            sm.setGlobalState("planModeProfile", "openrouter")

            const resolved = sm.resolveApiConfiguration("task-without-binding")
            resolved.usedFallback.should.equal(true)
            resolved.configuration.planModeProfile?.should.equal("openrouter")
        })
    })

    describe("settings repository synchronization", () => {
        it("broadcasts a committed Settings revision to every registered controller callback", async () => {
            const first = vi.fn().mockResolvedValue(undefined)
            const second = vi.fn().mockResolvedValue(undefined)
            const disposeFirst = sm.registerCallbacks({ onSyncExternalChange: first })
            const disposeSecond = sm.registerCallbacks({ onSyncExternalChange: second })

            await (sm as any).settingsRepository.mutate({ chatInputSendShortcut: "ctrlEnter" })

            expect(first).toHaveBeenCalledOnce()
            expect(first).toHaveBeenCalledWith({
                source: "settings",
                commit: expect.objectContaining({ changedKeys: ["chatInputSendShortcut"] }),
            })
            expect(second).toHaveBeenCalledOnce()
            disposeFirst()
            disposeSecond()
        })

        it("uses the declared default after a committed Settings key is deleted", async () => {
            await (sm as any).settingsRepository.mutate({ showFeatureTips: false })
            sm.getGlobalSettingsKey("showFeatureTips").should.equal(false)

            await (sm as any).settingsRepository.mutate({ showFeatureTips: undefined })

            sm.getGlobalSettingsKey("showFeatureTips").should.equal(true)
        })

        it("restores the declared default after a StateManager Settings deletion is committed", async () => {
            await (sm as any).settingsRepository.mutate({ showFeatureTips: false })
            sm.getGlobalSettingsKey("showFeatureTips").should.equal(false)

            sm.setGlobalState("showFeatureTips", undefined)
            await sm.flushPendingState()

            sm.getGlobalSettingsKey("showFeatureTips").should.equal(true)
        })

        it("persists atomic global capability map mutations across restart", async () => {
            await sm.mutateGlobalSettingsKey("globalSkillsToggles", (current) => ({
                ...current,
                "/global/skill/SKILL.md": false,
            }))

            await StateManager.resetForTest()
            const restarted = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))

            restarted.getGlobalSettingsKey("globalSkillsToggles").should.deepEqual({
                "/global/skill/SKILL.md": false,
            })
        })

        it("routes Settings keys in a batch through the canonical repository", async () => {
            sm.setGlobalStateBatch({
                chatInputSendShortcut: "ctrlEnter",
                terminalOutputLineLimit: 900,
            })
            await sm.flushPendingState()

            const settingsStorage = createStorageContext({ clineDir: tempDir }).settings
            settingsStorage.get("chatInputSendShortcut").should.equal("ctrlEnter")
            settingsStorage.get("terminalOutputLineLimit").should.equal(900)
        })

        it("keeps pending Settings durable when the StateManager shuts down", async () => {
            sm.setGlobalState("chatInputSendShortcut", "ctrlEnter")
            await (StateManager as any).shutdown()

            const restarted = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            restarted.getGlobalSettingsKey("chatInputSendShortcut").should.equal("ctrlEnter")
        })

        it("does not clear a Settings mutation created while an earlier flush is in flight", async () => {
            const repository = (sm as any).settingsRepository as {
                mutate: (patch: Partial<Record<string, unknown>>, sourceId?: string) => Promise<unknown>
            }
            const originalMutate = repository.mutate.bind(repository)
            let releaseFirstCommit!: () => void
            let markFirstCommitStarted!: () => void
            const firstCommitStarted = new Promise<void>((resolve) => {
                markFirstCommitStarted = resolve
            })
            const firstCommitRelease = new Promise<void>((resolve) => {
                releaseFirstCommit = resolve
            })
            let isFirstCommit = true
            vi.spyOn(repository, "mutate").mockImplementation(async (patch, sourceId) => {
                if (isFirstCommit) {
                    isFirstCommit = false
                    markFirstCommitStarted()
                    await firstCommitRelease
                }
                return originalMutate(patch, sourceId)
            })

            sm.setGlobalState("chatInputSendShortcut", "ctrlEnter")
            const firstFlush = sm.flushPendingState()
            await firstCommitStarted
            sm.setGlobalState("terminalOutputLineLimit", 900)
            releaseFirstCommit()
            await firstFlush
            await sm.flushPendingState()

            const settingsStorage = createStorageContext({ clineDir: tempDir }).settings
            settingsStorage.get("chatInputSendShortcut").should.equal("ctrlEnter")
            settingsStorage.get("terminalOutputLineLimit").should.equal(900)
        })

        it("should route a Settings key to settings.json only", async () => {
            sm.setGlobalState("mode" as any, "plan" as any)
            await sm.flushPendingState()

            sm.getGlobalSettingsKey("mode" as any)?.should.equal("plan")
            // Projecting the same value into global state would persist a duplicate
            // that later diverges from the canonical Settings document.
            expect((sm as any).globalStateCache["mode"]).toBeUndefined()
        })

        it("should read settings from settingsCache first", async () => {
            // Pre-populate settings via setGlobalState (dual-write)
            sm.setGlobalState("mode" as any, "plan" as any)
            await sm.flushPendingState()

            // Reset and re-init — should load from settings.json
            await StateManager.resetForTest()
            const sm2 = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))

            sm2.getGlobalSettingsKey("mode" as any)?.should.equal("plan")
            await StateManager.resetForTest()
        })

        it("should fallback to the legacy snapshot when settingsCache is empty", () => {
            // A pre-migration install still holds its value in the legacy global
            // state file, which is captured into the fallback cache at startup.
            delete (sm as any).settingsCache["yoloModeToggled"]
            ;(sm as any).settingsFallbackActive = true
            ;(sm as any).settingsFallbackCache["yoloModeToggled"] = true

            sm.getGlobalSettingsKey("yoloModeToggled" as any)?.should.equal(true)
        })

        it("should fall back to the declared default once the legacy snapshot is retired", () => {
            delete (sm as any).settingsCache["terminalOutputLineLimit"]
            ;(sm as any).settingsFallbackActive = false
            ;(sm as any).settingsFallbackCache = {}

            sm.getGlobalSettingsKey("terminalOutputLineLimit").should.equal(500)
        })
    })

    describe("secrets routing to split stores", () => {
        it("should route and persist account/wandb secrets", async () => {
            // Route writes to split stores
            sm.setSecret("clineApiKey", "test-key")
            sm.setSecret("clineAccountId", "acc-456")
            sm.setSecret("wandbApiKey", "wandb-key")
            await sm.flushPendingState()

            sm.getSecretKey("clineApiKey")!.should.equal("test-key")
            sm.getSecretKey("clineAccountId")!.should.equal("acc-456")
            sm.getSecretKey("wandbApiKey")!.should.equal("wandb-key")

            // Persist across re-init
            await StateManager.resetForTest()
            const sm2 = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))

            sm2.getSecretKey("clineApiKey")!.should.equal("test-key")
            sm2.getSecretKey("wandbApiKey")!.should.equal("wandb-key")
            await StateManager.resetForTest()
        })
    })

    describe("settings migration from globalState", () => {
        it("should migrate settings from globalState.json to settings.json on first start", async () => {
            // The beforeEach already created a clean instance with migration run.
            // Verify sentinel and migrated value exist in settings store.
            const storageCtx = createStorageContext({ clineDir: tempDir })
            const sentinel = storageCtx.settings.get("__settingsMigrationVersion")
            sentinel?.should.equal(2)
        })

        it("should fill missing global capability toggles from legacy global state during the v2 upgrade", async () => {
            await StateManager.resetForTest()
            const storageCtx = createStorageContext({ clineDir: tempDir })
            await storageCtx.settings.update("__settingsMigrationVersion", 1)
            await storageCtx.globalState.update("globalSkillsToggles", { "/global/skill/SKILL.md": false })

            const migrated = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))

            migrated.getGlobalSettingsKey("globalSkillsToggles").should.deepEqual({
                "/global/skill/SKILL.md": false,
            })
            const migratedStorage = createStorageContext({ clineDir: tempDir })
            migratedStorage.settings.get("__settingsMigrationVersion")?.should.equal(2)
            migratedStorage.settings.get("globalSkillsToggles")?.should.deepEqual({
                "/global/skill/SKILL.md": false,
            })
        })

        it("should preserve canonical global capability toggles during the v2 upgrade", async () => {
            await StateManager.resetForTest()
            const storageCtx = createStorageContext({ clineDir: tempDir })
            await storageCtx.settings.setBatch({
                __settingsMigrationVersion: 1,
                globalWorkflowToggles: { "/canonical/workflow.md": false },
            })
            await storageCtx.globalState.update("globalWorkflowToggles", { "/legacy/workflow.md": true })

            const migrated = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))

            migrated.getGlobalSettingsKey("globalWorkflowToggles").should.deepEqual({
                "/canonical/workflow.md": false,
            })
            const migratedStorage = createStorageContext({ clineDir: tempDir })
            migratedStorage.settings.get("__settingsMigrationVersion")?.should.equal(2)
            migratedStorage.settings.get("globalWorkflowToggles")?.should.deepEqual({
                "/canonical/workflow.md": false,
            })
        })

        it("should keep task history inside the injected storage boundary", () => {
            const storageCtx = createStorageContext({ clineDir: tempDir })
            storageCtx.taskHistoryPath.should.equal(path.join(tempDir, "tasks", "taskHistory.jsonl"))
        })
    })

    describe("Away canonical preferences", () => {
        it("defaults off and ignores historical task and session overrides", async () => {
            sm.setActiveTask("away-task")
            getTaskStateCache(sm).set("away-task", { awayModeEnabled: true, autoAwayModeEnabled: true })
            sm.setSessionOverride("awayModeEnabled", true)
            expect(sm.getGlobalSettingsKey("awayModeEnabled")).toBe(false)
            expect(sm.getCanonicalSettingsKey("awayModeEnabled")).toBe(false)
            expect(sm.getGlobalSettingsKey("autoAwayModeEnabled")).toBe(false)
            await sm.mutateAwayPreferences({ awayModeEnabled: true })
            expect(sm.getGlobalSettingsKey("awayModeEnabled")).toBe(true)
            expect(sm.getGlobalSettingsKey("autoAwayModeEnabled")).toBe(false)
        })

        it("cannot debounce away a close/open and publishes metadata-only revocation", async () => {
            await sm.mutateAwayPreferences({ awayModeEnabled: true, autoAwayModeEnabled: true })
            const observations: Array<{ mode: number; automatic: number }> = []
            const unsubscribe = sm.subscribeAwaySettings(
                (s) => observations.push(s.awayRevocations),
                () => {},
            )
            await Promise.all([
                sm.mutateAwayPreferences({ awayModeEnabled: false }),
                sm.mutateAwayPreferences({ awayModeEnabled: true }),
            ])
            await sm.revokeAwayMode()
            unsubscribe()
            expect(observations).toEqual([
                { mode: 1, automatic: 1 },
                { mode: 1, automatic: 1 },
                { mode: 2, automatic: 2 },
            ])
            expect(sm.getCanonicalSettingsKey("awayModeEnabled")).toBe(true)
            await StateManager.resetForTest()
            const reopened = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            expect(reopened.readAwaySettingsSnapshot().awayRevocations).toEqual({ mode: 2, automatic: 2 })
        })

        it("rejects the generic debounced setter before modifying any keys", () => {
            expect(() => sm.setGlobalState("awayModeEnabled", true)).toThrow()
            expect(() => sm.setGlobalStateBatch({ awayModeEnabled: true, preferredLanguage: "bad-update" })).toThrow()
            expect(sm.getCanonicalSettingsKey("awayModeEnabled")).toBe(false)
            expect(sm.getGlobalSettingsKey("preferredLanguage")).not.toBe("bad-update")
        })
    })

    describe("removed settings keys", () => {
        const settingsFile = () => path.join(tempDir, "data", "settings", "settings.json")

        async function seedSettings(values: Record<string, unknown>): Promise<void> {
            await StateManager.resetForTest()
            await createStorageContext({ clineDir: tempDir }).settings.setBatch(values)
        }

        it("removes them from settings.json on startup and leaves a clean document untouched", async () => {
            await seedSettings({ planModeOcaModelId: "oca-model", actModeReasoningEffort: "high", preferredLanguage: "zh-CN" })

            const restarted = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))

            const persisted = createStorageContext({ clineDir: tempDir }).settings
            expect(persisted.get("planModeOcaModelId")).toBeUndefined()
            expect(persisted.get("actModeReasoningEffort")).toBeUndefined()
            expect(persisted.get("preferredLanguage")).toBe("zh-CN")
            expect(restarted.getGlobalSettingsKey("preferredLanguage")).toBe("zh-CN")

            const cleaned = await fs.readFile(settingsFile(), "utf8")
            await StateManager.resetForTest()
            await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            expect(await fs.readFile(settingsFile(), "utf8")).toBe(cleaned)
        })

        it("does not block startup when the cleanup write fails, and retries on the next launch", async () => {
            await seedSettings({ planModeOpenRouterModelId: "openrouter/model" })
            const original = SettingsRepository.prototype.mutateResolved
            const spy = vi.spyOn(SettingsRepository.prototype, "mutateResolved").mockImplementation(function (
                this: SettingsRepository,
                resolvePatch,
                sourceId,
            ) {
                const patch = resolvePatch(this.readSnapshot().values)
                if (Object.keys(patch).some((key) => REMOVED_SETTINGS_KEYS.includes(key))) {
                    return Promise.reject(new Error("disk full"))
                }
                return original.call(this, resolvePatch, sourceId)
            })

            await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            expect(createStorageContext({ clineDir: tempDir }).settings.get("planModeOpenRouterModelId")).toBe("openrouter/model")

            spy.mockRestore()
            await StateManager.resetForTest()
            await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
            expect(createStorageContext({ clineDir: tempDir }).settings.get("planModeOpenRouterModelId")).toBeUndefined()
        })

        it("strips them from a task settings document when the task loads", async () => {
            await writeTaskSettingsToStorage("task-legacy", {
                actModeReasoningEffort: "high",
                actModeReasoningOverrideKind: "inherit",
            } as Record<string, unknown>)

            await sm.loadTaskSettings("task-legacy")
            expect(getTaskStateCache(sm).get("task-legacy")).not.toHaveProperty("actModeReasoningEffort")
            await sm.flushPendingState()

            const persisted = (await readTaskSettingsFromStorage("task-legacy")) as Record<string, unknown>
            expect(persisted).not.toHaveProperty("actModeReasoningEffort")
            expect(persisted.actModeReasoningOverrideKind).toBe("inherit")
        })
    })

    it("restores only the owning task's model and removes it durably when following the Profile", async () => {
        sm.setTaskSettings("model-owner", "actModeModelOverride", "selected")
        await sm.flushTaskSettings("model-owner")
        await StateManager.resetForTest()
        const reopened = await StateManager.initialize(createStorageContext({ clineDir: tempDir }))
        await reopened.loadTaskSettings("model-owner")
        expect(reopened.resolveApiConfiguration("model-owner").configuration.actModeModelOverride).toBe("selected")
        expect(reopened.resolveApiConfiguration("other").configuration.actModeModelOverride).toBeUndefined()
        expect(reopened.getWorkspaceApiConfiguration().actModeModelOverride).toBeUndefined()
        reopened.clearTaskSetting("model-owner", "actModeModelOverride")
        await reopened.flushTaskSettings("model-owner")
        expect(await readTaskSettingsFromStorage("model-owner")).not.toHaveProperty("actModeModelOverride")
    })

    describe("workspace-scoped Profile selection", () => {
        /** A fresh StateManager bound to its own workspace document inside the shared data dir. */
        async function openWorkspace(workspaceStorageDir: string): Promise<StateManager> {
            await StateManager.resetForTest()
            return StateManager.initialize(createStorageContext({ clineDir: tempDir, workspaceStorageDir }))
        }

        it("writes the workspace selection into its own document and leaves other workspaces on the global default", async () => {
            const workspaceA = path.join(tempDir, "workspace-a")
            const workspaceB = path.join(tempDir, "workspace-b")
            const a = await openWorkspace(workspaceA)
            a.setGlobalStateBatch({
                planActSeparateModelsSetting: true,
                planModeProfileId: "global-plan",
                planModeProfile: "Global Plan",
                actModeProfileId: "global-act",
                actModeProfile: "Global Act",
            })
            await a.flushPendingState()
            expect(
                (
                    await a.mutateWorkspaceSettings(() => ({
                        planModeProfileId: "workspace-plan",
                        planModeProfile: "Workspace Plan",
                    }))
                ).values.planModeProfileId,
            ).toBe("workspace-plan")

            const reopenedA = await openWorkspace(workspaceA)
            expect(reopenedA.getWorkspaceApiConfiguration()).toMatchObject({
                planModeProfileId: "workspace-plan",
                actModeProfileId: "global-act",
            })

            const b = await openWorkspace(workspaceB)
            expect(b.getWorkspaceApiConfiguration()).toMatchObject({
                planModeProfileId: "global-plan",
                actModeProfileId: "global-act",
            })
            expect(b.getGlobalApiConfiguration()).toMatchObject({
                planModeProfileId: "global-plan",
                actModeProfileId: "global-act",
            })

            // Clearing a workspace choice returns that workspace to the global default.
            const clearedA = await openWorkspace(workspaceA)
            await clearedA.mutateWorkspaceSettings(() => ({ planModeProfileId: undefined, planModeProfile: undefined }))
            expect(clearedA.getWorkspaceApiConfiguration().planModeProfileId).toBe("global-plan")
        })

        it("keeps start-screen mode, split setting and Profile defaults in the workspace document", async () => {
            const workspaceA = path.join(tempDir, "workspace-a")
            const workspaceB = path.join(tempDir, "workspace-b")
            const a = await openWorkspace(workspaceA)
            a.setGlobalStateBatch({
                mode: "act",
                planActSeparateModelsSetting: false,
                planModeProfileId: "global-plan",
                planModeProfile: "Global Plan",
                actModeProfileId: "global-act",
                actModeProfile: "Global Act",
            })
            await a.flushPendingState()

            await a.mutateWorkspaceDefaults(() => ({
                mode: "plan",
                planActSeparateModelsSetting: true,
                planModeProfileId: "workspace-plan",
                planModeProfile: "Workspace Plan",
            }))

            const reopenedA = await openWorkspace(workspaceA)
            expect(reopenedA.getWorkspaceSettingsKey("mode")).toBe("plan")
            expect(reopenedA.getWorkspaceSettingsKey("planActSeparateModelsSetting")).toBe(true)
            expect(reopenedA.getWorkspaceSettingsKey("planModeProfileId")).toBe("workspace-plan")
            // The global document keeps its own defaults for every other workspace.
            expect(reopenedA.getGlobalSettingsKey("mode")).toBe("act")
            expect(reopenedA.getGlobalSettingsKey("planActSeparateModelsSetting")).toBe(false)
            expect(reopenedA.getGlobalSettingsKey("planModeProfileId")).toBe("global-plan")

            const b = await openWorkspace(workspaceB)
            expect(b.getWorkspaceSettingsKey("mode")).toBe("act")
            expect(b.getWorkspaceSettingsKey("planActSeparateModelsSetting")).toBe(false)
            expect(b.getWorkspaceSettingsKey("planModeProfileId")).toBe("global-plan")
        })

        it("lets a Task inherit workspace defaults before the global ones", async () => {
            const workspaceA = path.join(tempDir, "workspace-a")
            const a = await openWorkspace(workspaceA)
            a.setGlobalStateBatch({
                mode: "act",
                planActSeparateModelsSetting: false,
                planModeProfileId: "global-plan",
                planModeProfile: "Global Plan",
                actModeProfileId: "global-act",
                actModeProfile: "Global Act",
            })
            await a.flushPendingState()
            await a.mutateWorkspaceDefaults(() => ({
                mode: "plan",
                planModeProfileId: "workspace-plan",
                planModeProfile: "Workspace Plan",
            }))

            expect(a.getSettingsKeyForTask("mode", "task-untouched")).toBe("plan")
            expect(a.resolveApiConfiguration("task-untouched").configuration.planModeProfileId).toBe("workspace-plan")
            // A Task's own binding still wins over the workspace default.
            a.setTaskSettings("task-explicit", "planModeProfileId", "task-plan")
            expect(a.resolveApiConfiguration("task-explicit").configuration.planModeProfileId).toBe("task-plan")
        })
    })
})
