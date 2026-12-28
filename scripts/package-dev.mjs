#!/usr/bin/env node

/**
 * Dev package script for VS Code extension.
 * On dev, always include the short commit hash, even at an Insiders tag.
 * Restore the original manifest after the build, including on failure.
 */

import { execSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { withSignalSafeCleanup } from "./signal-safe-cleanup.mjs"
import { createGitPort, resolveDevPackage } from "./version-state.mjs"
import { packageVsix } from "./vsix-packager.mjs"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const PROJECT_ROOT = path.join(__dirname, "..")
const PACKAGE_JSON_PATH = path.join(PROJECT_ROOT, "package.json")

const originalContent = fs.readFileSync(PACKAGE_JSON_PATH, "utf-8")
const pkg = JSON.parse(originalContent)
const { version, changelogSection, documentationRef } = resolveDevPackage({
    packageVersion: pkg.version,
    git: createGitPort({ cwd: PROJECT_ROOT }),
})

console.log(`[package-dev] Version: ${version}`)
console.log(`[package-dev] Changelog section: ${changelogSection}`)
console.log(`[package-dev] Documentation ref: ${documentationRef}`)

/**
 * Verify the built bundle is a dev build right before packing.
 *
 * dist/extension.js is shared with other build entry points (e.g. the E2E
 * prepublish writes a production bundle to the same path). If one of those
 * runs between our build step and vsce packing, we would silently ship a
 * production bundle in a dev VSIX. The DLINE_BUILD_TYPE banner written by
 * esbuild.mjs makes the bundle variant verifiable.
 */
function assertDevBundle() {
    const bundlePath = path.join(PROJECT_ROOT, "dist", "extension.js")
    const header = fs.readFileSync(bundlePath, "utf-8").slice(0, 512)
    const marker = header.match(/DLINE_BUILD_TYPE:(\w+)/)
    if (!marker || marker[1] !== "dev") {
        throw new Error(
            `[package-dev] dist/extension.js is not a dev bundle (marker: ${marker ? marker[1] : "missing"}). ` +
                "Another build (e.g. test:e2e prepublish) overwrote it. Re-run vsix:dev without concurrent builds.",
        )
    }
    console.log("[package-dev] Verified dist/extension.js is a dev bundle.")
}

// Generated documents are handed to VSCE by explicit path, so this entry only
// restores its temporary manifest and never swaps the root README.
await withSignalSafeCleanup(async (cleanups) => {
    if (version !== pkg.version) {
        const originalVersion = pkg.version

        // Register restoration before mutating package.json so signals during any
        // subsequent build or pack step restore the temporary manifest.
        cleanups.defer(() => {
            console.log(`[package-dev] Restoring original version: ${originalVersion}`)
            fs.writeFileSync(PACKAGE_JSON_PATH, originalContent)
        })
        fs.writeFileSync(PACKAGE_JSON_PATH, `${JSON.stringify({ ...pkg, version }, null, "\t")}\n`)
    }

    // The Webview build reads this to name the packaged build in What's New.
    process.env.DLINE_PACKAGING_VERSION = version

    // 1. Run the same validation and Webview build as vscode:prepublish,
    // then produce a dev extension bundle with IS_DEV=true and source maps.
    console.log("[package-dev] Building extension in dev mode...")
    for (const command of ["npm run check-types", "npm run build:webview", "npm run lint", "npm run build:dev"]) {
        execSync(command, {
            cwd: PROJECT_ROOT,
            stdio: "inherit",
            shell: true,
        })
    }

    // 2. Pack the already-built files without running vscode:prepublish, which
    // would overwrite dist with a production bundle.
    assertDevBundle()
    const expectedPackagePath = path.join(PROJECT_ROOT, `${pkg.name}-${version}.vsix`)
    console.log("[package-dev] Creating VSIX through the shared VSCE API adapter...")
    const { packagePath } = await packageVsix({
        cwd: PROJECT_ROOT,
        cleanups,
        mode: "pack-only",
        packagePath: expectedPackagePath,
        // The section is the selected content; the adapter displays whatever
        // version this build wrote into package.json.
        changelogSection,
        documentationRef,
    })
    const packageSizeMb = fs.statSync(packagePath).size / 1_000_000
    console.log(`[package-dev] Package completed: ${packagePath} (${packageSizeMb.toFixed(2)} MB)`)
})
