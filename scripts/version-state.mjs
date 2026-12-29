/**
 * Git-derived version state shared by packaging, CI gates and the version CLI.
 *
 * Insiders versions are computed from repository history instead of wall-clock
 * time: `major.<odd minor>.<count>`, where `count` is
 * `git rev-list --count B..HEAD` and `B` is the first parent of the earliest
 * `main -> dev` sync merge for the production line paired with the dev package
 * (`major.(minor - 1)`).
 * Keeping `B` anchored to that line's first sync ensures repeated `main -> dev`
 * syncs within the same production minor (release fixes or hotfix patches)
 * keep Insiders versions strictly monotonic instead of resetting the count,
 * and a prepared main line cannot reset an existing dev line before the
 * operator bumps the dev version explicitly.
 * A sync merge is either the new `sync: bring main <short-main-sha> into dev`
 * subject or a legacy `merge:` commit whose second parent is an ancestor of
 * the main branch tip.
 */

import { execFileSync } from "node:child_process"
import { assertChannelVersion, createInsidersVersion, isPreReleaseMinor, parseReleaseVersion } from "./release-version-policy.mjs"

export const PRODUCTION_TAG_PATTERN = /^v(\d+\.\d+\.\d+)$/
export const DEV_TAG_PATTERN = /^dev-v(\d+\.\d+\.\d+)$/
export const INSIDERS_TAG_PATTERN = /^insiders-v(\d+\.\d+\.\d+)$/
export const SYNC_SUBJECT_PATTERN = /^sync: bring main ([0-9a-f]{7,40}) into dev$/

const LEGACY_INSIDERS_DRAFT_TAG = /^insiders-[0-9a-f]{40}$/
const LEGACY_SYNC_SUBJECT_PATTERN = /^merge:\s/i
const ENTRY_SEPARATOR = "\u001f"

/** @param {unknown} error @returns {string} */
function errorMessage(error) {
    return error instanceof Error ? error.message : String(error)
}

/**
 * Classify one release tag name.
 *
 * @param {string} tag Tag name without `refs/tags/`.
 * @returns {{ channel: "production"|"pre-release"|"insiders", version: string }|null}
 */
export function parseReleaseTag(tag) {
    for (const [channel, pattern] of [
        ["production", PRODUCTION_TAG_PATTERN],
        ["pre-release", DEV_TAG_PATTERN],
        ["insiders", INSIDERS_TAG_PATTERN],
    ]) {
        const match = pattern.exec(tag)
        if (match) return { channel, version: match[1] }
    }
    return null
}

/**
 * Create a thin synchronous git port anchored at a repository working tree.
 *
 * The port exists so tests can replace history queries with deterministic
 * fixtures while production callers always use the real repository.
 *
 * @param {{ cwd: string }} options Repository working directory.
 */
export function createGitPort({ cwd }) {
    const run = (args) =>
        execFileSync("git", args, {
            cwd,
            encoding: "utf8",
            maxBuffer: 16 * 1024 * 1024,
            stdio: ["ignore", "pipe", "pipe"],
        }).trim()

    const resolveCommit = (ref) => {
        try {
            return run(["rev-parse", "--verify", `${ref}^{commit}`])
        } catch (error) {
            throw new Error(`Cannot resolve Git ref '${ref}': ${errorMessage(error)}`)
        }
    }

    return {
        resolveCommit,
        shortCommit(commit) {
            return run(["rev-parse", "--short", commit])
        },
        isShallow() {
            return run(["rev-parse", "--is-shallow-repository"]) === "true"
        },
        branch() {
            const value = run(["branch", "--show-current"])
            return value ? value : null
        },
        tagsAt(commit) {
            const output = run(["tag", "--points-at", commit])
            return output ? output.split(/\r?\n/).filter(Boolean) : []
        },
        firstParentMerges(commit) {
            const output = run(["log", "--first-parent", "--merges", "--format=%H%x1f%P%x1f%s", commit])
            if (!output) return []
            return output
                .split(/\r?\n/)
                .filter(Boolean)
                .map((line) => {
                    const [sha, parents, subject] = line.split(ENTRY_SEPARATOR)
                    return {
                        sha,
                        parents: parents ? parents.split(" ").filter(Boolean) : [],
                        subject: subject ?? "",
                    }
                })
        },
        countCommits(fromExclusive, toInclusive) {
            const value = run(["rev-list", "--count", `${fromExclusive}..${toInclusive}`])
            if (!/^\d+$/.test(value)) {
                throw new Error(`Unexpected commit count '${value}' for ${fromExclusive}..${toInclusive}.`)
            }
            return Number(value)
        },
        isAncestor(ancestor, descendant) {
            try {
                run(["merge-base", "--is-ancestor", ancestor, descendant])
                return true
            } catch (error) {
                if (error?.status === 1) return false
                throw new Error(`Cannot test Git ancestry for '${ancestor}' and '${descendant}': ${errorMessage(error)}`)
            }
        },
        readPackageVersion(commit) {
            const raw = run(["show", `${commit}:package.json`])
            const pkg = JSON.parse(raw)
            if (typeof pkg.version !== "string" || !pkg.version) {
                throw new Error(`Commit '${commit}' package.json has no version.`)
            }
            return pkg.version
        },
        resolveMainTip() {
            for (const ref of ["refs/heads/main", "refs/remotes/origin/main"]) {
                try {
                    return resolveCommit(ref)
                } catch {
                    // Try the next conventional main ref.
                }
            }
            const output = run(["for-each-ref", "--format=%(refname)", "refs/remotes"])
            const mains = output
                .split(/\r?\n/)
                .filter((ref) => ref.endsWith("/main"))
                .filter((ref) => !ref.endsWith("/HEAD"))
            const commits = [
                ...new Set(
                    mains
                        .map((ref) => {
                            try {
                                return run(["rev-parse", "--verify", `${ref}^{commit}`])
                            } catch {
                                return null
                            }
                        })
                        .filter(Boolean),
                ),
            ]
            if (commits.length === 1) return commits[0]
            throw new Error("Cannot resolve a unique main branch ref to identify the latest main-to-dev sync merge.")
        },
    }
}

/**
 * Require complete git history for history-derived versions.
 *
 * @param {ReturnType<typeof createGitPort>} git Git port.
 */
export function assertCompleteHistory(git) {
    if (git.isShallow()) {
        throw new Error(
            "Shallow clone: the Insiders commit-count version requires complete git history. Fetch full history (fetch-depth: 0).",
        )
    }
}

function readMainMinorLine(commit, git) {
    if (typeof git.readPackageVersion !== "function") return null
    const version = git.readPackageVersion(commit)
    const { major, minor } = parseReleaseVersion(version)
    return `${major}.${minor}`
}

function matchSyncMerge(merge, mainTip, git) {
    if (merge.parents.length < 2) return null
    const [firstParent, secondParent] = merge.parents
    const namedMain = SYNC_SUBJECT_PATTERN.exec(merge.subject)
    if (namedMain) {
        if (!secondParent.startsWith(namedMain[1])) {
            throw new Error(
                `Sync merge '${merge.sha}' names main commit '${namedMain[1]}' but its second parent is '${secondParent}'.`,
            )
        }
        return { firstParent, secondParent, sha: merge.sha, subject: merge.subject }
    }
    if (LEGACY_SYNC_SUBJECT_PATTERN.test(merge.subject) && mainTip && git.isAncestor(secondParent, mainTip)) {
        return { firstParent, secondParent, sha: merge.sha, subject: merge.subject }
    }
    return null
}

function pairedProductionLine(packageVersion) {
    const { major, minor } = parseReleaseVersion(packageVersion)
    if (!isPreReleaseMinor(minor) || minor < 1) {
        throw new Error(`Insiders version requires an odd-minor development version, but package.json is ${packageVersion}.`)
    }
    return `${major}.${minor - 1}`
}

/**
 * Resolve the main-to-dev sync baseline for the production line paired with dev.
 *
 * The paired line is the even-minor production line immediately before the dev
 * package's odd minor (`major.(minor - 1)`). A newer main line that has only
 * been synced into dev cannot reset the count of the current dev line; changing
 * the baseline requires an explicit `dev-next --version` bump. Multiple sync
 * merges for the paired line keep the earliest sync's first parent as
 * `baseline` so Insiders commit counts stay strictly monotonic.
 *
 * @param {{ commit?: string, packageVersion?: string, git: ReturnType<typeof createGitPort> }} request
 */
export function resolveSyncBaseline({ commit = "HEAD", packageVersion, git }) {
    const target = git.resolveCommit(commit)
    assertCompleteHistory(git)
    const requiredMainLine = packageVersion === undefined ? null : pairedProductionLine(packageVersion)

    let mainTip = null
    let mainError = null
    try {
        mainTip = git.resolveMainTip()
    } catch (error) {
        mainError = error
    }

    let latest = null
    let anchor = null
    let mainLine = null

    for (const merge of git.firstParentMerges(target)) {
        const matched = matchSyncMerge(merge, mainTip, git)
        if (!matched) continue

        if (!latest) latest = matched
        const candidateLine = readMainMinorLine(matched.secondParent, git)
        if (requiredMainLine !== null) {
            if (candidateLine !== requiredMainLine) continue
            anchor = matched
            mainLine = requiredMainLine
            continue
        }
        if (!anchor) {
            anchor = matched
            mainLine = candidateLine
            if (!mainLine) break
            continue
        }
        if (candidateLine !== mainLine) break
        anchor = matched
    }

    if (anchor && latest) {
        return {
            commit: target,
            baseline: anchor.firstParent,
            syncCommit: anchor.sha,
            latestSyncCommit: latest.sha,
            mainCommit: latest.secondParent,
            mainLine,
            mainTip,
            subject: anchor.subject,
        }
    }

    const detail = mainError ? ` (${mainError.message})` : requiredMainLine ? ` for production line ${requiredMainLine}` : ""
    throw new Error(
        `No main → dev sync merge was found in the first-parent history of ${target}${detail}. Cannot compute the Insiders commit-count baseline.`,
    )
}

/**
 * Compute the Insiders version state for a commit and package version.
 *
 * @param {{ packageVersion: string, commit?: string, git: ReturnType<typeof createGitPort> }} request
 */
export function computeInsidersState({ packageVersion, commit = "HEAD", git }) {
    const parsed = parseReleaseVersion(packageVersion)
    if (!isPreReleaseMinor(parsed.minor)) {
        throw new Error(`Insiders version requires an odd-minor development version, but package.json is ${packageVersion}.`)
    }
    const baseline = resolveSyncBaseline({ commit, packageVersion, git })
    const count = git.countCommits(baseline.baseline, baseline.commit)
    const version = createInsidersVersion(packageVersion, count)
    return { ...baseline, count, version }
}

/** @param {string} shortHash */
function devIdentifier(shortHash) {
    // Treat every all-digit Git abbreviation as text, preserving any leading zeros.
    return /^\d+$/.test(shortHash) ? `d${shortHash}` : shortHash
}

/**
 * Local dev bundles identify the checkout, not a distribution channel. A tag on
 * dev must not suppress the hash or turn this into an Insiders package.
 *
 * @param {{ packageVersion: string, git: ReturnType<typeof createGitPort> }} request
 */
export function resolveDevPackage({ packageVersion, git }) {
    const documentationRef = git.resolveCommit("HEAD")
    const branch = git.branch()
    const tags = git.tagsAt(documentationRef)
    const productionTag = tags.find((tag) => PRODUCTION_TAG_PATTERN.test(tag))
    const onMain = branch === "main" || branch === "master"
    const includeHash = branch === "dev" || (!onMain && tags.length === 0)
    return {
        version: includeHash ? `${packageVersion}-${devIdentifier(git.shortCommit(documentationRef))}` : packageVersion,
        changelogSection: productionTag?.slice(1) ?? "current",
        documentationRef,
    }
}

/**
 * Resolve the packaging channel, display version and changelog content section.
 *
 * Production tags use their exact frozen version section. Pre-release and
 * Insiders builds always read the single current section, which is normally
 * `## [Unreleased]`, while their manifest carries the tag/computed version.
 *
 * @param {{ requestedChannel?: string, packageVersion: string, commit?: string, git: ReturnType<typeof createGitPort> }} request
 */
export function resolvePackagingChannel({ requestedChannel = "auto", packageVersion, commit = "HEAD", git }) {
    parseReleaseVersion(packageVersion)
    const target = git.resolveCommit(commit)
    const branch = git.branch()
    const rawTags = git.tagsAt(target)

    const unknownTags = rawTags.filter((tag) => !LEGACY_INSIDERS_DRAFT_TAG.test(tag) && !parseReleaseTag(tag))
    if (unknownTags.length > 0) {
        throw new Error(
            `Tag '${unknownTags[0]}' matches neither vX.Y.Z, dev-vX.Y.Z, nor insiders-v<version>. Remove it or use a supported release tag.`,
        )
    }

    const publicTags = rawTags.filter((tag) => parseReleaseTag(tag))
    const matching = (channel) =>
        publicTags.map((tag) => ({ tag, parsed: parseReleaseTag(tag) })).filter((entry) => entry.parsed.channel === channel)

    const productionTags = matching("production")
    const devTags = matching("pre-release")
    const insidersTags = matching("insiders")

    const single = (entries, label) => {
        if (entries.length > 1) {
            throw new Error(`HEAD has multiple ${label} tags: ${entries.map((entry) => entry.tag).join(", ")}.`)
        }
        return entries[0] ?? null
    }

    const resolveProduction = (entry) => {
        const { tag, parsed } = entry
        if (branch !== null && branch !== "main" && branch !== "master") {
            throw new Error(`Production tag '${tag}' is checked out on '${branch}'. A production tag must live on main.`)
        }
        assertChannelVersion("production", parsed.version)
        if (parsed.version !== packageVersion) {
            throw new Error(
                `Tag '${tag}' declares version ${parsed.version} but package.json is ${packageVersion}. Bump the version first.`,
            )
        }
        return { channel: "production", version: parsed.version, tag, changelogSection: parsed.version }
    }

    const resolvePreRelease = (entry) => {
        const { tag, parsed } = entry
        if (branch !== null && branch !== "dev") {
            throw new Error(`Development tag '${tag}' is checked out on '${branch}'. A dev release tag must live on dev.`)
        }
        assertChannelVersion("pre-release", parsed.version)
        if (parsed.version !== packageVersion) {
            throw new Error(
                `Tag '${tag}' declares version ${parsed.version} but package.json is ${packageVersion}. Bump the version first.`,
            )
        }
        return { channel: "pre-release", version: parsed.version, tag, changelogSection: "current" }
    }

    const resolveInsiders = (entry) => {
        if (branch !== null && branch !== "dev") {
            throw new Error(`Insiders packaging must run on dev; current branch is '${branch}'.`)
        }
        const insiders = computeInsidersState({ packageVersion, commit: target, git })
        if (entry && entry.parsed.version !== insiders.version) {
            throw new Error(
                `Insiders tag '${entry.tag}' declares version ${entry.parsed.version} but the commit-count version is ${insiders.version}.`,
            )
        }
        return {
            channel: "insiders",
            version: insiders.version,
            tag: entry?.tag ?? null,
            changelogSection: "current",
            insiders,
        }
    }

    if (requestedChannel === "auto") {
        if (publicTags.length > 1) {
            throw new Error(
                `HEAD has multiple public release tags: ${publicTags.join(", ")}. Keep exactly one release channel tag.`,
            )
        }
        if (productionTags.length === 1) return resolveProduction(productionTags[0])
        if (devTags.length === 1) return resolvePreRelease(devTags[0])
        if (insidersTags.length === 1) return resolveInsiders(insidersTags[0])

        if (branch === "main" || branch === "master") {
            throw new Error(
                "main has no release tag. Packaging is only allowed from a tagged main commit; tag the promotion first.",
            )
        }
        if (branch !== "dev") {
            throw new Error(
                `Branch '${branch ?? "detached HEAD"}' has no packaging channel. Package from main, dev, or a release tag.`,
            )
        }
        return resolveInsiders(null)
    }

    if (requestedChannel === "ci") {
        if (publicTags.length > 1) {
            throw new Error(
                `HEAD has multiple public release tags: ${publicTags.join(", ")}. Keep exactly one release channel tag.`,
            )
        }
        return { channel: "ci", version: packageVersion, tag: publicTags[0] ?? null, changelogSection: "current" }
    }

    if (requestedChannel === "production") {
        const entry = single(productionTags, "production release")
        if (!entry) throw new Error("production packaging requires an exact vX.Y.Z tag at HEAD.")
        return resolveProduction(entry)
    }

    if (requestedChannel === "pre-release") {
        const entry = single(devTags, "development release")
        if (!entry) throw new Error("pre-release packaging requires an exact dev-vX.Y.Z tag at HEAD.")
        return resolvePreRelease(entry)
    }

    if (requestedChannel === "insiders") {
        if (productionTags.length > 0) {
            throw new Error("Insiders packaging cannot run on a commit tagged for production.")
        }
        const entry = single(insidersTags, "insiders")
        return resolveInsiders(entry)
    }

    throw new Error(`Unsupported channel '${requestedChannel}'.`)
}

/**
 * Inspect the repository version state for diagnostics and CI.
 *
 * @param {{ packageVersion: string, commit?: string, git: ReturnType<typeof createGitPort> }} request
 */
export function inspectVersionState({ packageVersion, commit = "HEAD", git }) {
    const conflicts = []
    let target = null
    let branch = null
    let tags = []
    try {
        target = git.resolveCommit(commit)
    } catch (error) {
        conflicts.push(errorMessage(error))
    }
    if (target) {
        try {
            branch = git.branch()
        } catch (error) {
            conflicts.push(errorMessage(error))
        }
        try {
            tags = git.tagsAt(target)
        } catch (error) {
            conflicts.push(errorMessage(error))
        }
    }

    let channel = null
    if (target) {
        try {
            channel = resolvePackagingChannel({ requestedChannel: "auto", packageVersion, commit: target, git })
        } catch (error) {
            conflicts.push(errorMessage(error))
        }
    }

    let baseline = null
    let insiders = null
    let insidersError = null
    if (target) {
        try {
            const state = computeInsidersState({ packageVersion, commit: target, git })
            baseline = {
                baseline: state.baseline,
                syncCommit: state.syncCommit,
                mainCommit: state.mainCommit,
                mainTip: state.mainTip,
                subject: state.subject,
            }
            insiders = { version: state.version, count: state.count }
        } catch (error) {
            insidersError = errorMessage(error)
        }
    }

    return {
        ok: conflicts.length === 0,
        commit: target,
        branch,
        packageVersion,
        tags: tags.filter((tag) => parseReleaseTag(tag)),
        channel,
        baseline,
        insiders,
        insidersError,
        conflicts: [...new Set(conflicts)],
    }
}
