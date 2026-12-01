import { expect } from "chai"
import fs from "fs/promises"
import os from "os"
import path from "path"
import { RuleSourceCache } from "../RuleSourceCache"
import { getRuleFilesTotalContentWithMetadata } from "../rule-helpers"

/** Counting reader over a mutable body map, so assertions describe reads instead of timing. */
function createCountingCache() {
    const bodies = new Map<string, string>()
    const reads: string[] = []
    const cache = new RuleSourceCache({
        readFile: async (absolutePath) => {
            reads.push(absolutePath)
            const body = bodies.get(absolutePath)
            if (body === undefined) throw new Error(`ENOENT: ${absolutePath}`)
            return body
        },
    })
    return { bodies, reads, cache }
}

describe("rule loading with paths frontmatter", () => {
    it("filters rules by evaluationContext.paths", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-rules-test-"))
        try {
            const rulesDir = path.join(tmp, ".clinerules")
            await fs.mkdir(rulesDir, { recursive: true })
            await fs.writeFile(path.join(rulesDir, "universal.md"), "Always on")
            await fs.writeFile(path.join(rulesDir, "scoped.md"), `---\npaths:\n  - "src/**"\n---\n\nOnly for src`)

            const files = ["universal.md", "scoped.md"]
            const toggles: Record<string, boolean> = {
                [path.join(rulesDir, "universal.md")]: true,
                [path.join(rulesDir, "scoped.md")]: true,
            }

            const res1 = await getRuleFilesTotalContentWithMetadata(files, rulesDir, toggles, {
                evaluationContext: { paths: ["src/index.ts"] },
            })
            expect(res1.content).to.contain("universal.md")
            expect(res1.content).to.contain("scoped.md")
            expect(res1.content).to.not.contain("paths:")
            expect(res1.activatedConditionalRules.map((r) => r.name)).to.include("global:scoped.md")

            const res2 = await getRuleFilesTotalContentWithMetadata(files, rulesDir, toggles, {
                evaluationContext: { paths: ["docs/readme.md"] },
            })
            expect(res2.content).to.contain("universal.md")
            expect(res2.content).to.not.contain("scoped.md")
        } finally {
            await fs.rm(tmp, { recursive: true, force: true })
        }
    })

    it("treats invalid YAML frontmatter as fail-open and preserves the raw frontmatter for the LLM", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-rules-test-"))
        try {
            const rulesDir = path.join(tmp, ".clinerules")
            await fs.mkdir(rulesDir, { recursive: true })
            // Intentionally invalid YAML (unquoted '*' is a YAML alias indicator)
            await fs.writeFile(
                path.join(rulesDir, "invalid.md"),
                `---\npaths: *\n---\n\nInvalid YAML, but should still be included`,
            )

            const files = ["invalid.md"]
            const toggles: Record<string, boolean> = {
                [path.join(rulesDir, "invalid.md")]: true,
            }

            const res = await getRuleFilesTotalContentWithMetadata(files, rulesDir, toggles, {
                evaluationContext: { paths: ["src/index.ts"] },
            })

            // Fail-open: included even though frontmatter cannot be parsed.
            expect(res.content).to.contain("invalid.md")
            // Preserve raw frontmatter fence/content for the LLM.
            expect(res.content).to.contain("---")
            expect(res.content).to.contain("paths:")
        } finally {
            await fs.rm(tmp, { recursive: true, force: true })
        }
    })

    it("treats paths: [] as match-nothing (fail-closed)", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-rules-test-"))
        try {
            const rulesDir = path.join(tmp, ".clinerules")
            await fs.mkdir(rulesDir, { recursive: true })
            await fs.writeFile(path.join(rulesDir, "scoped-empty.md"), `---\npaths: []\n---\n\nShould never activate`)

            const files = ["scoped-empty.md"]
            const toggles: Record<string, boolean> = {
                [path.join(rulesDir, "scoped-empty.md")]: true,
            }

            const res = await getRuleFilesTotalContentWithMetadata(files, rulesDir, toggles, {
                evaluationContext: { paths: ["src/index.ts"] },
            })

            expect(res.content).to.not.contain("scoped-empty.md")
        } finally {
            await fs.rm(tmp, { recursive: true, force: true })
        }
    })

    it("reuses cached rule bytes when the sources did not change", async () => {
        const basePath = path.resolve("/workspace")
        const files = ["one.md", "two.md"]
        const paths = files.map((file) => path.join(basePath, file))
        const { bodies, reads, cache } = createCountingCache()
        bodies.set(paths[0], "First rule")
        bodies.set(paths[1], "Second rule")
        const toggles: Record<string, boolean> = { [paths[0]]: true, [paths[1]]: true }

        const first = await getRuleFilesTotalContentWithMetadata(files, basePath, toggles, {
            evaluationContext: { paths: ["src/index.ts"] },
            ruleSourceCache: cache,
        })
        const firstReadCount = reads.length
        const second = await getRuleFilesTotalContentWithMetadata(files, basePath, toggles, {
            evaluationContext: { paths: ["src/index.ts"] },
            ruleSourceCache: cache,
        })

        expect(firstReadCount).to.equal(2)
        expect(reads).to.have.length(2)
        expect(second.content).to.equal(first.content)
    })

    it("re-reads only the invalidated rule after a change event", async () => {
        const basePath = path.resolve("/workspace")
        const files = ["one.md", "two.md"]
        const paths = files.map((file) => path.join(basePath, file))
        const { bodies, reads, cache } = createCountingCache()
        bodies.set(paths[0], "First rule")
        bodies.set(paths[1], "Second rule")
        const toggles: Record<string, boolean> = { [paths[0]]: true, [paths[1]]: true }

        await getRuleFilesTotalContentWithMetadata(files, basePath, toggles, { ruleSourceCache: cache })
        reads.length = 0

        bodies.set(paths[0], "First rule v2")
        cache.invalidatePath(paths[0])
        const result = await getRuleFilesTotalContentWithMetadata(files, basePath, toggles, { ruleSourceCache: cache })

        expect(reads).to.deep.equal([paths[0]])
        expect(result.content).to.contain("First rule v2")
        expect(result.content).to.contain("Second rule")
    })

    it("does not read a disabled rule at all", async () => {
        const basePath = path.resolve("/workspace")
        const files = ["disabled.md"]
        const rulePath = path.join(basePath, "disabled.md")
        const { bodies, reads, cache } = createCountingCache()
        bodies.set(rulePath, "Should not load")

        const result = await getRuleFilesTotalContentWithMetadata(
            files,
            basePath,
            { [rulePath]: false },
            {
                ruleSourceCache: cache,
            },
        )

        expect(reads).to.deep.equal([])
        expect(result.content).to.equal("")
    })

    it("still applies per-request conditions from cached frontmatter", async () => {
        const basePath = path.resolve("/workspace")
        const files = ["scoped.md"]
        const rulePath = path.join(basePath, "scoped.md")
        const { bodies, reads, cache } = createCountingCache()
        bodies.set(rulePath, '---\npaths:\n  - "src/**"\n---\n\nOnly for src')

        const inside = await getRuleFilesTotalContentWithMetadata(
            files,
            basePath,
            {},
            {
                evaluationContext: { paths: ["src/index.ts"] },
                ruleSourceCache: cache,
            },
        )
        const outside = await getRuleFilesTotalContentWithMetadata(
            files,
            basePath,
            {},
            {
                evaluationContext: { paths: ["docs/readme.md"] },
                ruleSourceCache: cache,
            },
        )

        expect(inside.content).to.contain("Only for src")
        expect(outside.content).to.not.contain("Only for src")
        // Dynamic conditions reuse one cached read rather than re-reading per request.
        expect(reads).to.have.length(1)
    })

    it("keeps activatedConditionalRules order stable (matches input file order)", async () => {
        const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "cline-rules-test-"))
        try {
            const rulesDir = path.join(tmp, ".clinerules")
            await fs.mkdir(rulesDir, { recursive: true })
            await fs.writeFile(path.join(rulesDir, "a.md"), `---\npaths:\n  - "src/**"\n---\n\nA`)
            await fs.writeFile(path.join(rulesDir, "b.md"), `---\npaths:\n  - "src/**"\n---\n\nB`)
            await fs.writeFile(path.join(rulesDir, "c.md"), `---\npaths:\n  - "src/**"\n---\n\nC`)

            const files = ["a.md", "b.md", "c.md"]
            const toggles: Record<string, boolean> = {
                [path.join(rulesDir, "a.md")]: true,
                [path.join(rulesDir, "b.md")]: true,
                [path.join(rulesDir, "c.md")]: true,
            }

            const res = await getRuleFilesTotalContentWithMetadata(files, rulesDir, toggles, {
                evaluationContext: { paths: ["src/index.ts"] },
            })

            expect(res.activatedConditionalRules.map((r) => r.name)).to.deep.equal(files.map((f) => `global:${f}`))
        } finally {
            await fs.rm(tmp, { recursive: true, force: true })
        }
    })
})
