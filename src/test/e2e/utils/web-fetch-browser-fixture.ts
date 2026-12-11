import { access, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { type BrowserSettings, DEFAULT_BROWSER_SETTINGS } from "@shared/BrowserSettings"
// @ts-expect-error puppeteer-chromium-resolver does not publish TypeScript declarations.
import PCR from "puppeteer-chromium-resolver"
import { E2ETestHelper, e2e } from "./helpers"
import { E2E_OUTPUT_ROOT } from "./run-context"

/** Download outside the test budget so mirror latency does not consume its behavior timeout. */
export const CHROMIUM_SEED_TIMEOUT_MS = 600_000
/** A claim older than the fixture timeout is treated as abandoned. */
const STALE_CHROMIUM_CLAIM_MS = CHROMIUM_SEED_TIMEOUT_MS
const CHROMIUM_READY_MARKER = "chromium.ready"
const CHROMIUM_ATTEMPT_MARKER = "chromium-download-attempted"
const CHROMIUM_POLL_INTERVAL_MS = 500
// These E2E browsers only load mock pages on loopback. The pinned binary has no usable sandbox on Ubuntu CI.
const LOOPBACK_CHROMIUM_ARGS = "--no-sandbox"
/**
 * Pinned Chromium revision for the local browser fixtures.
 *
 * Without an explicit revision the resolver follows the newest snapshot, so each run downloaded a
 * different build and no cached copy could ever be reused. Update this together with the expected
 * Chromium version when the fixture deliberately moves to a newer browser.
 */
const CHROMIUM_REVISION = "1763715"
/** Shared across runs so a machine downloads the seed once instead of once per run. */
const CHROMIUM_SEED_ROOT = path.join(E2ETestHelper.PUPPETEER_CACHE_ROOT, "chromium-seed")

async function downloadChromiumSeed(seedDir: string): Promise<void> {
    await mkdir(seedDir, { recursive: true })
    const stats = await PCR({ downloadPath: seedDir, revision: CHROMIUM_REVISION, retry: 0 })
    await access(stats.executablePath)
}

/** Share a successful install across runs. Keep failed attempts scoped to the run, not the worker. */
export async function resolveChromiumSeed(seedDir: string, runDir: string, download = downloadChromiumSeed): Promise<string> {
    const readyMarker = path.join(seedDir, CHROMIUM_READY_MARKER)
    const attemptMarker = path.join(runDir, CHROMIUM_ATTEMPT_MARKER)
    const claimDir = `${seedDir}.claim`
    const deadline = Date.now() + CHROMIUM_SEED_TIMEOUT_MS
    const isReady = async () => {
        const revision = await readFile(readyMarker, "utf8").catch((error: NodeJS.ErrnoException) => {
            if (error.code === "ENOENT") return ""
            throw error
        })
        return revision.trim() === CHROMIUM_REVISION
    }

    await mkdir(path.dirname(seedDir), { recursive: true })
    while (Date.now() < deadline) {
        if (await isReady()) return seedDir

        try {
            await mkdir(claimDir)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
            const claim = await stat(claimDir).catch((error: NodeJS.ErrnoException) => {
                if (error.code === "ENOENT") return undefined
                throw error
            })
            if (!claim) continue
            if (Date.now() - claim.mtimeMs > STALE_CHROMIUM_CLAIM_MS) {
                await rm(claimDir, { recursive: true, force: true })
                continue
            }
            await new Promise((resolve) => setTimeout(resolve, CHROMIUM_POLL_INTERVAL_MS))
            continue
        }

        try {
            if (await isReady()) return seedDir
            await mkdir(runDir, { recursive: true })
            try {
                // Record the attempt before downloading so a replacement worker cannot retry it.
                await writeFile(attemptMarker, `${CHROMIUM_REVISION}\n`, { flag: "wx" })
            } catch (error) {
                if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
                throw new Error(
                    `Chromium ${CHROMIUM_REVISION} setup already attempted in this test run; see the first setup error.`,
                )
            }
            await rm(seedDir, { recursive: true, force: true })
            await download(seedDir)
            await writeFile(readyMarker, `${CHROMIUM_REVISION}\n`)
            return seedDir
        } finally {
            await rm(claimDir, { recursive: true, force: true })
        }
    }

    throw new Error(`Timed out waiting for the shared Chromium seed at ${seedDir}`)
}

export function resolveRunChromiumSeed(): Promise<string> {
    return resolveChromiumSeed(CHROMIUM_SEED_ROOT, E2E_OUTPUT_ROOT)
}

export const webFetchE2e = e2e.extend<Record<never, never>, { webFetchChromiumSeed: string }>({
    webFetchChromiumSeed: [
        async ({}, use) => {
            await use(await resolveRunChromiumSeed())
        },
        { scope: "worker", timeout: CHROMIUM_SEED_TIMEOUT_MS },
    ],
})

async function prepareBrowserCache(dlineHomeDir: string, seedDir: string): Promise<string> {
    const testPuppeteerDir = path.join(dlineHomeDir, "puppeteer")
    await rm(testPuppeteerDir, { recursive: true, force: true })
    await cp(seedDir, testPuppeteerDir, { recursive: true })
    return testPuppeteerDir
}

/** Resolve the private copy explicitly so the host cannot choose a machine-installed Chrome instead. */
async function prepareBrowserExecutable(dlineHomeDir: string, seedDir: string): Promise<string> {
    const { executablePath } = await PCR({ cacheDir: seedDir, downloadPath: seedDir, revision: CHROMIUM_REVISION, retry: 0 })
    const relative = path.relative(seedDir, executablePath)
    if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
        throw new Error("The pinned Chromium executable is outside the shared seed")
    }
    const dir = await prepareBrowserCache(dlineHomeDir, seedDir)
    const isolated = path.join(dir, relative)
    await access(isolated)
    return isolated
}

/** Seed the isolated host before launch; no live Settings mutation is needed by the rendering journey. */
export async function prepareBrowserSession(dlineDir: string, dlineHomeDir: string, seedDir: string): Promise<void> {
    const chromeExecutablePath = await prepareBrowserExecutable(dlineHomeDir, seedDir)
    await writeBrowserSettings(dlineDir, {
        chromeExecutablePath,
        customArgs: LOOPBACK_CHROMIUM_ARGS,
        disableToolUse: false,
        remoteBrowserEnabled: false,
    })
}

export async function prepareWebFetchBrowser(dlineDir: string, dlineHomeDir: string, seedDir: string): Promise<void> {
    await prepareBrowserCache(dlineHomeDir, seedDir)
    await writeBrowserSettings(dlineDir, { customArgs: LOOPBACK_CHROMIUM_ARGS })
}

async function writeBrowserSettings(dlineDir: string, patch: Partial<Omit<BrowserSettings, "viewport">>): Promise<void> {
    const file = path.join(dlineDir, "data", "settings", "settings.json")
    const settings = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>
    const browserSettings = (settings.browserSettings ?? {}) as Partial<BrowserSettings>
    settings.browserSettings = {
        ...DEFAULT_BROWSER_SETTINGS,
        ...browserSettings,
        viewport: {
            ...DEFAULT_BROWSER_SETTINGS.viewport,
            ...browserSettings.viewport,
        },
        ...patch,
    } satisfies BrowserSettings
    await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}
