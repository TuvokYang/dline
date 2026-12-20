import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import type { Controller } from "@core/controller"
import { getApiProfiles, writeApiProfilesToFile } from "@core/controller/file/getApiProfiles"
import { FileLock } from "@core/storage/backend/jsonl/FileLock"
import { getDlineDataDir, readTaskSettingsFromStorage } from "@core/storage/disk"
import { StateManager } from "@core/storage/StateManager"
import { resolveOtelStorageLayout } from "@core/storage/telemetry-remote/OtelStorageLayout"
import { UsageOutboxRepository } from "@core/storage/telemetry-remote/UsageOutboxRepository"
import { EmptyRequest } from "@shared/proto/dline/common"
import { ApiProfile } from "@shared/proto/dline/profile"
import { createStorageContext } from "@shared/storage/storage-context"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

vi.mock("@core/model-registry/ModelRegistry", () => ({
    ModelRegistry: { getInstance: () => ({ isInitialized: true, getProviderCatalog: () => undefined }) },
}))

const profile = ApiProfile.create({
    id: "selected",
    name: "Selected",
    provider: "openai",
    modelId: "custom",
    enabled: true,
    usedFor: ["plan", "act"],
})

describe("Profile catalog and state durability", () => {
    let root: string
    let storage: ReturnType<typeof createStorageContext>
    let state: StateManager
    let controller: Controller
    let catalog: string
    const read = () => getApiProfiles(controller, EmptyRequest.create())

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "dline-profile-contention-"))
        for (const key of ["DLINE_DIR", "DLINE_DOCS_DIR", "DLINE_HOME_DIR"]) vi.stubEnv(key, root)
        storage = createStorageContext({ clineDir: root })
        expect(getDlineDataDir()).toBe(storage.dataDir)
        state = await StateManager.initialize(storage)
        controller = { stateManager: state, postStateToWebview: vi.fn(async () => {}) } as unknown as Controller
        catalog = path.join(storage.dataDir, "settings", "api_profiles.json")
        await writeApiProfilesToFile(catalog, [profile])
        await read()
        expect(state.getGlobalApiConfiguration().actModeProfileId).toBe(profile.id)
    })

    afterEach(async () => {
        vi.restoreAllMocks()
        await StateManager.resetForTest()
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
    })

    it.each(["settings", "outbox", "catalog"] as const)("reads stable bindings while a %s writer waits", async (kind) => {
        const layout = resolveOtelStorageLayout(storage.dataDir)
        const outbox = new UsageOutboxRepository(layout)
        await outbox.activateAttempts(1)
        const target = { settings: storage.settingsFilePath, outbox: layout.usageOutboxPath, catalog }[kind]
        let written = false
        let returned = false
        const lock = new FileLock()
        await lock.acquire(target)
        const start = performance.now()
        const write = async () => {
            if (kind === "settings") {
                state.setGlobalState("streamIdleTimeoutSeconds", 45)
                await state.flushPendingState()
            } else if (kind === "outbox") {
                expect(await outbox.activateAttempts(1)).toBe("active")
            } else {
                await new FileLock().withLock(catalog, () => writeApiProfilesToFile(catalog, [profile]))
            }
            written = true
        }
        const pending = write()
        const reading = read().then((result) => {
            returned = true
            console.info("Catalog read ms", kind, performance.now() - start)
            return result
        })
        try {
            await delay(320)
            expect(written).toBe(false)
            expect(returned).toBe(true)
        } finally {
            await lock.release(target)
            await pending
            expect((await reading).profiles.map((item) => item.id)).toEqual([profile.id])
            expect(written).toBe(true)
        }
    })

    it("does not queue four readers behind a stalled unrelated state commit", async () => {
        const store = storage.globalStateBackingStore
        const save = store.setBatchAsync.bind(store)
        let release!: () => void
        const gate = new Promise<void>((resolve) => {
            release = resolve
        })
        let signal!: () => void
        const started = new Promise<void>((resolve) => {
            signal = resolve
        })
        vi.spyOn(store, "setBatchAsync").mockImplementationOnce(async (values) => {
            signal()
            await gate
            return save(values)
        })
        state.setGlobalState("welcomeViewCompleted", true)
        const pending = state.flushPendingState()
        await Promise.race([
            started,
            pending.then(() => {
                throw new Error("Global write was not exercised")
            }),
        ])
        const start = performance.now()
        state.setTaskSettings("isolated", "actModeProfileId", "new")
        const saved = state.flushTaskSettings("isolated")
        const reads = Promise.all(Array.from({ length: 4 }, read)).then((results) => {
            console.info("Four catalog reads ms", performance.now() - start)
            return results
        })
        const elapsed = new AbortController()
        try {
            const timeout = delay(2000, false, { signal: elapsed.signal })
            expect(await Promise.race([Promise.all([reads, saved]).then(() => true), timeout])).toBe(true)
            expect(await readTaskSettingsFromStorage("isolated")).toMatchObject({ actModeProfileId: "new" })
        } finally {
            elapsed.abort()
            release()
            await pending
            for (const result of await reads) expect(result.profiles[0].id).toBe(profile.id)
        }
    })

    it("closing one task cannot discard a peer's concurrent Profile edit", async () => {
        state.setTaskSettings("closing", "actModeProfileId", "first")
        state.setTaskSettings("peer", "actModeProfileId", "before")
        const closed = state.clearTaskSettings("closing")
        state.setTaskSettings("peer", "actModeProfileId", "after")
        await closed
        await state.flushPendingState()
        expect(await readTaskSettingsFromStorage("closing")).toMatchObject({ actModeProfileId: "first" })
        expect(await readTaskSettingsFromStorage("peer")).toMatchObject({ actModeProfileId: "after" })
    })

    it("joins an in-flight Task commit and drains a later edit before shutdown", async () => {
        state.setTaskSettings("joined", "actModeProfileId", "first")
        const pending = state.flushTaskSettings("joined")
        const global = state.flushPendingState()
        state.setTaskSettingsBatch("joined", { actModeProfileId: "second", planModeProfileId: "plan" })
        await Promise.all([pending, global, StateManager.shutdown()])
        expect(await readTaskSettingsFromStorage("joined")).toMatchObject({
            actModeProfileId: "second",
            planModeProfileId: "plan",
        })
    })

    it("rejects a failed close and retries the latest binding without blocking a peer", async () => {
        await readTaskSettingsFromStorage("broken")
        const file = path.join(root, "tasks", "broken", "settings.json")
        await writeFile(file, "{")
        state.setTaskSettingsBatch("broken", { actModeProfileId: "old", planModeProfileId: "keep" })
        await expect(state.clearTaskSettings("broken")).rejects.toThrow()
        state.setTaskSettings("unaffected", "actModeProfileId", "ok")
        await state.flushTaskSettings("unaffected")
        expect(await readTaskSettingsFromStorage("unaffected")).toMatchObject({ actModeProfileId: "ok" })
        await writeFile(file, "{}")
        state.setTaskSettings("broken", "actModeProfileId", "new")
        await state.clearTaskSettings("broken")
        expect(await readTaskSettingsFromStorage("broken")).toMatchObject({ actModeProfileId: "new", planModeProfileId: "keep" })
    })

    it("persists renamed defaults before return and never substitutes a deleted identity", async () => {
        await writeApiProfilesToFile(catalog, [{ ...profile, name: "Renamed" }])
        await read()
        const disk = JSON.parse(await readFile(storage.settingsFilePath, "utf8"))
        expect(disk.actModeProfile).toBe("Renamed")
        await writeApiProfilesToFile(catalog, [{ ...profile, id: "replacement", name: "Renamed" }])
        expect((await read()).profiles[0].id).toBe("replacement")
        expect(state.getGlobalApiConfiguration().actModeProfileId).toBe(profile.id)
    })
})
