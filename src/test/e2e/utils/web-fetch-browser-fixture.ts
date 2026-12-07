import { access, cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { type BrowserSettings, DEFAULT_BROWSER_SETTINGS } from "@shared/BrowserSettings"
// @ts-expect-error puppeteer-chromium-resolver does not publish TypeScript declarations.
import PCR from "puppeteer-chromium-resolver"
import { E2ETestHelper, e2e } from "./helpers"

/** Download outside the test budget so mirror latency does not consume its behavior timeout. */
const WEB_FETCH_CHROMIUM_SEED_TIMEOUT_MS = 600_000
/** One download serves every worker in the run; a claim older than this is treated as abandoned. */
const STALE_CHROMIUM_CLAIM_MS = WEB_FETCH_CHROMIUM_SEED_TIMEOUT_MS
const CHROMIUM_READY_MARKER = "chromium.ready"
const CHROMIUM_POLL_INTERVAL_MS = 500
/**
 * Pinned Chromium revision for the Web Fetch fixture.
 *
 * Without an explicit revision the resolver follows the newest snapshot, so each run downloaded a
 * different build and no cached copy could ever be reused. Update this together with the expected
 * Chromium version when the fixture deliberately moves to a newer browser.
 */
const CHROMIUM_REVISION = "1763715"
/** Shared across runs so a machine downloads the seed once instead of once per run. */
const CHROMIUM_SEED_ROOT = path.join(E2ETestHelper.PUPPETEER_CACHE_ROOT, "chromium-seed")

async function pathExists(target: string): Promise<boolean> {
    try {
        await access(target)
        return true
    } catch {
        return false
    }
}

async function downloadChromiumSeed(seedDir: string): Promise<string> {
    const download = async (): Promise<void> => {
        await mkdir(seedDir, { recursive: true })
        const stats = await PCR({ downloadPath: seedDir, revision: CHROMIUM_REVISION })
        await access(stats.executablePath)
    }
    try {
        await download()
    } catch {
        await rm(seedDir, { recursive: true, force: true })
        await download()
    }
    return seedDir
}

/**
 * Resolve the run's single Chromium seed.
 *
 * `puppeteer-chromium-resolver` downloads on every call, so a worker-scoped fixture used to repeat
 * one remote HEAD request plus a ~170 MB download per worker, and again after a worker replacement.
 * The first worker to create the claim directory downloads; the others wait for the ready marker
 * and share that copy. An abandoned claim (a worker that died mid-download) is taken over instead
 * of blocking the rest of the run.
 */
async function resolveRunChromiumSeed(): Promise<string> {
    const seedDir = CHROMIUM_SEED_ROOT
    const readyMarker = path.join(seedDir, CHROMIUM_READY_MARKER)
    const claimDir = `${seedDir}.claim`
    const deadline = Date.now() + WEB_FETCH_CHROMIUM_SEED_TIMEOUT_MS

    // The claim must stay a non-recursive mkdir so EEXIST identifies the single owner, which means
    // The claim's parent has to exist before the first worker reaches the loop.
    await mkdir(path.dirname(CHROMIUM_SEED_ROOT), { recursive: true })

    while (Date.now() < deadline) {
        if (await pathExists(readyMarker)) {
            const recorded = await readFile(readyMarker, "utf8").catch(() => "")
            if (recorded.trim() === CHROMIUM_REVISION) return seedDir
            // A different pinned build invalidates the shared copy.
            await rm(seedDir, { recursive: true, force: true })
        }

        try {
            await mkdir(claimDir)
            try {
                await downloadChromiumSeed(seedDir)
                await writeFile(readyMarker, `${CHROMIUM_REVISION}\n`, "utf8")
            } finally {
                await rm(claimDir, { recursive: true, force: true })
            }
            return seedDir
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        }

        if (!(await pathExists(claimDir))) continue
        const claimAge = Date.now() - (await stat(claimDir)).mtimeMs
        if (claimAge > STALE_CHROMIUM_CLAIM_MS) {
            await rm(claimDir, { recursive: true, force: true })
            continue
        }
        await new Promise((resolve) => setTimeout(resolve, CHROMIUM_POLL_INTERVAL_MS))
    }

    throw new Error(`Timed out waiting for the shared Chromium seed at ${seedDir}`)
}

export const webFetchE2e = e2e.extend<Record<never, never>, { webFetchChromiumSeed: string }>({
    webFetchChromiumSeed: [
        async ({}, use) => {
            await use(await resolveRunChromiumSeed())
        },
        { scope: "worker", timeout: WEB_FETCH_CHROMIUM_SEED_TIMEOUT_MS },
    ],
})

export async function prepareWebFetchBrowser(dlineDir: string, dlineHomeDir: string, seedDir: string): Promise<void> {
    const testPuppeteerDir = path.join(dlineHomeDir, "puppeteer")
    await rm(testPuppeteerDir, { recursive: true, force: true })
    await cp(seedDir, testPuppeteerDir, { recursive: true })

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
        customArgs: "--no-sandbox",
    } satisfies BrowserSettings
    await writeFile(file, `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}
