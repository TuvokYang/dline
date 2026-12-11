import { existsSync, rmSync } from "node:fs"
import { mkdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { E2ETestHelper } from "@e2e/utils/helpers"
import { E2E_CODEBASE_ROOT, E2E_OUTPUT_ROOT, E2E_RUN_ID } from "@e2e/utils/run-context"
import {
    assertUserDataSocketBudget,
    createLaunchIsolation,
    createVSCodeExtensionInstallArguments,
    createVSCodeExtensionLaunchArguments,
    E2E_EXTENSIONS_ROOT,
    E2E_LAUNCH_ROOT,
    resolveDlineVsixPath,
    resolveWorkerExtensionsSlot,
    shouldPreinstallDlineVsix,
} from "@e2e/utils/vscode-launch-isolation"
import { prepareWebFetchBrowser, resolveChromiumSeed } from "@e2e/utils/web-fetch-browser-fixture"
import { expect, test } from "@playwright/test"

test("E2E fixture isolates run, worker, task, retry, and artifact directories", () => {
    const workerZero = E2ETestHelper.getWorkerDirectories(0)
    const workerOne = E2ETestHelper.getWorkerDirectories(1)
    const taskA = E2ETestHelper.getTestDirectories(workerZero, "task-a", 0)
    const taskB = E2ETestHelper.getTestDirectories(workerZero, "task-b", 0)
    const taskARetry = E2ETestHelper.getTestDirectories(workerZero, "task-a", 1)

    expect(E2E_OUTPUT_ROOT).toContain(path.join("tmp", "test-result", E2E_RUN_ID))
    expect(E2E_EXTENSIONS_ROOT).toContain(path.join("dline-e2e-extensions", E2E_RUN_ID))
    expect(E2ETestHelper.PUPPETEER_CACHE_DIR).toContain(path.join("tmp", "e2e-puppeteer-cache", E2E_RUN_ID))
    expect(workerZero.dlineDir).not.toBe(workerOne.dlineDir)
    expect(workerZero.dlineDocsDir).not.toBe(workerOne.dlineDocsDir)
    expect(taskA.dlineDir).not.toBe(taskB.dlineDir)
    expect(taskA.dlineDocsDir).not.toBe(taskARetry.dlineDocsDir)
    expect(E2ETestHelper.getResultsDir("same title", "recordings", "task-a-retry-0")).not.toBe(
        E2ETestHelper.getResultsDir("same title", "recordings", "task-b-retry-0"),
    )
})

test("Web Fetch shares one Chromium install across runs but isolates per-test browser files", async ({}, testInfo) => {
    const seed = testInfo.outputPath("seed")
    const firstRun = testInfo.outputPath("first-run")
    const partial = path.join(seed, "partial.zip")
    const binary = "browser-fixture"
    const unexpectedDownload = async () => {
        throw new Error("Unexpected Chromium download")
    }

    await expect(
        resolveChromiumSeed(seed, firstRun, async (dir) => {
            await mkdir(dir, { recursive: true })
            await writeFile(partial, "incomplete")
            throw new Error("Archive download interrupted")
        }),
    ).rejects.toThrow("Archive download interrupted")
    await expect(resolveChromiumSeed(seed, firstRun, unexpectedDownload)).rejects.toThrow(/already attempted in this test run/)

    await expect(
        resolveChromiumSeed(seed, testInfo.outputPath("second-run"), async (dir) => {
            expect(existsSync(partial)).toBe(false)
            await mkdir(dir, { recursive: true })
            await writeFile(path.join(dir, binary), "installed browser")
        }),
    ).resolves.toBe(seed)
    const [firstSeed, otherSeed] = await Promise.all([
        resolveChromiumSeed(seed, firstRun, unexpectedDownload),
        resolveChromiumSeed(seed, testInfo.outputPath("third-run"), unexpectedDownload),
    ])

    const prepare = async (name: string, source: string) => {
        const data = testInfo.outputPath(name, "state")
        const home = testInfo.outputPath(name, "home")
        const settings = path.join(data, "data", "settings")
        await mkdir(settings, { recursive: true })
        await writeFile(path.join(settings, "settings.json"), "{}")
        await prepareWebFetchBrowser(data, home, source)
        return path.join(home, "puppeteer", binary)
    }
    const [firstCopy, otherCopy] = await Promise.all([prepare("test-a", firstSeed), prepare("test-b", otherSeed)])
    await writeFile(firstCopy, "modified by test A")
    await expect(readFile(otherCopy, "utf8")).resolves.toBe("installed browser")
    await expect(readFile(path.join(seed, binary), "utf8")).resolves.toBe("installed browser")
})

test("E2E fixture keeps one launch's user data on a short temp path", () => {
    const isolation = createLaunchIsolation("dline-e2e-user-data-")
    try {
        // The run id is too long to repeat in the temporary root: a digest keeps it unique and short.
        expect(path.basename(E2E_LAUNCH_ROOT)).toMatch(/^r[0-9a-f]{12}$/)
        expect(E2E_LAUNCH_ROOT.startsWith(E2E_CODEBASE_ROOT)).toBe(false)
        expect(path.dirname(isolation.portableRoot)).toBe(E2E_LAUNCH_ROOT)
        expect(existsSync(isolation.userDataDir)).toBe(true)
    } finally {
        rmSync(isolation.portableRoot, { recursive: true, force: true })
    }
})

test("E2E fixture keeps a long launch label inside the UNIX socket budget", () => {
    // Multi-instance suites name each launch after its scenario, so the label length is caller
    // controlled. The launch directory must stay bounded however long that label is.
    const isolation = createLaunchIsolation("dline-e2e-profile-instance-reopened-user-data-")
    try {
        const posixUserDataDir = path.posix.join(
            "/tmp/dline-e2e-launch",
            path.basename(E2E_LAUNCH_ROOT),
            path.basename(isolation.portableRoot),
            "user-data",
        )
        for (const platform of ["linux", "darwin"] as const) {
            expect(() => assertUserDataSocketBudget(posixUserDataDir, platform)).not.toThrow()
        }
    } finally {
        rmSync(isolation.portableRoot, { recursive: true, force: true })
    }
})

test("E2E fixture rejects a user data path that cannot hold the VS Code IPC socket", () => {
    const readonlyRoot = "/home/runner/work/dline/dline/tmp/e2e-user-data/ci-48003701331-2-smoke"
    expect(() => assertUserDataSocketBudget(`${readonlyRoot}/dline-e2e-user-data-x2AryK/user-data`, "linux")).toThrow(
        /UNIX socket path allows 108/,
    )
    expect(() =>
        assertUserDataSocketBudget("/tmp/dline-e2e-launch/run/dline-e2e-user-data-x2AryK/user-data", "linux"),
    ).not.toThrow()
    expect(() => assertUserDataSocketBudget(`/var/folders/zz/abcdefghijklmnopqrstuvwxyz/T/${"a".repeat(60)}`, "darwin")).toThrow(
        /UNIX socket path allows 104/,
    )
    expect(() =>
        assertUserDataSocketBudget("C:\\Users\\runneradmin\\AppData\\Local\\Temp\\dline-e2e-launch", "win32"),
    ).not.toThrow()
})

test("E2E fixture installs the packaged extension before launching VS Code", () => {
    const extensionsDir = path.join("tmp", "extensions", "worker-0")
    const vsixPath = path.join("dist", "e2e.vsix")

    expect(createVSCodeExtensionInstallArguments(extensionsDir, vsixPath)).toEqual([
        `--extensions-dir=${extensionsDir}`,
        `--user-data-dir=${path.join(extensionsDir, ".install-user-data")}`,
        "--force",
        "--install-extension",
        vsixPath,
    ])
})

test("E2E fixture resolves an explicit dev VSIX relative to the checkout", () => {
    const root = path.resolve("checkout")

    expect(resolveDlineVsixPath(root, {})).toBe(path.join(root, "dist", "e2e.vsix"))
    expect(resolveDlineVsixPath(root, { DLINE_E2E_VSIX_PATH: "dline-dev.vsix" })).toBe(path.join(root, "dline-dev.vsix"))
    expect(resolveDlineVsixPath(root, { DLINE_E2E_VSIX_PATH: path.resolve("exact-dev.vsix") })).toBe(
        path.resolve("exact-dev.vsix"),
    )
})

test("E2E fixture launches exactly one extension source", () => {
    const extensionsDir = path.join("tmp", "extensions", "worker-0")
    const developmentPath = path.resolve(".")

    expect(createVSCodeExtensionLaunchArguments(extensionsDir)).toEqual([`--extensions-dir=${extensionsDir}`])
    expect(createVSCodeExtensionLaunchArguments(extensionsDir, developmentPath)).toEqual([
        "--disable-extensions",
        `--extensions-dir=${extensionsDir}`,
        `--extensionDevelopmentPath=${developmentPath}`,
    ])
})

test("E2E fixture preinstalls the packaged extension only for production-style lifecycles", () => {
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e" })).toBe(true)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e:optimal" })).toBe(true)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e:work" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e:functional" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e:pressure" })).toBe(true)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e:build" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "test:e2e:ui" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ DLINE_E2E_INSTALL_VSIX: "1", npm_lifecycle_event: undefined })).toBe(true)
    expect(shouldPreinstallDlineVsix({ DLINE_E2E_INSTALL_VSIX: "0", npm_lifecycle_event: "e2e" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "e2e:smoke" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "e2e:work" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: "e2e" })).toBe(false)
    expect(shouldPreinstallDlineVsix({ npm_lifecycle_event: undefined })).toBe(false)
})

test("E2E fixture reuses a stable extension slot when Playwright replaces a full-run worker", () => {
    const fullRunEnvironment = { npm_lifecycle_event: "test:e2e" }
    const focusedRunEnvironment = { npm_lifecycle_event: "e2e" }

    expect(resolveWorkerExtensionsSlot(1, 1, fullRunEnvironment)).toBe(1)
    expect(resolveWorkerExtensionsSlot(7, 1, fullRunEnvironment)).toBe(1)
    expect(resolveWorkerExtensionsSlot(7, 1, focusedRunEnvironment)).toBe(7)
})
