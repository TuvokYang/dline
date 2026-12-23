import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const root = resolve(import.meta.dirname, "../../..")
const folder = join(root, "dist/notifier")
const worker = "src/native/notifier/worker.cjs"
const machines = {
    "win32-x64": ["pe", 0x8664],
    "win32-arm64": ["pe", 0xaa64],
    "linux-x64": ["elf", 62],
    "linux-arm64": ["elf", 183],
    "darwin-x64": ["mach", 0x01000007],
    "darwin-arm64": ["mach", 0x0100000c],
}
export const targets = Object.keys(machines)

function machine(bytes) {
    if (bytes.readUInt16LE() === 0x5a4d) {
        const offset = bytes.readUInt32LE(60)
        if (bytes.readUInt32LE(offset) === 0x4550) return ["pe", bytes.readUInt16LE(offset + 4)]
    }
    if (bytes.readUInt32BE() === 0x7f454c46 && bytes[4] === 2 && bytes[5] === 1) return ["elf", bytes.readUInt16LE(18)]
    if (bytes.readUInt32LE() === 0xfeedfacf) return ["mach", bytes.readUInt32LE(4)]
    throw new Error("Unrecognized native binary")
}

function revision() {
    return execFileSync("git", ["rev-parse", "HEAD"], { cwd: root, encoding: "utf8" }).trim()
}

function digest(bytes) {
    return createHash("sha256").update(bytes).digest("hex")
}

export function verify(target, bytes, proof, commit) {
    const [format, cpu] = machine(bytes)
    if (machines[target]?.[0] !== format || machines[target][1] !== cpu) throw new Error(`Wrong architecture: ${target}`)
    if (proof.target !== target || proof.commit !== commit || proof.sha256 !== digest(bytes)) {
        throw new Error(`Notifier artifact mismatch: ${target}`)
    }
}

function record() {
    const target = `${process.platform}-${process.arch}`
    const bytes = readFileSync(join(folder, target, "notifier.node"))
    const proof = { commit: revision(), target, sha256: digest(bytes) }
    verify(target, bytes, proof, proof.commit)
    writeFileSync(join(folder, target, "proof.json"), `${JSON.stringify(proof)}\n`)
}

export function verifyAll(archive) {
    const commit = revision()
    const unpack = (name) => execFileSync("unzip", ["-p", archive, `extension/${name}`], { maxBuffer: 16 * 1024 * 1024 })
    for (const target of targets) {
        const proof = JSON.parse(readFileSync(join(folder, target, "proof.json"), "utf8"))
        const path = `dist/notifier/${target}/notifier.node`
        verify(target, archive ? unpack(path) : readFileSync(join(root, path)), proof, commit)
    }
    if (!archive) return
    if (!unpack(worker).equals(readFileSync(join(root, worker)))) throw new Error("Wrong notification worker in VSIX")
    const files = execFileSync("unzip", ["-Z1", archive], { encoding: "utf8" }).trim().split("\n")
    if (files.some((name) => name.startsWith("extension/assets/notifications/"))) throw new Error("Obsolete notification assets")
    const binaries = files.filter((name) => name.startsWith("extension/dist/notifier/") && !name.endsWith("/"))
    if (binaries.length !== targets.length) throw new Error("Unexpected native notification assets")
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [, , action, archive] = process.argv
    if (action === "record") record()
    else if (action === "inspect" && archive) verifyAll(archive)
    else throw new Error("Expected record or inspect <vsix>")
}
