import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

/**
 * The three Dline storage roots are separate override contracts. Startup wiring
 * reads them synchronously through `createStorageContext`, so a regression here
 * silently relocates secrets, provider metadata, and task history.
 *
 * The expected paths stay deterministic by resolving the home directory through
 * the same default import shape the implementation uses.
 */

const { homeDir, homeDirMock } = vi.hoisted(() => ({
    homeDir: "/home/smoke",
    homeDirMock: vi.fn(() => "/home/smoke"),
}))

vi.mock("os", async () => {
    const actual = await vi.importActual<typeof import("os")>("os")
    return {
        ...actual,
        homedir: homeDirMock,
        // The storage module uses a default import, which reads this export.
        default: { ...actual, homedir: homeDirMock },
    }
})

// The platform Documents lookup cannot run in the smoke environment. Throwing
// exercises the same branch a failed `powershell`/`xdg-user-dir` run takes.
vi.mock("@packages/execa", () => ({
    execa: vi.fn(async () => {
        throw new Error("platform Documents lookup is unavailable in tests")
    }),
}))

const defaultDocumentsPath = path.join(homeDir, "Documents")

/** Load a fresh module instance so the module-level path caches start empty. */
async function loadStorageRoots() {
    vi.resetModules()
    return import("@/core/storage/documents-path")
}

beforeEach(() => {
    vi.stubEnv("DLINE_DIR", "")
    vi.stubEnv("DLINE_HOME_DIR", "")
    vi.stubEnv("DLINE_DOCS_DIR", "")
})

afterEach(() => {
    vi.unstubAllEnvs()
})

describe("Dline storage roots", () => {
    it("resolves the data root under DLINE_DIR without touching the resource home", async () => {
        vi.stubEnv("DLINE_DIR", path.join(path.sep, "var", "smoke-data"))
        vi.stubEnv("DLINE_HOME_DIR", path.join(path.sep, "var", "smoke-home"))
        const roots = await loadStorageRoots()

        expect(roots.getDlineDataDir()).toBe(path.join(path.sep, "var", "smoke-data", "data"))
        expect(roots.getDlineHomePath()).toBe(path.join(path.sep, "var", "smoke-home"))
        expect(roots.getDlineDataDir()).not.toContain(path.join(path.sep, "var", "smoke-home"))
    })

    it("defaults the data root to the .dline data directory under home", async () => {
        const roots = await loadStorageRoots()

        expect(roots.getDlineDataDir()).toBe(path.join(homeDir, ".dline", "data"))
    })

    it("defaults the resource home to .dline under home", async () => {
        const roots = await loadStorageRoots()

        expect(roots.getDlineHomePath()).toBe(path.join(homeDir, ".dline"))
    })

    it("treats DLINE_DOCS_DIR as the final documents root", async () => {
        const documentsOverride = path.join(path.sep, "var", "smoke-docs")
        vi.stubEnv("DLINE_DOCS_DIR", documentsOverride)
        const roots = await loadStorageRoots()

        expect(roots.getDlineDocumentsPathSync()).toBe(documentsOverride)
        expect(await roots.getDlineDocumentsPath()).toBe(documentsOverride)
    })

    it("resolves both documents readers to the same root once startup warms the cache", async () => {
        const roots = await loadStorageRoots()

        await roots.warmupDocumentsPathCache()

        expect(roots.getDlineDocumentsPathSync()).toBe(path.join(defaultDocumentsPath, "dline"))
        expect(await roots.getDlineDocumentsPath()).toBe(roots.getDlineDocumentsPathSync())
    })
})
