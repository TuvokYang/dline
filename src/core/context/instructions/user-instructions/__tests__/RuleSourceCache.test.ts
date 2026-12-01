import { expect } from "chai"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { RuleSourceCache } from "../RuleSourceCache"

/** Deterministic, counting reader so assertions describe reads, not wall-clock work. */
function createReader(bodies: Map<string, string>) {
    const reads: string[] = []
    const readFile = async (absolutePath: string) => {
        reads.push(absolutePath)
        const body = bodies.get(absolutePath)
        if (body === undefined) throw Object.assign(new Error(`ENOENT: ${absolutePath}`), { code: "ENOENT" })
        return body
    }
    return { readFile, reads }
}

describe("RuleSourceCache", () => {
    it("reads a file once and serves later requests without touching the file again", async () => {
        const file = path.resolve("/rules", "a.md")
        const reader = createReader(new Map([[file, "Always on"]]))
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        const first = await cache.readRuleFile(file)
        const second = await cache.readRuleFile(file)

        expect(first.raw).to.equal("Always on")
        expect(second).to.equal(first)
        expect(reader.reads).to.deep.equal([file])
        expect(cache.getMetrics().reads).to.equal(1)
        expect(cache.getMetrics().hits).to.equal(1)
    })

    it("resolves the same path with different separators to one entry", async () => {
        const file = path.resolve("/rules", "a.md")
        const reader = createReader(new Map([[file, "Always on"]]))
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        await cache.readRuleFile(file)
        await cache.readRuleFile(path.join(path.dirname(file), ".", path.basename(file)))

        expect(reader.reads).to.have.length(1)
    })

    it("re-reads only the invalidated file and keeps unrelated snapshots", async () => {
        const a = path.resolve("/rules", "a.md")
        const b = path.resolve("/rules", "b.md")
        const bodies = new Map([
            [a, "A"],
            [b, "B"],
        ])
        const reader = createReader(bodies)
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        await cache.readRuleFile(a)
        await cache.readRuleFile(b)
        reader.reads.length = 0

        bodies.set(a, "A2")
        expect(cache.invalidatePath(a)).to.equal(true)
        expect(await cache.readRuleFile(a)).to.include({ raw: "A2" })
        expect(await cache.readRuleFile(b)).to.include({ raw: "B" })

        expect(reader.reads).to.deep.equal([a])
    })

    it("forgets an unlinked file so its next read reflects reality instead of cached bytes", async () => {
        const file = path.resolve("/rules", "removed.md")
        const bodies = new Map([[file, "present"]])
        const reader = createReader(bodies)
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        await cache.readRuleFile(file)
        bodies.delete(file)
        cache.invalidatePath(file)

        let error: unknown
        try {
            await cache.readRuleFile(file)
        } catch (caught) {
            error = caught
        }
        expect(error).to.be.instanceOf(Error)
        expect(cache.getMetrics().files).to.equal(0)
    })

    it("propagates a read failure and never caches it as a successful snapshot", async () => {
        const file = path.resolve("/rules", "locked.md")
        const bodies = new Map([[file, "first"]])
        const reader = createReader(bodies)
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        await cache.readRuleFile(file)
        cache.invalidatePath(file)
        bodies.delete(file)

        let failure: unknown
        try {
            await cache.readRuleFile(file)
        } catch (caught) {
            failure = caught
        }
        expect(failure).to.be.instanceOf(Error)
        expect((failure as Error).message).to.match(/ENOENT/)

        // The failure left no entry behind, so a later readable file is read, not assumed.
        bodies.set(file, "recovered")
        expect(await cache.readRuleFile(file)).to.include({ raw: "recovered" })
    })

    it("shares one in-flight read across concurrent callers", async () => {
        const file = path.resolve("/rules", "shared.md")
        let resolveRead!: (value: string) => void
        const reads: string[] = []
        const cache = new RuleSourceCache({
            readFile: (absolutePath) => {
                reads.push(absolutePath)
                return new Promise<string>((resolve) => {
                    resolveRead = resolve
                })
            },
        })

        const first = cache.readRuleFile(file)
        const second = cache.readRuleFile(file)
        const third = cache.readRuleFile(file)
        await Promise.resolve()
        resolveRead("shared body")

        const results = await Promise.all([first, second, third])
        expect(reads).to.have.length(1)
        expect(new Set(results.map((snapshot) => snapshot.contentHash)).size).to.equal(1)
        expect(cache.getMetrics().hits).to.equal(2)
    })

    it("does not publish a snapshot that was invalidated while it was being read", async () => {
        const file = path.resolve("/rules", "racy.md")
        const bodies = new Map([[file, "old"]])
        let releaseFirstRead!: () => void
        let readCount = 0
        const cache = new RuleSourceCache({
            readFile: async (absolutePath) => {
                readCount += 1
                const body = bodies.get(absolutePath) ?? ""
                if (readCount === 1) {
                    await new Promise<void>((resolve) => {
                        releaseFirstRead = resolve
                    })
                    return body
                }
                return body
            },
        })

        const stale = cache.readRuleFile(file)
        await Promise.resolve()
        bodies.set(file, "new")
        cache.invalidatePath(file)
        releaseFirstRead()

        expect(await stale).to.include({ raw: "new" })
        expect(await cache.readRuleFile(file)).to.include({ raw: "new" })
        expect(readCount).to.equal(2)
    })

    it("drops a whole directory subtree without touching sibling directories", async () => {
        const root = path.resolve("/workspace/.agents/rules")
        const nested = path.join(root, "nested", "deep.md")
        const sibling = path.resolve("/workspace/.cursor/rules/style.mdc")
        const reader = createReader(
            new Map([
                [nested, "nested"],
                [sibling, "sibling"],
            ]),
        )
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        await cache.readRuleFile(nested)
        await cache.readRuleFile(sibling)
        expect(cache.invalidateDirectory(root)).to.equal(1)
        expect(cache.invalidateDirectory(root)).to.equal(0)

        reader.reads.length = 0
        await cache.readRuleFile(sibling)
        expect(reader.reads).to.deep.equal([])
    })

    it("bounds the number of retained snapshots", async () => {
        const files = ["a", "b", "c", "d"].map((name) => path.resolve("/rules", `${name}.md`))
        const reader = createReader(new Map(files.map((file) => [file, path.basename(file)])))
        const cache = new RuleSourceCache({ readFile: reader.readFile, maxEntries: 2 })

        for (const file of files) await cache.readRuleFile(file)

        expect(cache.getMetrics().files).to.be.at.most(2)
        expect(reader.reads).to.have.length(4)
    })

    it("clears every snapshot on dispose", async () => {
        const file = path.resolve("/rules", "a.md")
        const reader = createReader(new Map([[file, "A"]]))
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        await cache.readRuleFile(file)
        cache.disposeAll()

        expect(cache.getMetrics().files).to.equal(0)
        await cache.readRuleFile(file)
        expect(reader.reads).to.have.length(2)
    })

    it("parses frontmatter once and keeps the body for conditional evaluation", async () => {
        const file = path.resolve("/rules", "scoped.md")
        const reader = createReader(new Map([[file, '---\npaths:\n  - "src/**"\n---\n\nOnly for src']]))
        const cache = new RuleSourceCache({ readFile: reader.readFile })

        const snapshot = await cache.readRuleFile(file)

        expect(snapshot.hadFrontmatter).to.equal(true)
        expect(snapshot.frontmatter).to.deep.equal({ paths: ["src/**"] })
        expect(snapshot.body.trim()).to.equal("Only for src")
        expect(snapshot.contentHash).to.match(/^sha256:/)
    })

    it("preserves invalid YAML as a parse error so callers keep fail-open behavior", async () => {
        const file = path.resolve("/rules", "invalid.md")
        const raw = "---\npaths: *\n---\n\nInvalid YAML"
        const cache = new RuleSourceCache({ readFile: createReader(new Map([[file, raw]])).readFile })

        const snapshot = await cache.readRuleFile(file)

        expect(snapshot.hadFrontmatter).to.equal(true)
        expect(snapshot.parseError).to.be.a("string")
        expect(snapshot.raw).to.equal(raw)
    })
})

describe("RuleSourceCache on a real directory", () => {
    it("stops reading files that did not change", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "rule-source-cache-"))
        const cache = new RuleSourceCache()
        try {
            const file = path.join(tmp, "rule.md")
            await fs.writeFile(file, "content", "utf8")

            await cache.readRuleFile(file)
            await cache.readRuleFile(file)

            expect(cache.getMetrics()).to.include({ files: 1, reads: 1 })
        } finally {
            await fs.rm(tmp, { recursive: true, force: true })
        }
    })
})
