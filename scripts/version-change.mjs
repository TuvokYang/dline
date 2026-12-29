#!/usr/bin/env node
/**
 * Single maintenance CLI for the eight release metadata files.
 *
 * Usage:
 *   node scripts/version-change.mjs check [--root <dir>] [--json]
 *   node scripts/version-change.mjs status [--root <dir>] [--commit <ref>] [--json]
 *   node scripts/version-change.mjs dev-next --version <X.Y.Z> [--root <dir>] [--dry-run] [--json]
 *   node scripts/version-change.mjs release --version <X.Y.Z> [--root <dir>] [--dry-run] [--json]
 *   node scripts/version-change.mjs patch --version <X.Y.(Z+1)> [--root <dir>] [--dry-run] [--json]
 *   node scripts/version-change.mjs dev-baseline [--root <dir>] [--commit <ref>] [--json]
 *   node scripts/version-change.mjs archive --version <X.Y.Z> [--root <dir>] [--dry-run]
 *
 * Write commands share one exclusive lock and stage every replacement before
 * publishing it. `Unreleased` is never archived or assigned a version except by
 * `release` and `patch` on main, which freeze both current changelogs and What's New.
 * `dev-next` is an explicit manual dev version bump; syncing main into dev never changes it.
 */

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { appendHistory } from "./append-history.mjs"
import { assertReleaseVersion, CURRENT_SOURCES, checkChangelogSet, listHistoryVersions, readCurrent } from "./changelog.mjs"
import { normalizeChangelogText, parseChangelog, UNRELEASED_SECTION } from "./changelog-parser.mjs"
import { assertChannelVersion, isPreReleaseMinor, parseReleaseVersion } from "./release-version-policy.mjs"
import { computeInsidersState, createGitPort, inspectVersionState } from "./version-state.mjs"

const LOCK_PATH = "docs/changelog/.version-change-lock"
const TEMP_SUFFIX = ".version-change.tmp"
const RELEASE_METADATA_FILES = [
    "package.json",
    "package-lock.json",
    "CHANGELOG.md",
    "docs/changelog/CHANGELOG_en.md",
    "docs/changelog/history.zh-CN.md",
    "docs/changelog/history.en.md",
    "docs/whats-new/WHATS_NEW.md",
    "docs/whats-new/WHATS_NEW_en.md",
]
const WHATS_NEW_SOURCES = {
    english: "docs/whats-new/WHATS_NEW_en.md",
    chinese: "docs/whats-new/WHATS_NEW.md",
}
const LANGUAGE_NAMES = { english: "English", chinese: "Chinese" }

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error)
}

function readText(root, relativePath, fileSystem = fs) {
    try {
        return fileSystem.readFileSync(path.join(root, relativePath), "utf8")
    } catch (error) {
        throw new Error(`Cannot read '${relativePath}': ${errorMessage(error)}`)
    }
}

function pathExists(absolute, fileSystem = fs) {
    try {
        fileSystem.lstatSync(absolute)
        return true
    } catch (error) {
        if (error?.code === "ENOENT") return false
        throw error
    }
}

function compareReleaseVersions(left, right) {
    const a = left.split(".").map(Number)
    const b = right.split(".").map(Number)
    for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return a[index] - b[index]
    return 0
}

function detectIndent(text) {
    const match = /\n([ \t]+)"/.exec(text)
    return match ? match[1] : "    "
}

function serializeJsonLike(original, value) {
    const indent = detectIndent(original)
    const newline = original.includes("\r\n") ? "\r\n" : "\n"
    const trailing = original.endsWith("\n") ? newline : ""
    return `${JSON.stringify(value, null, indent).replace(/\n/g, newline)}${trailing}`
}

function readPackageFiles(root, fileSystem = fs) {
    const packageText = readText(root, "package.json", fileSystem)
    const lockText = readText(root, "package-lock.json", fileSystem)
    let pkg
    let lock
    try {
        pkg = JSON.parse(packageText)
    } catch (error) {
        throw new Error(`package.json is not valid JSON: ${errorMessage(error)}`)
    }
    try {
        lock = JSON.parse(lockText)
    } catch (error) {
        throw new Error(`package-lock.json is not valid JSON: ${errorMessage(error)}`)
    }
    return { packageText, lockText, pkg, lock }
}

function assertPackageFilesAgree(pkg, lock) {
    if (typeof pkg.version !== "string" || !pkg.version) throw new Error("package.json has no version.")
    if (lock.version !== pkg.version) {
        throw new Error(`package.json is ${pkg.version} but package-lock.json is ${lock.version}; align them first.`)
    }
    const rootPackage = lock.packages?.[""]
    if (!rootPackage || rootPackage.version !== pkg.version) {
        throw new Error(
            `package-lock.json packages[""].version is '${rootPackage?.version ?? "missing"}', not package.json ${pkg.version}.`,
        )
    }
}

function withVersionFiles(packageText, lockText, version) {
    const pkg = JSON.parse(packageText)
    const lock = JSON.parse(lockText)
    pkg.version = version
    lock.version = version
    lock.packages[""].version = version
    return {
        packageText: serializeJsonLike(packageText, pkg),
        lockText: serializeJsonLike(lockText, lock),
    }
}

/**
 * Parse the first What's New section and enforce its item budget.
 *
 * @param {string} source File text.
 * @param {string} label Source path used in errors.
 */
function parseWhatsNewSection(source, label) {
    const lines = normalizeChangelogText(source).split("\n")
    let headingIndex = -1
    for (let index = 0; index < lines.length; index += 1) {
        if (/^##\s+/.test(lines[index])) {
            headingIndex = index
            break
        }
    }
    if (headingIndex === -1) throw new Error(`${label}: no "##" section heading was found.`)
    const match = /^##\s+(.+?)\s*$/.exec(lines[headingIndex])
    const version = match ? match[1] : ""
    if (version !== UNRELEASED_SECTION && !/^\d+\.\d+\.\d+$/.test(version)) {
        throw new Error(`${label}:${headingIndex + 1}: the first "##" heading must be a version or Unreleased, got "${version}".`)
    }

    /** @type {string[]} */
    const items = []
    let current = null
    for (let index = headingIndex + 1; index < lines.length; index += 1) {
        const line = lines[index]
        if (/^##\s+/.test(line)) break
        const item = /^- (.*)$/.exec(line)
        if (item) {
            if (current !== null) items.push(current)
            current = item[1].trim()
            continue
        }
        if (/^ {2,}\S/.test(line) && current !== null) {
            current = `${current} ${line.trim()}`
            continue
        }
        if (line.trim() === "") continue
        throw new Error(
            `${label}:${index + 1}: expected a "- " list item or an indented continuation line, got "${line.trim()}".`,
        )
    }
    if (current !== null) items.push(current)
    if (items.length === 0) throw new Error(`${label}: section '${version}' has no "- " list items.`)
    if (items.length > 5) throw new Error(`${label}: section '${version}' has ${items.length} items; at most five are allowed.`)
    for (const [index, text] of items.entries()) {
        if ([...text].length > 128) {
            throw new Error(`${label}: section '${version}' item ${index + 1} exceeds 128 characters including its bold lead-in.`)
        }
    }
    return { version, items }
}

function validateWhatsNewTexts(englishText, chineseText, expectedVersion) {
    const english = parseWhatsNewSection(englishText, WHATS_NEW_SOURCES.english)
    const chinese = parseWhatsNewSection(chineseText, WHATS_NEW_SOURCES.chinese)
    for (const [language, parsed] of [
        ["English", english],
        ["Chinese", chinese],
    ]) {
        if (parsed.version !== expectedVersion) {
            throw new Error(
                `${language} What's New top section is '${parsed.version}' but the current changelog is '${expectedVersion}'.`,
            )
        }
    }
    if (english.items.length !== chinese.items.length) {
        throw new Error(`What's New item counts differ: English ${english.items.length}, Chinese ${chinese.items.length}.`)
    }
    return { version: expectedVersion, itemCount: english.items.length }
}

function validateWhatsNewPair(root, expectedVersion, fileSystem = fs) {
    return validateWhatsNewTexts(
        readText(root, WHATS_NEW_SOURCES.english, fileSystem),
        readText(root, WHATS_NEW_SOURCES.chinese, fileSystem),
        expectedVersion,
    )
}

/**
 * Validate package/lock, current and historical changelogs, and What's New.
 *
 * @param {{ root: string, fileSystem?: typeof fs }} request
 */
export function checkMetadata({ root, fileSystem = fs }) {
    const { pkg, lock } = readPackageFiles(root, fileSystem)
    assertPackageFilesAgree(pkg, lock)
    assertReleaseVersion(pkg.version)
    const changelog = checkChangelogSet({ root, fileSystem, manifestVersion: pkg.version })
    if (changelog.version === UNRELEASED_SECTION) {
        assertChannelVersion("pre-release", pkg.version)
    } else {
        assertChannelVersion("production", changelog.version)
    }
    const whatsNew = validateWhatsNewPair(root, changelog.version, fileSystem)
    return {
        packageVersion: pkg.version,
        currentVersion: changelog.version,
        historyVersions: changelog.historyVersions,
        whatsNew,
    }
}

function assertNoWriteState(root, fileSystem = fs) {
    if (pathExists(path.join(root, LOCK_PATH), fileSystem)) {
        throw new Error(
            `Another version writer holds '${LOCK_PATH}'. Wait for it to finish, or inspect and remove a killed run's lock manually.`,
        )
    }
    for (const relativePath of RELEASE_METADATA_FILES) {
        const temporary = `${relativePath}${TEMP_SUFFIX}`
        if (pathExists(path.join(root, temporary), fileSystem)) {
            throw new Error(
                `Unknown temp '${temporary}' remains from an interrupted run. Inspect it before removing it; this command refuses unknown state.`,
            )
        }
    }
}

function claimLock(root, fileSystem = fs) {
    const lock = path.join(root, LOCK_PATH)
    fileSystem.mkdirSync(path.dirname(lock), { recursive: true })
    try {
        fileSystem.mkdirSync(lock)
    } catch (error) {
        if (error?.code === "EEXIST") {
            throw new Error(
                `Another version writer holds '${LOCK_PATH}'. Wait for it to finish or inspect the killed run's lock manually.`,
            )
        }
        throw error
    }
    return lock
}

function runWriteTransaction({ root, action, buildPlan, dryRun = false, fileSystem = fs }) {
    assertNoWriteState(root, fileSystem)
    const preview = buildPlan()
    if (dryRun) {
        return {
            action: "dry-run",
            ...preview.summary,
            planned: preview.writes.map((write) => write.path),
            written: [],
        }
    }
    const lock = claimLock(root, fileSystem)
    const ownedTemps = new Set()
    const written = []
    const cleanupErrors = []
    let failure
    let result
    try {
        const plan = buildPlan()
        for (const write of plan.writes) {
            const absolute = path.join(root, write.path)
            const temporary = `${absolute}${TEMP_SUFFIX}`
            const descriptor = fileSystem.openSync(temporary, "wx")
            ownedTemps.add(temporary)
            try {
                fileSystem.writeFileSync(descriptor, write.contents, "utf8")
            } finally {
                fileSystem.closeSync(descriptor)
            }
            if (fileSystem.readFileSync(temporary, "utf8") !== write.contents) {
                throw new Error(`Staged '${write.path}' did not read back intact.`)
            }
        }
        for (const write of plan.writes) {
            const absolute = path.join(root, write.path)
            const current = readText(root, write.path, fileSystem)
            if (current !== write.previous) {
                throw new Error(`'${write.path}' changed after validation; unexpected contents were not overwritten.`)
            }
            fileSystem.renameSync(`${absolute}${TEMP_SUFFIX}`, absolute)
            ownedTemps.delete(`${absolute}${TEMP_SUFFIX}`)
            written.push(write.path)
        }
        result = { action, ...plan.summary, planned: plan.writes.map((write) => write.path), written }
    } catch (error) {
        failure = error
    } finally {
        for (const temporary of ownedTemps) {
            try {
                fileSystem.unlinkSync(temporary)
            } catch (error) {
                cleanupErrors.push(`Temp '${temporary}' remains: ${errorMessage(error)}`)
            }
        }
        try {
            fileSystem.rmdirSync(lock)
        } catch (error) {
            cleanupErrors.push(`Lock '${LOCK_PATH}' remains; inspect it manually: ${errorMessage(error)}`)
        }
    }
    if (failure || cleanupErrors.length > 0) {
        const publication =
            written.length === 0
                ? "No file was published by this run."
                : `Published by this run: ${written.join(", ")}. The metadata files are not a cross-file transaction.`
        throw new Error(
            `Version change '${action}' failed: ${failure ? errorMessage(failure) : "cleanup failed"}. ${publication} ${cleanupErrors.join(" ")}`.trim(),
        )
    }
    return result
}

function readOptionalBranch(root, fileSystem = fs) {
    try {
        if (!pathExists(path.join(root, ".git"), fileSystem)) return null
        return createGitPort({ cwd: root }).branch()
    } catch {
        return null
    }
}

function freezeChangelogUnreleased(text, version, label) {
    const parsed = parseChangelog(text, { label })
    if (parsed.sections.length !== 1) {
        throw new Error(`${label} must contain exactly one current section before release.`)
    }
    const [section] = parsed.sections
    if (section.version !== UNRELEASED_SECTION) {
        throw new Error(`${label} is '${section.version}', not 'Unreleased'; release freezes the single current section.`)
    }
    if (section.empty) throw new Error(`${label} has no Unreleased notes to freeze.`)
    const lines = normalizeChangelogText(text).split("\n")
    let replaced = false
    for (let index = 0; index < lines.length; index += 1) {
        if (/^##[ \t]+(?:\[Unreleased\]|Unreleased)[ \t]*$/.test(lines[index])) {
            lines[index] = `## [${version}]`
            replaced = true
            break
        }
    }
    if (!replaced) throw new Error(`${label} has no Unreleased heading to freeze.`)
    const updated = lines.join("\n")
    const reparsed = parseChangelog(updated, { label })
    if (
        reparsed.sections.length !== 1 ||
        reparsed.sections[0].version !== version ||
        reparsed.sections[0].body !== section.body
    ) {
        throw new Error(`${label} changed beyond its heading while freezing ${version}; inspect the source manually.`)
    }
    return updated
}

function freezeWhatsNewUnreleased(text, version, label) {
    const top = parseWhatsNewSection(text, label)
    if (top.version !== UNRELEASED_SECTION) {
        throw new Error(`${label} top section is '${top.version}', not 'Unreleased'; release freezes the Unreleased section.`)
    }
    const lines = normalizeChangelogText(text).split("\n")
    let replaced = false
    for (let index = 0; index < lines.length; index += 1) {
        if (/^##\s+Unreleased\s*$/.test(lines[index])) {
            lines[index] = `## ${version}`
            replaced = true
            break
        }
    }
    if (!replaced) throw new Error(`${label} has no "## Unreleased" heading to freeze.`)
    const updated = lines.join("\n")
    const reparsed = parseWhatsNewSection(updated, label)
    if (reparsed.version !== version || reparsed.items.length !== top.items.length) {
        throw new Error(`${label} changed beyond its heading while freezing ${version}; inspect the source manually.`)
    }
    return updated
}

function buildReleasePlan({ root, version, fileSystem = fs }) {
    const releaseVersion = assertReleaseVersion(version)
    assertChannelVersion("production", releaseVersion)
    const branch = readOptionalBranch(root, fileSystem)
    if (branch && branch !== "main" && branch !== "master") {
        throw new Error(`release must run on main; current branch is '${branch}'.`)
    }

    const { packageText, lockText, pkg, lock } = readPackageFiles(root, fileSystem)
    assertPackageFilesAgree(pkg, lock)

    const current = readCurrent({ root, fileSystem })
    if (current.version !== UNRELEASED_SECTION) {
        throw new Error(`Current changelog declares '${current.version}', not 'Unreleased'; release expects Unreleased.`)
    }
    for (const language of ["english", "chinese"]) {
        if (current[language].empty) {
            throw new Error(`${LANGUAGE_NAMES[language]} current changelog has no Unreleased notes to freeze.`)
        }
    }

    const historyVersions = listHistoryVersions({ root, fileSystem })
    if (historyVersions.includes(releaseVersion)) {
        throw new Error(`Release ${releaseVersion} is already archived in history; archived releases are never overwritten.`)
    }
    if (historyVersions.length > 0 && compareReleaseVersions(releaseVersion, historyVersions[0]) <= 0) {
        throw new Error(
            `Production version ${releaseVersion} must be greater than the latest archived release ${historyVersions[0]}.`,
        )
    }

    const whatsNew = {}
    for (const [language, relativePath] of Object.entries(WHATS_NEW_SOURCES)) {
        const text = readText(root, relativePath, fileSystem)
        parseWhatsNewSection(text, relativePath)
        whatsNew[language] = { relativePath, text }
    }
    validateWhatsNewTexts(whatsNew.english.text, whatsNew.chinese.text, UNRELEASED_SECTION)

    const writes = []
    for (const language of ["english", "chinese"]) {
        const relativePath = CURRENT_SOURCES[language]
        const previous = readText(root, relativePath, fileSystem)
        writes.push({
            path: relativePath,
            contents: freezeChangelogUnreleased(previous, releaseVersion, relativePath),
            previous,
        })
    }
    for (const language of ["english", "chinese"]) {
        const { relativePath, text } = whatsNew[language]
        writes.push({
            path: relativePath,
            contents: freezeWhatsNewUnreleased(text, releaseVersion, relativePath),
            previous: text,
        })
    }
    const updated = withVersionFiles(packageText, lockText, releaseVersion)
    writes.push({ path: "package.json", contents: updated.packageText, previous: packageText })
    writes.push({ path: "package-lock.json", contents: updated.lockText, previous: lockText })

    return {
        writes,
        summary: { version: releaseVersion, previousVersion: pkg.version, previousHistory: historyVersions[0] ?? null },
    }
}

/** Freeze and synchronize the six current production metadata files. */
export function releaseVersion({ root, version, dryRun = false, fileSystem = fs }) {
    return runWriteTransaction({
        root,
        action: "release",
        dryRun,
        fileSystem,
        buildPlan: () => buildReleasePlan({ root, version, fileSystem }),
    })
}

function buildDevNextPlan({ root, version, fileSystem = fs }) {
    const targetVersion = assertReleaseVersion(version)
    assertChannelVersion("pre-release", targetVersion)
    const branch = readOptionalBranch(root, fileSystem)
    if (branch && branch !== "dev") {
        throw new Error(`dev-next must run on dev; current branch is '${branch}'.`)
    }
    const { packageText, lockText, pkg, lock } = readPackageFiles(root, fileSystem)
    assertPackageFilesAgree(pkg, lock)
    const parsed = parseReleaseVersion(pkg.version)
    if (!isPreReleaseMinor(parsed.minor)) {
        throw new Error(`dev-next requires an odd-minor development version; package.json is ${pkg.version}.`)
    }
    const target = parseReleaseVersion(targetVersion)
    if (target.major !== parsed.major || target.minor <= parsed.minor || target.patch !== 0) {
        throw new Error(
            `dev-next --version must be a higher odd minor with patch 0, such as ${parsed.major}.${parsed.minor + 2}.0; ` +
                `current package.${pkg.version} is ${pkg.version} and target is ${targetVersion}.`,
        )
    }
    const current = readCurrent({ root, fileSystem })
    if (current.version !== UNRELEASED_SECTION) {
        throw new Error(`dev-next requires the current changelog to stay Unreleased; found '${current.version}'.`)
    }
    const updated = withVersionFiles(packageText, lockText, targetVersion)
    return {
        writes: [
            { path: "package.json", contents: updated.packageText, previous: packageText },
            { path: "package-lock.json", contents: updated.lockText, previous: lockText },
        ],
        summary: { previousVersion: pkg.version, version: targetVersion },
    }
}

/**
 * Manually bump the developing version on dev.
 *
 * Syncing main into dev never changes this version automatically; the operator
 * chooses the target when preparing the next dev and production release.
 */
export function advanceDevVersion({ root, version, dryRun = false, fileSystem = fs }) {
    if (!version) throw new Error("dev-next requires --version <X.Y.Z>.")
    return runWriteTransaction({
        root,
        action: "dev-next",
        dryRun,
        fileSystem,
        buildPlan: () => buildDevNextPlan({ root, version, fileSystem }),
    })
}

function hasSectionHeading(source, heading) {
    return normalizeChangelogText(source)
        .split("\n")
        .some((line) => {
            const match = /^##\s+(.+?)\s*$/.exec(line)
            return match?.[1] === heading
        })
}

function buildPatchPlan({ root, version, fileSystem = fs }) {
    const patchVersion = assertReleaseVersion(version)
    assertChannelVersion("production", patchVersion)
    const branch = readOptionalBranch(root, fileSystem)
    if (branch && branch !== "main" && branch !== "master") {
        throw new Error(`patch must run on main; current branch is '${branch}'.`)
    }
    const { packageText, lockText, pkg, lock } = readPackageFiles(root, fileSystem)
    assertPackageFilesAgree(pkg, lock)
    const previousVersion = assertReleaseVersion(pkg.version)
    assertChannelVersion("production", previousVersion)
    const previous = parseReleaseVersion(previousVersion)
    const next = parseReleaseVersion(patchVersion)
    if (next.major !== previous.major || next.minor !== previous.minor || next.patch !== previous.patch + 1) {
        throw new Error(`patch --version must be the next patch after ${previousVersion}; got ${patchVersion}.`)
    }
    const historyVersions = listHistoryVersions({ root, fileSystem })
    if (!historyVersions.includes(previousVersion)) {
        throw new Error(
            `History must contain ${previousVersion} before preparing ${patchVersion}; ` +
                `run 'node scripts/version-change.mjs archive --version ${previousVersion}'.`,
        )
    }
    if (historyVersions.includes(patchVersion)) {
        throw new Error(`Release ${patchVersion} is already archived in history; archived releases are never overwritten.`)
    }

    const writes = []
    for (const language of ["english", "chinese"]) {
        const relativePath = CURRENT_SOURCES[language]
        const previousText = readText(root, relativePath, fileSystem)
        writes.push({
            path: relativePath,
            contents: freezeChangelogUnreleased(previousText, patchVersion, relativePath),
            previous: previousText,
        })
    }
    const whatsNew = {}
    for (const [language, relativePath] of Object.entries(WHATS_NEW_SOURCES)) {
        const text = readText(root, relativePath, fileSystem)
        parseWhatsNewSection(text, relativePath)
        if (!hasSectionHeading(text, previousVersion)) {
            throw new Error(
                `${relativePath} must keep the previous '## ${previousVersion}' section below '## ${UNRELEASED_SECTION}'.`,
            )
        }
        whatsNew[language] = { relativePath, text }
    }
    validateWhatsNewTexts(whatsNew.english.text, whatsNew.chinese.text, UNRELEASED_SECTION)
    for (const language of ["english", "chinese"]) {
        const { relativePath, text } = whatsNew[language]
        writes.push({
            path: relativePath,
            contents: freezeWhatsNewUnreleased(text, patchVersion, relativePath),
            previous: text,
        })
    }
    const updated = withVersionFiles(packageText, lockText, patchVersion)
    writes.push({ path: "package.json", contents: updated.packageText, previous: packageText })
    writes.push({ path: "package-lock.json", contents: updated.lockText, previous: lockText })
    return {
        writes,
        summary: { version: patchVersion, previousVersion },
    }
}

/** Freeze prepared patch notes on main into the next maintenance patch version. */
export function patchVersion({ root, version, dryRun = false, fileSystem = fs }) {
    return runWriteTransaction({
        root,
        action: "patch",
        dryRun,
        fileSystem,
        buildPlan: () => buildPatchPlan({ root, version, fileSystem }),
    })
}

/** Archive one already frozen release version from current into history. */
export function archiveRelease({ root, version, dryRun = false, fileSystem = fs }) {
    assertNoWriteState(root, fileSystem)
    if (dryRun) {
        return appendHistory({ root, version, dryRun: true, fileSystem })
    }
    const lock = claimLock(root, fileSystem)
    let result
    let failure
    let cleanupError
    try {
        result = appendHistory({ root, version, dryRun: false, fileSystem })
    } catch (error) {
        failure = error
    } finally {
        try {
            fileSystem.rmdirSync(lock)
        } catch (error) {
            cleanupError = error
        }
    }
    if (failure || cleanupError) {
        const parts = []
        if (failure) parts.push(errorMessage(failure))
        if (cleanupError) parts.push(`Lock '${LOCK_PATH}' remains; inspect it manually: ${errorMessage(cleanupError)}`)
        throw new Error(parts.join(" "))
    }
    return result
}

function printJson(value) {
    console.log(JSON.stringify(value, null, 2))
}

function parseArguments(argv) {
    const command = argv[0] ?? "help"
    /** @type {{ root: string, json: boolean, dryRun: boolean, version?: string, commit: string }} */
    const options = { root: process.cwd(), json: false, dryRun: false, commit: "HEAD" }
    for (let index = 1; index < argv.length; index += 1) {
        const argument = argv[index]
        if (argument === "--json") {
            options.json = true
        } else if (argument === "--dry-run") {
            options.dryRun = true
        } else if (argument === "--root" || argument === "--version" || argument === "--commit") {
            const value = argv[index + 1]
            if (value === undefined || value.startsWith("--")) {
                throw new Error(`Option '${argument}' requires a value.`)
            }
            if (argument === "--root") options.root = value
            if (argument === "--version") options.version = value
            if (argument === "--commit") options.commit = value
            index += 1
        } else if (argument === "--help" || argument === "-h") {
            options.help = true
        } else {
            throw new Error(`Unsupported option '${argument}'.`)
        }
    }
    return { command, ...options, root: path.resolve(options.root) }
}

const USAGE = [
    "Usage: node scripts/version-change.mjs <command> [options]",
    "  check [--root <dir>] [--json]",
    "  status [--root <dir>] [--commit <ref>] [--json]",
    "  dev-next --version <X.Y.Z> [--root <dir>] [--dry-run] [--json]",
    "  release --version <X.Y.Z> [--root <dir>] [--dry-run] [--json]",
    "  patch --version <X.Y.(Z+1)> [--root <dir>] [--dry-run] [--json]",
    "  dev-baseline [--root <dir>] [--commit <ref>] [--json]",
    "  archive --version <X.Y.Z> [--root <dir>] [--dry-run]",
].join("\n")

function readVersion(root, fileSystem = fs) {
    const pkg = JSON.parse(readText(root, "package.json", fileSystem))
    if (typeof pkg.version !== "string" || !pkg.version) throw new Error("package.json has no version.")
    return pkg.version
}

/**
 * CLI entry point, kept callable for tests.
 *
 * @param {string[]} argv
 */
export function main(argv = process.argv.slice(2)) {
    const parsed = parseArguments(argv)
    if (parsed.command === "help" || parsed.command === "--help" || parsed.help) {
        console.log(USAGE)
        return
    }
    if (parsed.command === "check") {
        const result = checkMetadata({ root: parsed.root })
        if (parsed.json) printJson(result)
        else {
            console.log(
                `version: check passed; package ${result.packageVersion}, current ${result.currentVersion}, ` +
                    `${result.historyVersions.length} history version(s), What's New ${result.whatsNew.version} ` +
                    `(${result.whatsNew.itemCount} item(s)).`,
            )
        }
        return
    }
    if (parsed.command === "status") {
        const packageVersion = readVersion(parsed.root)
        const git = createGitPort({ cwd: parsed.root })
        const state = inspectVersionState({ packageVersion, commit: parsed.commit, git })
        try {
            state.currentChangelog = readCurrent({ root: parsed.root }).version
        } catch (error) {
            state.currentChangelog = null
            state.conflicts = [...new Set([...state.conflicts, errorMessage(error)])]
            state.ok = false
        }
        if (parsed.json) printJson(state)
        else {
            console.log(
                `version: ${state.ok ? "ok" : "conflict"}; branch ${state.branch ?? "(detached)"}; package ${state.packageVersion}; ` +
                    `current ${state.currentChangelog ?? "(unreadable)"}` +
                    (state.insiders ? `; insiders ${state.insiders.version} (${state.insiders.count} commits)` : "") +
                    (state.channel ? `; channel ${state.channel.channel}` : ""),
            )
            for (const conflict of state.conflicts) console.log(`conflict: ${conflict}`)
        }
        if (!state.ok) process.exitCode = 1
        return
    }
    if (parsed.command === "dev-baseline") {
        const packageVersion = readVersion(parsed.root)
        const state = computeInsidersState({
            packageVersion,
            commit: parsed.commit,
            git: createGitPort({ cwd: parsed.root }),
        })
        const output = {
            commit: state.commit,
            baseline: state.baseline,
            syncCommit: state.syncCommit,
            latestSyncCommit: state.latestSyncCommit,
            mainCommit: state.mainCommit,
            mainLine: state.mainLine,
            mainTip: state.mainTip,
            subject: state.subject,
            count: state.count,
            insidersVersion: state.version,
        }
        if (parsed.json) printJson(output)
        else {
            console.log(
                `dev-baseline: ${output.baseline} (sync ${output.syncCommit}); ${output.count} commit(s) -> Insiders ${output.insidersVersion}`,
            )
        }
        return
    }
    if (parsed.command === "release") {
        if (!parsed.version) throw new Error("release requires --version <X.Y.Z>.")
        const result = releaseVersion({ root: parsed.root, version: parsed.version, dryRun: parsed.dryRun })
        if (parsed.json) printJson(result)
        else {
            console.log(
                `version: ${result.action} release ${result.version} (package ${result.previousVersion}); ` +
                    `${result.written.length ? `wrote ${result.written.join(", ")}` : `planned ${result.planned.join(", ")}`}`,
            )
        }
        return
    }
    if (parsed.command === "patch") {
        if (!parsed.version) throw new Error("patch requires --version <X.Y.(Z+1)>.")
        const result = patchVersion({ root: parsed.root, version: parsed.version, dryRun: parsed.dryRun })
        if (parsed.json) printJson(result)
        else {
            console.log(
                `version: ${result.action} patch ${result.version} (package ${result.previousVersion}); ` +
                    `${result.written.length ? `wrote ${result.written.join(", ")}` : `planned ${result.planned.join(", ")}`}`,
            )
        }
        return
    }
    if (parsed.command === "dev-next") {
        if (!parsed.version) throw new Error("dev-next requires --version <X.Y.Z>.")
        const result = advanceDevVersion({ root: parsed.root, version: parsed.version, dryRun: parsed.dryRun })
        if (parsed.json) printJson(result)
        else {
            console.log(
                `version: ${result.action} dev-next ${result.previousVersion} -> ${result.version}; ` +
                    `${result.written.length ? `wrote ${result.written.join(", ")}` : `planned ${result.planned.join(", ")}`}`,
            )
        }
        return
    }
    if (parsed.command === "archive") {
        if (!parsed.version) throw new Error("archive requires --version <X.Y.Z>.")
        const result = archiveRelease({ root: parsed.root, version: parsed.version, dryRun: parsed.dryRun })
        if (parsed.json) printJson(result)
        else {
            console.log(
                `version: archive ${result.action} ${result.version}; ` +
                    `${result.written?.length ? `wrote ${result.written.join(", ")}` : `planned ${result.planned?.join(", ") || "none"}`}`,
            )
        }
        return
    }
    throw new Error(`Unsupported command '${parsed.command}'.\n${USAGE}`)
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : ""
if (invokedPath === fileURLToPath(import.meta.url)) {
    try {
        main()
    } catch (error) {
        console.error(errorMessage(error))
        process.exitCode = 1
    }
}
