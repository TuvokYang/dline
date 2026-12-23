import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import test from "node:test"
import yaml from "js-yaml"
import { targets, verify } from "../../src/native/notifier/artifacts.mjs"

function jobs(name) {
    const file = new URL(`../../.github/workflows/${name}.yml`, import.meta.url)
    return yaml.load(readFileSync(file, "utf8")).jobs
}

test("both registries wait for one native matrix under each existing source gate", () => {
    const gates = { test: "checks", "test-main": "verify-checks", "publish-vscode-marketplace": "validate" }
    for (const [name, gate] of Object.entries(gates)) {
        const pipeline = jobs(name)
        assert.equal(pipeline.notifier.uses, "./.github/workflows/notifier.yml")
        assert.equal(pipeline.notifier.needs, gate)
        for (const id of ["package", "package-marketplace"]) {
            assert.deepEqual(pipeline[id].needs, [gate, "notifier"])
            assert.equal(pipeline[id].uses, "./.github/workflows/package.yml")
        }
    }
    const matrix = jobs("notifier").native.strategy.matrix.include
    assert.deepEqual(matrix.map(({ target }) => target).sort(), [...targets].sort())
    for (const id of ["package-ci", "package-release"]) {
        const steps = jobs("package")[id].steps
        const index = steps.findIndex((step) => step.env?.DLINE_NOTIFIER_PREBUILT === "1")
        const download = steps.findIndex((step) => step.uses?.startsWith("actions/download-artifact@"))
        assert.ok(download >= 0 && download < index)
        assert.equal(steps[download].with.path, "dist/notifier")
        assert.equal(steps[download].with.pattern, "notifier-${{ steps.package.outputs.commit_sha }}-*")
    }
})

test("rejects foreign architectures, stale commits and modified bytes in every native format", () => {
    const cases = [
        ["win32", 0x8664, 0xaa64],
        ["darwin", 0x01000007, 0x0100000c],
        ["linux", 62, 183],
    ]
    const commit = "a".repeat(40)
    for (const [platform, intel, arm] of cases) {
        for (const [arch, cpu] of [
            ["x64", intel],
            ["arm64", arm],
        ]) {
            const bytes = Buffer.alloc(128)
            if (platform === "win32") {
                bytes.write("MZ")
                bytes.writeUInt32LE(80, 60)
                bytes.write("PE", 80)
                bytes.writeUInt16LE(cpu, 84)
            } else if (platform === "darwin") {
                bytes.writeUInt32LE(0xfeedfacf)
                bytes.writeUInt32LE(cpu, 4)
            } else {
                bytes.set([0x7f, 69, 76, 70, 2, 1])
                bytes.writeUInt16LE(cpu, 18)
            }
            const target = `${platform}-${arch}`
            const proof = { target, commit, sha256: createHash("sha256").update(bytes).digest("hex") }
            verify(target, bytes, proof, commit)
            const other = `${platform}-${arch === "x64" ? "arm64" : "x64"}`
            assert.throws(() => verify(other, bytes, { ...proof, target: other }, commit), /architecture/)
            assert.throws(() => verify(target, bytes, proof, "b".repeat(40)), /mismatch/)
            bytes[127] = 1
            assert.throws(() => verify(target, bytes, proof, commit), /mismatch/)
        }
    }
})
