import { expect } from "chai"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { getLocalClineRules } from "../agent-rules"
import { getLocalAgentsRules, getLocalWindsurfRules } from "../external-rules"
import { getRuleSourceCache, RuleSourceCache } from "../RuleSourceCache"
import { createRuleFile, deleteRuleFile, scanRuleToggles } from "../rule-helpers"

/** Real directories: directory membership is the fact under test, not a fixture map. */
async function makeRulesDirectory(prefix: string): Promise<string> {
    return fs.mkdtemp(path.join(os.tmpdir(), prefix))
}

describe("RuleSourceCache directory listings", () => {
    let roots: string[] = []

    beforeEach(() => {
        getRuleSourceCache().disposeAll()
    })

    afterEach(async () => {
        getRuleSourceCache().disposeAll()
        for (const root of roots) await fs.rm(root, { recursive: true, force: true })
        roots = []
    })

    async function rulesDirectory(prefix: string, files: Record<string, string> = {}): Promise<string> {
        const root = await makeRulesDirectory(prefix)
        roots.push(root)
        for (const [name, body] of Object.entries(files)) {
            const target = path.join(root, name)
            await fs.mkdir(path.dirname(target), { recursive: true })
            await fs.writeFile(target, body, "utf8")
        }
        return root
    }

    it("enumerates a directory once and answers later requests from the listing", async () => {
        const root = await rulesDirectory("rule-listing-", { "a.md": "A", "b.md": "B" })
        const cache = new RuleSourceCache()

        const first = await cache.readDirectoryListing({ directoryPath: root })
        const second = await cache.readDirectoryListing({ directoryPath: root })

        expect(first.files).to.have.length(2)
        expect(second.files).to.deep.equal(first.files)
        expect(cache.getMetrics()).to.include({ listingReads: 1, listingHits: 1 })
    })

    it("filters by extension with the same grammar as the scan helpers", async () => {
        const root = await rulesDirectory("rule-listing-ext-", { "keep.mdc": "K", "skip.md": "S" })
        const cache = new RuleSourceCache()

        const listing = await cache.readDirectoryListing({ directoryPath: root, allowedFileExtension: ".mdc" })

        expect(listing.files).to.deep.equal([path.join(root, "keep.mdc")])
    })

    it("treats extension and exclusions as part of one directory's identity", async () => {
        const root = await rulesDirectory("rule-listing-key-", { "keep.mdc": "K", "skip.md": "S" })
        const cache = new RuleSourceCache()

        const anyExtension = await cache.readDirectoryListing({ directoryPath: root })
        const mdcOnly = await cache.readDirectoryListing({ directoryPath: root, allowedFileExtension: ".mdc" })

        expect(anyExtension.files).to.have.length(2)
        expect(mdcOnly.files).to.have.length(1)
    })

    it("shares one enumeration across concurrent callers", async () => {
        const root = await rulesDirectory("rule-listing-concurrent-", { "a.md": "A" })
        const cache = new RuleSourceCache()

        const results = await Promise.all([
            cache.readDirectoryListing({ directoryPath: root }),
            cache.readDirectoryListing({ directoryPath: root }),
            cache.readDirectoryListing({ directoryPath: root }),
        ])

        expect(new Set(results.map((listing) => listing.files.length))).to.deep.equal(new Set([1]))
        expect(cache.getMetrics().listingReads).to.equal(1)
    })

    it("re-enumerates after a created file invalidates the directory listing", async () => {
        const root = await rulesDirectory("rule-listing-add-", { "a.md": "A" })
        const cache = new RuleSourceCache()

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(1)
        const created = path.join(root, "b.md")
        await fs.writeFile(created, "B", "utf8")
        // The watcher reports `add` for a path the cache never held a snapshot for.
        expect(cache.invalidatePath(created)).to.equal(true)

        const refreshed = await cache.readDirectoryListing({ directoryPath: root })
        expect(refreshed.files).to.have.length(2)
        expect(cache.getMetrics().listingReads).to.equal(2)
    })

    it("re-enumerates after an unlinked file invalidates the directory listing", async () => {
        const root = await rulesDirectory("rule-listing-unlink-", { "a.md": "A", "b.md": "B" })
        const cache = new RuleSourceCache()

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(2)
        const removed = path.join(root, "b.md")
        await fs.rm(removed, { force: true })
        cache.invalidatePath(removed)

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(1)
    })

    it("drops an ancestor listing when a subtree event arrives", async () => {
        const root = await rulesDirectory("rule-listing-nested-", { "nested/deep.md": "D" })
        const cache = new RuleSourceCache()

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(1)
        // A rename or delete of the subtree names the directory, not the files inside it.
        cache.invalidateDirectory(path.join(root, "nested"))

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(1)
        expect(cache.getMetrics().listingReads).to.equal(2)
    })

    it("drops the listing when a change report names the directory itself", async () => {
        const root = await rulesDirectory("rule-listing-change-", { "a.md": "A" })
        const cache = new RuleSourceCache()

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(1)
        await fs.writeFile(path.join(root, "b.md"), "B", "utf8")
        // `addDir` arrives on the `add` channel, so callers cannot tell file from directory.
        cache.invalidateChange(root)

        expect((await cache.readDirectoryListing({ directoryPath: root })).files).to.have.length(2)
    })

    it("propagates a failed enumeration and does not cache it", async () => {
        const root = await rulesDirectory("rule-listing-missing-")
        const cache = new RuleSourceCache()
        const missing = path.join(root, "not-a-directory")

        let failure: unknown
        try {
            await cache.readDirectoryListing({ directoryPath: missing })
        } catch (caught) {
            failure = caught
        }
        expect(failure).to.be.instanceOf(Error)
        expect(cache.getMetrics().listings).to.equal(0)
    })

    it("clears every listing on dispose", async () => {
        const root = await rulesDirectory("rule-listing-dispose-", { "a.md": "A" })
        const cache = new RuleSourceCache()

        await cache.readDirectoryListing({ directoryPath: root })
        cache.disposeAll()

        expect(cache.getMetrics().listings).to.equal(0)
        expect(cache.getMetrics().listingReads).to.equal(0)
        // A disposed cache has to enumerate again: the previous listing is gone.
        await cache.readDirectoryListing({ directoryPath: root })
        expect(cache.getMetrics().listingReads).to.equal(1)
    })
})

describe("rule discovery reuses the shared listing", () => {
    let roots: string[] = []

    beforeEach(() => {
        getRuleSourceCache().disposeAll()
    })

    afterEach(async () => {
        getRuleSourceCache().disposeAll()
        for (const root of roots) await fs.rm(root, { recursive: true, force: true })
        roots = []
    })

    it("scans a rule directory once across repeated toggle discovery", async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "rule-toggle-reuse-"))
        roots.push(root)
        await fs.writeFile(path.join(root, "a.md"), "A", "utf8")
        await fs.writeFile(path.join(root, "b.md"), "B", "utf8")

        const first = await scanRuleToggles(root, {})
        const second = await scanRuleToggles(root, {})

        expect(first.complete).to.equal(true)
        expect(Object.keys(first.toggles)).to.have.length(2)
        expect(second.toggles).to.deep.equal(first.toggles)
        expect(getRuleSourceCache().getMetrics().listingReads).to.equal(1)
    })

    it("re-scans after a rule file is created", async () => {
        const root = await fs.mkdtemp(path.join(os.tmpdir(), "rule-toggle-add-"))
        roots.push(root)
        await fs.writeFile(path.join(root, "a.md"), "A", "utf8")

        expect(Object.keys((await scanRuleToggles(root, {})).toggles)).to.have.length(1)
        const created = path.join(root, "b.md")
        await fs.writeFile(created, "B", "utf8")
        getRuleSourceCache().invalidateChange(created)

        expect(Object.keys((await scanRuleToggles(root, {})).toggles)).to.have.length(2)
        expect(getRuleSourceCache().getMetrics().listingReads).to.equal(2)
    })

    it("reuses the shared directory listing across getLocalClineRules calls", async () => {
        const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "local-cline-rules-cache-"))
        roots.push(workspace)
        const rulesDir = path.join(workspace, ".agents", "rules")
        await fs.mkdir(rulesDir, { recursive: true })
        const ruleFile = path.join(rulesDir, "style.md")
        await fs.writeFile(ruleFile, "Keep functions small.", "utf8")

        const toggles = { [ruleFile]: true }
        const first = await getLocalClineRules(workspace, toggles, "ws")
        const second = await getLocalClineRules(workspace, toggles, "ws")

        expect(first.instructions).to.equal(second.instructions)
        expect(first.instructions).to.contain("Keep functions small.")
        expect(getRuleSourceCache().getMetrics().listingReads).to.equal(1)
        expect(getRuleSourceCache().getMetrics().reads).to.equal(1)
    })

    it("invalidates cached rule listings immediately on createRuleFile and deleteRuleFile", async () => {
        const workspace = await fs.mkdtemp(path.join(os.tmpdir(), "rule-crud-cache-"))
        roots.push(workspace)
        const rulesDir = path.join(workspace, ".agents", "rules")
        await fs.mkdir(rulesDir, { recursive: true })
        const initialFile = path.join(rulesDir, "existing.md")
        await fs.writeFile(initialFile, "Initial", "utf8")

        expect(Object.keys((await scanRuleToggles(rulesDir, {})).toggles)).to.have.length(1)

        const created = await createRuleFile(false, "added.md", workspace, "cline")
        expect(created.fileExists).to.equal(false)
        if (!created.filePath) throw new Error("expected createRuleFile to return a file path")
        expect(Object.keys((await scanRuleToggles(rulesDir, {})).toggles)).to.have.length(2)

        const stubController = {
            stateManager: {
                mutateScopedCapabilityToggles: async () => ({}),
            },
        } as unknown as Parameters<typeof deleteRuleFile>[0]
        const deleted = await deleteRuleFile(stubController, created.filePath, false, "cline")
        expect(deleted.success).to.equal(true)
        expect(Object.keys((await scanRuleToggles(rulesDir, {})).toggles)).to.have.length(1)
    })
})

describe("editor rule sources read through the shared cache", () => {
    let root: string

    beforeEach(async () => {
        getRuleSourceCache().disposeAll()
        root = await fs.mkdtemp(path.join(os.tmpdir(), "editor-rule-cache-"))
    })

    afterEach(async () => {
        getRuleSourceCache().disposeAll()
        await fs.rm(root, { recursive: true, force: true })
    })

    it("does not re-read an unchanged .windsurfrules file", async () => {
        const file = path.join(root, ".windsurfrules")
        await fs.writeFile(file, "windsurf body", "utf8")
        // A single-file source is only read when its toggle says so.
        const toggles = { [file]: true }

        const first = await getLocalWindsurfRules(root, toggles, "ws")
        const second = await getLocalWindsurfRules(root, toggles, "ws")

        expect(first).to.equal(second)
        expect(first).to.contain("windsurf body")
        expect(getRuleSourceCache().getMetrics().reads).to.equal(1)
    })

    it("does not re-read an unchanged AGENTS.md file", async () => {
        await fs.writeFile(path.join(root, "AGENTS.md"), "agents body", "utf8")

        const first = await getLocalAgentsRules(root, {}, "ws")
        const second = await getLocalAgentsRules(root, {}, "ws")

        expect(first).to.equal(second)
        expect(first).to.contain("agents body")
        expect(getRuleSourceCache().getMetrics().reads).to.equal(1)
    })

    it("re-reads the file after the watcher reports a change", async () => {
        const file = path.join(root, "AGENTS.md")
        await fs.writeFile(file, "v1 body", "utf8")
        expect(await getLocalAgentsRules(root, {}, "ws")).to.contain("v1 body")

        await fs.writeFile(file, "v2 body", "utf8")
        getRuleSourceCache().invalidateChange(file)

        expect(await getLocalAgentsRules(root, {}, "ws")).to.contain("v2 body")
        expect(getRuleSourceCache().getMetrics().reads).to.equal(2)
    })

    it("still reads nothing when the rule is toggled off", async () => {
        const file = path.join(root, "AGENTS.md")
        await fs.writeFile(file, "agents body", "utf8")

        expect(await getLocalAgentsRules(root, { [file]: false }, "ws")).to.equal(undefined)
        expect(getRuleSourceCache().getMetrics().reads).to.equal(0)
    })
})
