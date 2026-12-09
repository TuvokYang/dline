import { rmdir } from "node:fs/promises"
import * as path from "node:path"
import { test as teardown } from "@playwright/test"
import { E2ETestHelper } from "./helpers"
import { E2E_EXTENSIONS_ROOT, E2E_LAUNCH_ROOT } from "./vscode-launch-isolation"

async function removeEmptyDirectory(directory: string): Promise<void> {
    try {
        await rmdir(directory)
    } catch (error) {
        const code = error instanceof Error && "code" in error ? String(error.code) : undefined
        if (!code || !["ENOENT", "ENOTEMPTY", "EEXIST", "EPERM"].includes(code)) throw error
    }
}

teardown("teardown test environment", async ({}, testInfo) => {
    testInfo.setTimeout(5 * 60_000)
    // These are disposable caches the next run recreates, so a directory still held open by a
    // shutting-down process must not turn passing tests into a failed run.
    const disposableRoots = [
        E2ETestHelper.PUPPETEER_CACHE_DIR,
        E2E_EXTENSIONS_ROOT,
        // A worker killed mid-test leaves its portable root behind; the run owns the whole directory.
        E2E_LAUNCH_ROOT,
    ]
    for (const directory of disposableRoots) {
        try {
            await E2ETestHelper.rmForRetries(directory, { recursive: true, force: true })
        } catch (error) {
            console.warn(`[E2E] cleanup skipped ${directory}: ${String(error)}`)
        }
    }
    await removeEmptyDirectory(E2ETestHelper.PUPPETEER_CACHE_ROOT)
    await removeEmptyDirectory(path.dirname(E2E_LAUNCH_ROOT))
})
