#!/usr/bin/env node

/**
 * Channel-aware VSIX packaging script.
 *
 * Local invocations derive the channel from the branch and exact tag at HEAD.
 * CI can pass `--channel` explicitly so pull-request packages remain neutral
 * while dev, pre-release, and production runs receive their public identities:
 *
 * | Channel      | name             | version                                 | Marketplace track |
 * | ------------ | ---------------- | --------------------------------------- | ----------------- |
 * | ci           | dline            | package.json version                    | -                 |
 * | production   | dline            | X.EVEN.Z (from `vX.Y.Z`)                | release           |
 * | pre-release  | dline            | X.ODD.Z (from `dev-vX.Y.Z`)             | pre-release       |
 * | insiders     | dline-insiders   | major.<odd minor>.<commit count>         | release           |
 *
 * Pre-release and production share the `tuvokyang.dline` extension; only the
 * VSIX pre-release marker (vsce `preRelease`) puts a build on the pre-release
 * track. Registries key a version only by its number, so the two channels split
 * the version space by minor parity (see release-version-policy.mjs).
 *
 * GitHub distribution follows the same channel contract:
 * - untagged main runs CI only and is rejected by automatic release packaging;
 * - vX.Y.Z publishes stable assets after full validation or a manager override;
 * - dev-vX.Y.Z publishes a public GitHub pre-release and the Marketplace pre-release track;
 * - only an `insiders-v<version>` tag at the dev head publishes an Insiders draft
 *   and registries; ordinary dev pushes do not publish Insiders.
 *
 * Tagged channels require the tag and package.json to agree. Production selects
 * the exact tag version; pre-release, CI and Insiders read the sole current
 * section while displaying the tag, manifest or computed version.
 * package.json is restored even when packaging aborts; the README is no longer
 * swapped, because generated documents are handed to VSCE by explicit path.
 *
 * @typedef {{
 *   channel: "ci"|"production"|"pre-release"|"insiders",
 *   version: string,
 *   tag: string|null,
 *   changelogSection: string,
 * }} ResolvedChannel `version` is the packaged display version; `changelogSection`
 *   is the content section this entry selects, which is separate from it.
 */

import { execSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { createDistributionManifest, resolveTargetIdentity } from "./extension-manifest-identity.mjs"
import { withSignalSafeCleanup } from "./signal-safe-cleanup.mjs"
import { createGitPort, resolvePackagingChannel } from "./version-state.mjs"
import { packageVsix } from "./vsix-packager.mjs"

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)

const PROJECT_ROOT = path.join(__dirname, "..")
const PACKAGE_JSON_PATH = path.join(PROJECT_ROOT, "package.json")
const DIST_DIR = path.join(PROJECT_ROOT, "dist")

const PRE_RELEASE_CHANNEL = "pre-release"
const SUPPORTED_CHANNELS = new Set(["auto", "ci", "production", PRE_RELEASE_CHANNEL, "insiders"])

const VSCODE_MARKETPLACE_REGISTRY = "vscode-marketplace"
const SUPPORTED_REGISTRIES = new Set(["open-vsx", VSCODE_MARKETPLACE_REGISTRY])

/**
 * Run a git command and return its trimmed output.
 *
 * @param {string} command Git command to execute.
 * @returns {string|null} Trimmed stdout, or null when the command fails.
 */
function tryGit(command) {
    try {
        return execSync(command, { cwd: PROJECT_ROOT, encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim()
    } catch {
        return null
    }
}

/**
 * Get short git hash of current HEAD.
 * @returns {string} 7-character git hash
 */
function getGitHash() {
    return tryGit("git rev-parse --short HEAD") ?? "unknown"
}

/**
 * Git ref the packaged README links and images are pinned to.
 *
 * The marketplace README links to repository files with relative paths, and
 * every one of them must resolve to the revision this VSIX ships: a Preview or
 * Insiders build comes from `dev`, whose changelog and demos differ from the
 * default branch.
 *
 * A release tag is preferred because it is immutable and readable. An
 * untagged build (Insiders, CI) is pinned to the exact commit rather than the
 * moving branch.
 *
 * @param {string|null} tag Release tag at HEAD, when present.
 * @returns {string} Tag or commit SHA to link against.
 */
function resolveDocumentationRef(tag) {
    if (tag) return tag
    const commit = tryGit("git rev-parse HEAD")
    if (!commit) fail("Cannot resolve HEAD; the packaged README links need an exact commit.")
    return commit
}

/**
 * Read and parse package.json.
 * @returns {object}
 */
function readPackageJson() {
    return JSON.parse(fs.readFileSync(PACKAGE_JSON_PATH, "utf-8"))
}

/**
 * Write package.json back to disk.
 * @param {object} pkg
 */
function writePackageJson(pkg) {
    fs.writeFileSync(PACKAGE_JSON_PATH, `${JSON.stringify(pkg, null, "\t")}\n`)
}

/**
 * Fail the run with a single-line reason.
 * @param {string} reason
 * @returns {never}
 */
function fail(reason) {
    console.error(`[package-vsix] ${reason}`)
    process.exit(1)
}

/**
 * Resolve the packaging channel from repository git state and tags.
 *
 * @param {string} requestedChannel Requested channel.
 * @param {string} packageVersion Version currently in package.json.
 * @returns {ResolvedChannel}
 */
function resolveRequestedChannel(requestedChannel, packageVersion) {
    try {
        return resolvePackagingChannel({
            requestedChannel,
            packageVersion,
            commit: "HEAD",
            git: createGitPort({ cwd: PROJECT_ROOT }),
        })
    } catch (error) {
        fail(error instanceof Error ? error.message : String(error))
    }
}

/**
 * Parse CLI options used by CI and local packaging.
 *
 * @param {string[]} argv Command-line arguments.
 * @returns {{requestedChannel: string, outputPath: string|null, publisherOverride: string|null}}
 */
function parseArguments(argv) {
    let requestedChannel = "auto"
    let outputPath = null
    let publisherOverride = null
    let registry = null

    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index]
        if (argument === "--channel") {
            requestedChannel = argv[index + 1]
            index += 1
        } else if (argument === "--out") {
            outputPath = argv[index + 1]
            index += 1
        } else if (argument === "--publisher") {
            publisherOverride = argv[index + 1]
            index += 1
        } else if (argument === "--registry") {
            registry = argv[index + 1]
            index += 1
        } else if (argument === "--help" || argument === "-h") {
            console.log(
                "Usage: npm run vsix -- [--channel auto|ci|insiders|pre-release|production] [--out <path>] [--publisher <id>] [--registry open-vsx|vscode-marketplace]",
            )
            process.exit(0)
        } else {
            fail(`Unknown argument '${argument}'.`)
        }
    }

    if (!requestedChannel || !SUPPORTED_CHANNELS.has(requestedChannel)) {
        fail(`Unsupported channel '${requestedChannel ?? ""}'.`)
    }
    if (argv.includes("--out") && !outputPath) {
        fail("--out requires a path.")
    }

    if (argv.includes("--publisher") && !publisherOverride) {
        fail("--publisher requires an ID.")
    }
    if (registry !== null && !SUPPORTED_REGISTRIES.has(registry)) {
        fail(`Unsupported registry '${registry}'.`)
    }
    return { requestedChannel, outputPath, publisherOverride, registry }
}

/**
 * Apply a channel identity to a package manifest in place.
 *
 * Only Insiders and the VS Code Marketplace build are separate extensions. A
 * pre-release keeps the production package name: it is the same extension on
 * the Marketplace pre-release track, so its manifest must not diverge from the
 * release it precedes.
 *
 * @param {object} pkg Parsed package.json.
 * @param {"ci"|"production"|"pre-release"|"insiders"} channel Target channel.
 * @param {string} version Version to publish.
 * @param {string|null} publisherOverride Publisher for this package only.
 * @param {string|null} registry Target registry.
 * @returns {boolean} True when the manifest was modified.
 */
function applyChannelIdentity(pkg, channel, version, publisherOverride, registry) {
    const { packageName, publisher } = resolveTargetIdentity(channel, registry, pkg.name, pkg.publisher, publisherOverride)
    const changed = packageName !== pkg.name || publisher !== pkg.publisher
    if (!changed) return false

    const transformed = createDistributionManifest(pkg, packageName, version, publisher)
    for (const key of Object.keys(pkg)) delete pkg[key]
    Object.assign(pkg, transformed)
    return true
}

// --- Main ---

const { requestedChannel, outputPath, publisherOverride, registry } = parseArguments(process.argv.slice(2))
const packageVersion = readPackageJson().version
const { channel, version, tag, changelogSection } = resolveRequestedChannel(requestedChannel, packageVersion)
const resolvedOutputPath = outputPath ? (path.isAbsolute(outputPath) ? outputPath : path.join(PROJECT_ROOT, outputPath)) : null

const documentationRef = resolveDocumentationRef(tag)

console.log(`[package-vsix] Git hash: ${getGitHash()}`)
console.log(`[package-vsix] Tag: ${tag ?? "(none)"}`)
console.log(`[package-vsix] Channel: ${channel}`)
console.log(`[package-vsix] Version: ${version}`)
console.log(`[package-vsix] Changelog section: ${changelogSection}`)
console.log(`[package-vsix] Documentation ref: ${documentationRef}`)

// The root README is never swapped here: generated documents are handed to VSCE
// by explicit path, so only this entry's temporary manifest needs restoring.
await withSignalSafeCleanup(async (cleanups) => {
    const originalContent = fs.readFileSync(PACKAGE_JSON_PATH, "utf-8")
    const pkg = JSON.parse(originalContent)

    // Register restoration before mutating package.json so signals during
    // vscode:prepublish or vsce packaging restore the temporary manifest.
    cleanups.defer(() => {
        console.log("[package-vsix] Restoring original package.json")
        fs.writeFileSync(PACKAGE_JSON_PATH, originalContent)
    })

    if (applyChannelIdentity(pkg, channel, version, publisherOverride, registry)) {
        writePackageJson(pkg)
        console.log(
            `[package-vsix] Applied ${channel} identity: publisher=${pkg.publisher}, name=${pkg.name}, version=${pkg.version}`,
        )
    } else {
        console.log(`[package-vsix] Packaging ${channel} identity: name=${pkg.name}, version=${pkg.version}`)
    }

    const destinationDirectory = resolvedOutputPath ? path.dirname(resolvedOutputPath) : DIST_DIR
    if (!fs.existsSync(destinationDirectory)) {
        fs.mkdirSync(destinationDirectory, { recursive: true })
    }

    // The Webview build reads this to name the packaged build in What's New.
    process.env.DLINE_PACKAGING_VERSION = pkg.version

    const preRelease = channel === PRE_RELEASE_CHANNEL
    console.log(
        `[package-vsix] Packaging through the VSCE API${preRelease ? " as a pre-release" : ""}${resolvedOutputPath ? `: ${resolvedOutputPath}` : ""}`,
    )
    await packageVsix({
        cwd: PROJECT_ROOT,
        cleanups,
        mode: "build-and-pack",
        packagePath: resolvedOutputPath,
        preRelease,
        // The channel selects the content section; the adapter displays the
        // version this package actually declares.
        changelogSection,
        documentationRef,
    })
    console.log("[package-vsix] Package completed successfully!")
})
