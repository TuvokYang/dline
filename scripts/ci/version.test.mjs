import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { createInsidersVersion } from "../release-version-policy.mjs"
import { computeInsidersState, resolveDevPackage, resolvePackagingChannel, resolveSyncBaseline } from "../version-state.mjs"

const scriptPath = fileURLToPath(new URL("../version-change.mjs", import.meta.url))
const COMMIT = "a".repeat(40)
const BASELINE = "b".repeat(40)
const MAIN = "c".repeat(40)
const SYNC = "d".repeat(40)

function fakeGit({
    head = COMMIT,
    shortLength = 9,
    branch = "dev",
    tags = [],
    merges = [],
    count = 9,
    shallow = false,
    mainTip = MAIN,
    ancestors = [],
    packageVersions = {},
} = {}) {
    return {
        resolveCommit: (ref) => (!ref || ref === "HEAD" ? head : ref),
        shortCommit: (commit) => commit.slice(0, shortLength),
        isShallow: () => shallow,
        branch: () => branch,
        tagsAt: () => tags,
        firstParentMerges: () => merges,
        countCommits: () => count,
        isAncestor: (from, to) => from === to || ancestors.some(([a, b]) => a === from && b === to),
        readPackageVersion: (commit) => packageVersions[commit] ?? "0.16.0",
        resolveMainTip: () => {
            if (!mainTip) throw new Error("main ref unavailable")
            return mainTip
        },
    }
}

const syncMerge = (subject = `sync: bring main ${MAIN.slice(0, 9)} into dev`) => [
    { sha: SYNC, parents: [BASELINE, MAIN], subject },
]

test("Insiders versions count B..HEAD commits and reject timestamps or even lines", () => {
    assert.equal(createInsidersVersion("0.17.0", 9), "0.17.9")
    assert.equal(createInsidersVersion("0.17.0", 15), "0.17.15")
    assert.throws(() => createInsidersVersion("0.17.0", 0), /positive integer/)
    assert.throws(() => createInsidersVersion("0.17.0", 1.5), /positive integer/)
    assert.throws(() => createInsidersVersion("0.18.0", 9), /odd-minor/)
})

test("Insiders state resolves new sync subjects and legacy main-ancestry merges", () => {
    const modern = computeInsidersState({
        packageVersion: "0.17.0",
        git: fakeGit({ merges: syncMerge(), count: 9 }),
    })
    assert.equal(modern.version, "0.17.9")
    assert.equal(modern.baseline, BASELINE)

    const legacy = resolveSyncBaseline({
        git: fakeGit({
            merges: [
                { sha: SYNC, parents: [BASELINE, MAIN], subject: "merge: record main ancestry without changing dev content" },
            ],
            ancestors: [[MAIN, MAIN]],
        }),
    })
    assert.equal(legacy.baseline, BASELINE)
    assert.equal(legacy.syncCommit, SYNC)
})

test("repeated main-to-dev syncs in the same production minor keep the earliest baseline and ignore non-sync merges", () => {
    const firstBaseline = "1".repeat(40)
    const secondBaseline = "2".repeat(40)
    const prevLineBaseline = "0".repeat(40)
    const mainInitial = "3".repeat(40)
    const mainHotfix = "4".repeat(40)
    const mainPrevLine = "5".repeat(40)
    const firstSync = "6".repeat(40)
    const secondSync = "7".repeat(40)
    const prevLineSync = "8".repeat(40)
    const featureMerge = "9".repeat(40)

    const resolved = resolveSyncBaseline({
        git: fakeGit({
            mainTip: mainHotfix,
            merges: [
                // Ordinary feature merge whose second parent happens to be on main must be ignored.
                { sha: featureMerge, parents: [secondSync, mainHotfix], subject: "Merge branch 'feature/empty' into dev" },
                {
                    sha: secondSync,
                    parents: [secondBaseline, mainHotfix],
                    subject: `sync: bring main ${mainHotfix.slice(0, 9)} into dev`,
                },
                {
                    sha: firstSync,
                    parents: [firstBaseline, mainInitial],
                    subject: `sync: bring main ${mainInitial.slice(0, 9)} into dev`,
                },
                {
                    sha: prevLineSync,
                    parents: [prevLineBaseline, mainPrevLine],
                    subject: `sync: bring main ${mainPrevLine.slice(0, 9)} into dev`,
                },
            ],
            ancestors: [
                [mainHotfix, mainHotfix],
                [mainInitial, mainHotfix],
                [mainPrevLine, mainHotfix],
            ],
            packageVersions: {
                [mainHotfix]: "0.16.1",
                [mainInitial]: "0.16.0",
                [mainPrevLine]: "0.14.5",
            },
        }),
    })
    assert.equal(resolved.baseline, firstBaseline)
    assert.equal(resolved.syncCommit, firstSync)
    assert.equal(resolved.latestSyncCommit, secondSync)
    assert.equal(resolved.mainLine, "0.16")
})

test("Insiders baseline stays on the production line paired with the dev minor until dev-next bumps it", () => {
    const previousBaseline = "1".repeat(40)
    const previousSync = "2".repeat(40)
    const mainPrevious = "3".repeat(40)
    const oldLineBaseline = "4".repeat(40)
    const oldLineFirstSync = "5".repeat(40)
    const oldLineLaterSync = "6".repeat(40)
    const mainOldLine = "7".repeat(40)
    const mainOldLineLater = "8".repeat(40)
    const newLineBaseline = "9".repeat(40)
    const newLineFirstSync = "a".repeat(40)
    const newLineLaterSync = "b".repeat(40)
    const mainNewLine = "c".repeat(40)
    const mainNewLineLater = "d".repeat(40)
    const merges = [
        {
            sha: newLineLaterSync,
            parents: ["e".repeat(40), mainNewLineLater],
            subject: `sync: bring main ${mainNewLineLater.slice(0, 9)} into dev`,
        },
        {
            sha: newLineFirstSync,
            parents: [newLineBaseline, mainNewLine],
            subject: `sync: bring main ${mainNewLine.slice(0, 9)} into dev`,
        },
        {
            sha: oldLineLaterSync,
            parents: ["f".repeat(40), mainOldLineLater],
            subject: `sync: bring main ${mainOldLineLater.slice(0, 9)} into dev`,
        },
        {
            sha: oldLineFirstSync,
            parents: [oldLineBaseline, mainOldLine],
            subject: `sync: bring main ${mainOldLine.slice(0, 9)} into dev`,
        },
        {
            sha: previousSync,
            parents: [previousBaseline, mainPrevious],
            subject: `sync: bring main ${mainPrevious.slice(0, 9)} into dev`,
        },
    ]
    const packageVersions = {
        [mainPrevious]: "0.14.5",
        [mainOldLine]: "0.16.0",
        [mainOldLineLater]: "0.16.1",
        [mainNewLine]: "0.18.0",
        [mainNewLineLater]: "0.18.1",
    }

    const dev17 = computeInsidersState({
        packageVersion: "0.17.0",
        git: fakeGit({ merges, packageVersions, count: 91 }),
    })
    assert.equal(dev17.baseline, oldLineBaseline)
    assert.equal(dev17.syncCommit, oldLineFirstSync)
    assert.equal(dev17.mainLine, "0.16")
    assert.equal(dev17.version, "0.17.91")

    const dev19 = computeInsidersState({
        packageVersion: "0.19.0",
        git: fakeGit({ merges, packageVersions, count: 20 }),
    })
    assert.equal(dev19.baseline, newLineBaseline)
    assert.equal(dev19.syncCommit, newLineFirstSync)
    assert.equal(dev19.mainLine, "0.18")
    assert.equal(dev19.version, "0.19.20")
})

test("history, baseline and sync-record failures are refused instead of guessing", () => {
    assert.throws(() => computeInsidersState({ packageVersion: "0.17.0", git: fakeGit({ shallow: true }) }), /Shallow clone/)
    assert.throws(() => computeInsidersState({ packageVersion: "0.17.0", git: fakeGit({ merges: [] }) }), /No main/)
    assert.throws(
        () =>
            resolveSyncBaseline({
                git: fakeGit({ merges: syncMerge("sync: bring main fffffffff into dev") }),
            }),
        /second parent/,
    )
    assert.throws(() => computeInsidersState({ packageVersion: "0.18.0", git: fakeGit({ merges: syncMerge() }) }), /odd-minor/)
})

test("packaging channels select current notes for pre-release and Insiders, frozen notes for production", () => {
    const production = resolvePackagingChannel({
        requestedChannel: "auto",
        packageVersion: "0.16.0",
        git: fakeGit({ branch: "main", tags: ["v0.16.0"] }),
    })
    assert.deepEqual(
        { channel: production.channel, version: production.version, section: production.changelogSection },
        { channel: "production", version: "0.16.0", section: "0.16.0" },
    )

    const preRelease = resolvePackagingChannel({
        requestedChannel: "auto",
        packageVersion: "0.17.0",
        git: fakeGit({ branch: "dev", tags: ["dev-v0.17.0"] }),
    })
    assert.deepEqual(
        { channel: preRelease.channel, version: preRelease.version, section: preRelease.changelogSection },
        { channel: "pre-release", version: "0.17.0", section: "current" },
    )

    const insiders = resolvePackagingChannel({
        requestedChannel: "auto",
        packageVersion: "0.17.0",
        git: fakeGit({ branch: "dev", tags: ["insiders-v0.17.9"], merges: syncMerge(), count: 9 }),
    })
    assert.equal(insiders.channel, "insiders")
    assert.equal(insiders.version, "0.17.9")
    assert.equal(insiders.tag, "insiders-v0.17.9")
    assert.equal(insiders.changelogSection, "current")

    assert.throws(
        () =>
            resolvePackagingChannel({
                requestedChannel: "auto",
                packageVersion: "0.17.0",
                git: fakeGit({ branch: "dev", tags: ["insiders-v0.17.88"], merges: syncMerge(), count: 9 }),
            }),
        /commit-count version/,
    )
    assert.throws(
        () =>
            resolvePackagingChannel({
                requestedChannel: "auto",
                packageVersion: "0.17.0",
                git: fakeGit({ branch: "main", tags: ["v0.17.0"] }),
            }),
        /odd minor/,
    )
    assert.throws(
        () =>
            resolvePackagingChannel({
                requestedChannel: "auto",
                packageVersion: "0.17.0",
                git: fakeGit({ branch: "dev", tags: ["v0.17.0"], merges: syncMerge(), count: 9 }),
            }),
        /must live on main/,
    )
    assert.throws(
        () =>
            resolvePackagingChannel({
                requestedChannel: "auto",
                packageVersion: "0.17.0",
                git: fakeGit({ branch: "dev", tags: ["dev-v0.17.0", "insiders-v0.17.9"], merges: syncMerge(), count: 9 }),
            }),
        /multiple public release tags/,
    )
})

test("local dev packages keep the checkout hash independently of distribution tags", () => {
    for (const tags of [[], ["insiders-v0.17.9"], ["dev-v0.17.0"]]) {
        const git = fakeGit({ tags })
        assert.deepEqual(resolveDevPackage({ packageVersion: "0.17.0", git }), {
            version: "0.17.0-aaaaaaaaa",
            changelogSection: "current",
            documentationRef: COMMIT,
        })
    }
})

for (const [shortHash, version] of [
    ["006231737", "0.17.0-d006231737"],
    ["0123456", "0.17.0-d0123456"],
    ["0000000000", "0.17.0-d0000000000"],
    ["123456789", "0.17.0-d123456789"],
    ["00623173a", "0.17.0-00623173a"],
    ["d12345678", "0.17.0-d12345678"],
]) {
    test(`local dev packages preserve short hash ${shortHash} in a valid prerelease identifier`, () => {
        const head = shortHash.padEnd(40, "a")
        const git = fakeGit({ head, shortLength: shortHash.length })
        assert.deepEqual(resolveDevPackage({ packageVersion: "0.17.0", git }), {
            version,
            changelogSection: "current",
            documentationRef: head,
        })
    })
}

test("local packaging preserves main and production versions and identifies untagged feature builds", () => {
    const build = (branch, tags) => resolveDevPackage({ packageVersion: "0.16.0", git: fakeGit({ branch, tags }) })
    assert.equal(build("main", []).version, "0.16.0")
    assert.equal(build("master", []).version, "0.16.0")
    assert.deepEqual(build(null, ["v0.16.0"]), {
        version: "0.16.0",
        changelogSection: "0.16.0",
        documentationRef: COMMIT,
    })
    assert.equal(build("feature/example", []).version, "0.16.0-aaaaaaaaa")
})

function fixture(version = "0.17.0", current = "Unreleased") {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dline-version-"))
    const write = (relativePath, contents) => {
        const absolute = path.join(root, relativePath)
        fs.mkdirSync(path.dirname(absolute), { recursive: true })
        fs.writeFileSync(absolute, contents)
    }
    write("package.json", `${JSON.stringify({ name: "fixture", version, private: true }, null, 4)}\n`)
    write(
        "package-lock.json",
        `${JSON.stringify({ name: "fixture", version, lockfileVersion: 3, packages: { "": { name: "fixture", version } } }, null, 4)}\n`,
    )
    const changelogHeading = current === "Unreleased" ? "## [Unreleased]" : `## [${current}]`
    write("CHANGELOG.md", `# Changelog\n\n${changelogHeading}\n\n### Fixed\n- 中文修复。\n`)
    write("docs/changelog/CHANGELOG_en.md", `# Changelog\n\n${changelogHeading}\n\n### Fixed\n- English fix.\n`)
    write("docs/changelog/history.zh-CN.md", "# 更新日志\n\n## [0.14.5]\n\n### Fixed\n- 旧修复。\n")
    write("docs/changelog/history.en.md", "# Changelog\n\n## [0.14.5]\n\n### Fixed\n- Old fix.\n")
    const whatsNewHeading = current === "Unreleased" ? "## Unreleased" : `## ${current}`
    write("docs/whats-new/WHATS_NEW.md", `# 新功能\n\n${whatsNewHeading}\n\n- **新功能**：中文说明。\n`)
    write("docs/whats-new/WHATS_NEW_en.md", `# What's New\n\n${whatsNewHeading}\n\n- **New feature**: English note.\n`)
    return root
}

function runCli(root, ...args) {
    return spawnSync(process.execPath, [scriptPath, ...args, "--root", root], { encoding: "utf8" })
}

function read(root, relativePath) {
    return fs.readFileSync(path.join(root, relativePath), "utf8")
}

function snapshot(root) {
    return Object.fromEntries(
        [
            "package.json",
            "package-lock.json",
            "CHANGELOG.md",
            "docs/changelog/CHANGELOG_en.md",
            "docs/changelog/history.zh-CN.md",
            "docs/changelog/history.en.md",
            "docs/whats-new/WHATS_NEW.md",
            "docs/whats-new/WHATS_NEW_en.md",
        ].map((relativePath) => [relativePath, read(root, relativePath)]),
    )
}

test("check validates package/lock, bilingual changelog and What's New consistency", () => {
    const root = fixture()
    try {
        const pass = runCli(root, "check")
        assert.equal(pass.status, 0, pass.stderr)
        assert.match(pass.stdout, /check passed/)
        assert.equal(runCli(root, "check", "--json").status, 0)

        fs.writeFileSync(
            path.join(root, "docs/whats-new/WHATS_NEW_en.md"),
            "# What's New\n\n## 0.18.0\n\n- **New feature**: English note.\n",
        )
        const heading = runCli(root, "check")
        assert.notEqual(heading.status, 0)
        assert.match(heading.stderr, /What's New top section/)

        fs.writeFileSync(
            path.join(root, "docs/whats-new/WHATS_NEW_en.md"),
            "# What's New\n\n## Unreleased\n\n- **New feature**: English note.\n",
        )
        const lock = JSON.parse(read(root, "package-lock.json"))
        lock.version = "0.16.0"
        fs.writeFileSync(path.join(root, "package-lock.json"), `${JSON.stringify(lock, null, 4)}\n`)
        const lockResult = runCli(root, "check")
        assert.notEqual(lockResult.status, 0)
        assert.match(lockResult.stderr, /package\.json is 0\.17\.0/)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test("release freezes Unreleased, updates What's New and package/lock atomically, and rejects conflicts", () => {
    const root = fixture()
    try {
        const before = snapshot(root)
        const conflict = runCli(root, "release", "--version", "0.18.0")
        assert.equal(conflict.status, 0, conflict.stderr)
        const after = snapshot(root)
        assert.match(after["CHANGELOG.md"], /^## \[0\.18\.0\]$/m)
        assert.match(after["docs/changelog/CHANGELOG_en.md"], /^## \[0\.18\.0\]$/m)
        assert.match(after["docs/whats-new/WHATS_NEW.md"], /^## 0\.18\.0$/m)
        assert.match(after["docs/whats-new/WHATS_NEW_en.md"], /^## 0\.18\.0$/m)
        assert.equal(JSON.parse(after["package.json"]).version, "0.18.0")
        assert.equal(JSON.parse(after["package-lock.json"]).version, "0.18.0")
        assert.equal(JSON.parse(after["package-lock.json"]).packages[""].version, "0.18.0")
        assert.equal(after["docs/changelog/history.en.md"], before["docs/changelog/history.en.md"])
        assert.equal(runCli(root, "check").status, 0)

        const frozen = runCli(root, "release", "--version", "0.20.0")
        assert.notEqual(frozen.status, 0)
        assert.match(frozen.stderr, /not 'Unreleased'/)
        const unchanged = snapshot(root)
        for (const key of Object.keys(before)) assert.equal(unchanged[key], after[key], key)
        assert.equal(fs.existsSync(path.join(root, "docs/changelog/.version-change-lock")), false)

        // Restoring only the changelogs leaves What's New frozen, so parity must fail before any write.
        fs.writeFileSync(path.join(root, "CHANGELOG.md"), before["CHANGELOG.md"])
        fs.writeFileSync(path.join(root, "docs/changelog/CHANGELOG_en.md"), before["docs/changelog/CHANGELOG_en.md"])
        const mismatched = runCli(root, "release", "--version", "0.20.0")
        assert.notEqual(mismatched.status, 0)
        assert.match(mismatched.stderr, /What's New top section/)
        assert.equal(read(root, "package.json"), after["package.json"])

        fs.writeFileSync(path.join(root, "docs/whats-new/WHATS_NEW.md"), before["docs/whats-new/WHATS_NEW.md"])
        fs.writeFileSync(path.join(root, "docs/whats-new/WHATS_NEW_en.md"), before["docs/whats-new/WHATS_NEW_en.md"])
        const rejected = runCli(root, "release", "--version", "0.17.0")
        assert.notEqual(rejected.status, 0)
        assert.match(rejected.stderr, /odd minor/)
        assert.equal(read(root, "CHANGELOG.md"), before["CHANGELOG.md"])
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test("release refuses stale temps and lock contention without touching files", () => {
    const root = fixture()
    try {
        const before = snapshot(root)
        fs.mkdirSync(path.join(root, "docs/changelog/.version-change-lock"), { recursive: true })
        const locked = runCli(root, "release", "--version", "0.18.0")
        assert.notEqual(locked.status, 0)
        assert.match(locked.stderr, /Another version writer holds/)
        fs.rmdirSync(path.join(root, "docs/changelog/.version-change-lock"))
        fs.writeFileSync(path.join(root, "package.json.version-change.tmp"), "stale")
        const temp = runCli(root, "release", "--version", "0.18.0")
        assert.notEqual(temp.status, 0)
        assert.match(temp.stderr, /Unknown temp/)
        for (const [key, value] of Object.entries(before)) assert.equal(read(root, key), value, key)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test("dev-next requires an explicit manual odd-minor version bump and archive never accepts Unreleased", () => {
    const root = fixture()
    try {
        const missing = runCli(root, "dev-next")
        assert.notEqual(missing.status, 0)
        assert.match(missing.stderr, /requires --version/)
        const even = runCli(root, "dev-next", "--version", "0.18.0")
        assert.notEqual(even.status, 0)
        assert.match(even.stderr, /even minor/)
        const lower = runCli(root, "dev-next", "--version", "0.15.0")
        assert.notEqual(lower.status, 0)
        const same = runCli(root, "dev-next", "--version", "0.17.0")
        assert.notEqual(same.status, 0)
        assert.equal(JSON.parse(read(root, "package.json")).version, "0.17.0")

        const dry = runCli(root, "dev-next", "--version", "0.19.0", "--dry-run", "--json")
        assert.equal(dry.status, 0, dry.stderr)
        assert.equal(JSON.parse(dry.stdout).action, "dry-run")
        assert.equal(JSON.parse(read(root, "package.json")).version, "0.17.0")

        const next = runCli(root, "dev-next", "--version", "0.19.0")
        assert.equal(next.status, 0, next.stderr)
        assert.equal(JSON.parse(read(root, "package.json")).version, "0.19.0")
        assert.equal(JSON.parse(read(root, "package-lock.json")).version, "0.19.0")
        assert.match(read(root, "CHANGELOG.md"), /^## \[Unreleased\]$/m)
        assert.equal(runCli(root, "check").status, 0)

        const archiveUnreleased = runCli(root, "archive", "--version", "Unreleased")
        assert.notEqual(archiveUnreleased.status, 0)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test("patch finalizes a prepared maintenance patch on main without touching history", () => {
    const root = fixture("0.18.0", "0.18.0")
    try {
        const archived = runCli(root, "archive", "--version", "0.18.0")
        assert.equal(archived.status, 0, archived.stderr)
        fs.writeFileSync(path.join(root, "CHANGELOG.md"), "# Changelog\n\n## [Unreleased]\n\n### Fixed\n- 中文补丁修复。\n")
        fs.writeFileSync(
            path.join(root, "docs/changelog/CHANGELOG_en.md"),
            "# Changelog\n\n## [Unreleased]\n\n### Fixed\n- English patch fix.\n",
        )
        fs.writeFileSync(
            path.join(root, "docs/whats-new/WHATS_NEW.md"),
            "# 新功能\n\n## Unreleased\n\n- **补丁修复**：中文补丁说明。\n\n## 0.18.0\n\n- **新功能**：中文说明。\n",
        )
        fs.writeFileSync(
            path.join(root, "docs/whats-new/WHATS_NEW_en.md"),
            "# What's New\n\n## Unreleased\n\n- **Patch fix**: English patch note.\n\n## 0.18.0\n\n- **New feature**: English note.\n",
        )

        const historyBefore = read(root, "docs/changelog/history.en.md")
        const result = runCli(root, "patch", "--version", "0.18.1")
        assert.equal(result.status, 0, result.stderr)
        assert.equal(JSON.parse(read(root, "package.json")).version, "0.18.1")
        assert.equal(JSON.parse(read(root, "package-lock.json")).version, "0.18.1")
        assert.match(read(root, "CHANGELOG.md"), /^## \[0\.18\.1\]$/m)
        assert.match(read(root, "docs/changelog/CHANGELOG_en.md"), /^## \[0\.18\.1\]$/m)
        assert.match(read(root, "docs/whats-new/WHATS_NEW.md"), /^## 0\.18\.1$/m)
        assert.match(read(root, "docs/whats-new/WHATS_NEW.md"), /^## 0\.18\.0$/m)
        assert.equal(read(root, "docs/changelog/history.en.md"), historyBefore)
        assert.equal(runCli(root, "check").status, 0)

        const wrong = runCli(root, "patch", "--version", "0.18.3")
        assert.notEqual(wrong.status, 0)
        assert.match(wrong.stderr, /next patch/)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})

test("archive prepends a frozen release to both histories and respects the shared version lock", () => {
    const root = fixture("0.18.0", "0.18.0")
    try {
        fs.mkdirSync(path.join(root, "docs/changelog/.version-change-lock"), { recursive: true })
        const locked = runCli(root, "archive", "--version", "0.18.0")
        assert.notEqual(locked.status, 0)
        assert.match(locked.stderr, /Another version writer holds/)
        fs.rmdirSync(path.join(root, "docs/changelog/.version-change-lock"))

        const result = runCli(root, "archive", "--version", "0.18.0")
        assert.equal(result.status, 0, result.stderr)
        const history = read(root, "docs/changelog/history.en.md")
        assert.match(history, /^## \[0\.18\.0\]$/m)
        assert.ok(history.indexOf("0.18.0") < history.indexOf("0.14.5"))
        assert.match(read(root, "CHANGELOG.md"), /^## \[0\.18\.0\]$/m)
        assert.equal(fs.existsSync(path.join(root, "docs/changelog/.version-change-lock")), false)
    } finally {
        fs.rmSync(root, { recursive: true, force: true })
    }
})
