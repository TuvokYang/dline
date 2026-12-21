import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"

const repoRoot = path.resolve(fileURLToPath(new URL("../../../../../", import.meta.url)))
const libraryRoot = path.join(repoRoot, "src/packages/architecture-verifier")
const verifier = path.join(libraryRoot, "dist/verify-diagrams.js")

function fixture(t) {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dline-architecture-integration-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const workstream = path.join(root, "WS-TEST")
    fs.mkdirSync(workstream, { recursive: true })
    fs.writeFileSync(
        path.join(workstream, "spec.md"),
        "# WS-TEST Fixture\n\nArchitecture-Mode: diagram-driven-v1\n\nArrow labels are normative: `hands`.\n",
    )
    fs.writeFileSync(
        path.join(workstream, "plan.md"),
        "# Plan\n\n| Task | Goal Contract | Depends On | Execution Mode | Integration |\n|---|---|---|---|---|\n",
    )
    return { root, workstream }
}

test("product package, CI and architecture tests do not depend on this Skill", () => {
    const packageJson = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"))
    assert.equal(Object.hasOwn(packageJson.scripts, "verify:architecture"), false)
    assert.equal(Object.hasOwn(packageJson.scripts, "test:architecture-verifier"), false)

    const workflow = fs.readFileSync(path.join(repoRoot, ".github/workflows/test.yml"), "utf8")
    assert.equal(workflow.includes("architecture-verifier"), false)
    assert.equal(workflow.includes("verify-architecture-diagrams"), false)

    // Neither the old scripts nor an extension activation hook is needed.
    assert.equal(fs.existsSync(path.join(repoRoot, "scripts/architecture/import-graph.mjs")), false)
})

test("the compiled library runs without Skills, Dline or target dependencies", (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "dline-architecture-library-"))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const copied = path.join(root, "verifier")
    fs.mkdirSync(copied)
    for (const part of ["package.json", "dist", "runtime"]) {
        fs.cpSync(path.join(libraryRoot, part), path.join(copied, part), { recursive: true })
    }
    const workstream = path.join(root, "memory/WS-COPY")
    fs.mkdirSync(workstream, { recursive: true })
    fs.writeFileSync(
        path.join(workstream, "spec.md"),
        "# WS-COPY Fixture\n\nArchitecture-Mode: diagram-driven-v1\n\nArrow labels are normative: `hands`.\n",
    )
    fs.writeFileSync(
        path.join(workstream, "plan.md"),
        "# Plan\n\n| Task | Goal Contract | Depends On | Execution Mode | Integration |\n|---|---|---|---|---|\n",
    )
    const copiedVerifier = path.join(copied, "dist/verify-diagrams.js")
    const result = spawnSync(process.execPath, [copiedVerifier, "--workstream", workstream, "--json"], {
        cwd: root,
        encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(fs.existsSync(path.join(root, "package.json")), false)
    assert.equal(fs.existsSync(path.join(root, "tsconfig.json")), false)
    assert.equal(report.coverage.complete, true)
    assert.equal(report.evidence.selfTest.status, "passed")
    assert.equal(report.counts.tooling, 0)
})

test("aggregate CLI accepts one explicit opt-in fixture without reading repository Memory", (t) => {
    const { root, workstream } = fixture(t)
    const result = spawnSync(process.execPath, [verifier, "--workstream", workstream, "--json", "--no-self-test"], {
        cwd: root,
        encoding: "utf8",
    })
    assert.equal(result.status, 0, result.stderr || result.stdout)
    const report = JSON.parse(result.stdout)
    assert.equal(report.exitCode, 0)
    assert.equal(report.workstream, workstream)
    assert.equal(report.counts.tooling, 0)
    assert.equal(report.counts.blocking, 0)
})
