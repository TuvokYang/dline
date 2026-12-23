import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import test from "node:test"
import { fileURLToPath } from "node:url"
import { runCli, verify } from "../../dist/index.js"

const driver = fileURLToPath(
    new URL("../../../../../.agents/skills/verify-architecture-diagrams/dist/verify.js", import.meta.url),
)

test("library and both compiled consumers agree without changing the caller's exit status", async (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "architecture-api-"))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    const before = process.exitCode
    const argv = ["--workstream", dir, "--json"]
    const invalid = await verify({ workstream: dir })
    assert.equal(invalid.exitCode, 2)
    assert.equal(invalid.verdict, "tooling_error")
    fs.writeFileSync(
        path.join(dir, "spec.md"),
        "# WS-001 Demo\n\nArchitecture-Mode: diagram-driven-v1\n\nArrow labels are normative: `calls`.\n",
    )
    fs.writeFileSync(
        path.join(dir, "plan.md"),
        "| Task | Goal Contract | Depends On | Execution Mode | Integration |\n|---|---|---|---|---|\n",
    )
    const result = await verify({ workstream: dir })
    assert.equal(result.evidence.selfTest.status, "passed")
    assert.equal(result.exitCode, 0)
    assert.equal(process.exitCode, before)
    const outputs = []
    assert.equal(await runCli(argv, (text) => outputs.push(JSON.parse(text))), 0)
    assert.deepEqual(outputs, [result])
    for (const file of [driver, fileURLToPath(new URL("../../dist/verify-diagrams.js", import.meta.url))]) {
        const child = spawnSync(process.execPath, [file, ...argv], { encoding: "utf8" })
        assert.equal(child.status, 0, child.stderr || child.stdout)
        assert.deepEqual(JSON.parse(child.stdout), result)
    }
})
