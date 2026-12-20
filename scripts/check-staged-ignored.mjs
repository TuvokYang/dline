import { spawnSync } from "node:child_process"

const GIT_TIMEOUT_MS = 15_000
const MAX_OUTPUT_BYTES = 32 * 1024 * 1024

function git(args, { cwd, input, accepted = [0] } = {}) {
    const result = spawnSync("git", args, {
        cwd,
        input,
        encoding: "utf8",
        windowsHide: true,
        timeout: GIT_TIMEOUT_MS,
        maxBuffer: MAX_OUTPUT_BYTES,
    })
    if (result.error) throw result.error
    if (!accepted.includes(result.status)) {
        throw new Error(`git ${args[0]} failed (${result.status ?? result.signal}): ${result.stderr.trim()}`)
    }
    return result.stdout
}

function ignoredStagedPaths() {
    const cwd = git(["rev-parse", "--show-toplevel"]).replace(/\r?\n$/, "")
    // Compare the active index with HEAD, not the working tree. A rename introduces
    // a new destination; a deletion publishes no content and must remain possible.
    const raw = git(["diff", "--cached", "--raw", "--no-abbrev", "--no-renames", "--diff-filter=AMT", "-z", "--"], { cwd })
    if (!raw) return []
    const records = raw.split("\0")
    if (records.pop() !== "" || records.length % 2 !== 0) throw new Error("Malformed staged diff")
    const staged = new Map()
    for (let i = 0; i < records.length; i += 2) {
        const match = /^:\d{6} (\d{6}) [a-f0-9]+ ([a-f0-9]+) ([AMT])$/.exec(records[i])
        if (!match || !records[i + 1]) throw new Error("Invalid staged entry")
        const [, mode, oid, status] = match
        staged.set(records[i + 1], { mode, oid, status })
    }

    // Force-added files already exist in the index, so query ignore rules independently.
    const output = git(["check-ignore", "--no-index", "--verbose", "-z", "--stdin"], {
        cwd,
        input: `${[...staged.keys()].join("\0")}\0`,
        accepted: [0, 1],
    })
    if (!output) return []
    const fields = output.split("\0")
    if (fields.pop() !== "" || fields.length % 4 !== 0) throw new Error("Malformed git check-ignore output")
    const ignored = []
    for (let index = 0; index < fields.length; index += 4) {
        const [, , pattern, path] = fields.slice(index, index + 4)
        if (pattern.startsWith("!")) continue
        const entry = staged.get(path)
        if (!entry) throw new Error("Unexpected ignored path")
        ignored.push({ cwd, path, ...entry })
    }
    return ignored
}

function previouslyAdded({ cwd, path, status }) {
    if (status !== "A") return true
    // A deleted path may be reintroduced, but a similarly named directory or a
    // path from a different branch is not evidence that this file was added.
    if (!git(["rev-parse", "--verify", "--quiet", "HEAD"], { cwd, accepted: [0, 1] })) return false
    const additions = git(
        ["log", "--format=", "--name-only", "-z", "--no-renames", "--diff-filter=A", "HEAD", "--", `:(literal)${path}`],
        { cwd },
    )
    return additions.split("\0").includes(path)
}

// Never print a matching value or follow a link into the working tree.
function stagedRisk({ cwd, mode, oid }) {
    if (mode !== "100644" && mode !== "100755") return "non-regular file cannot be checked"
    const text = git(["cat-file", "blob", oid], { cwd })
    if (text.includes("\0") || text.includes("\uFFFD")) return "binary or unsupported text encoding"
    if (/-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/.test(text)) return "private key"
    if (/\b(?:gh[pousr]_|github_pat_|sk-|xox[baprs]-|AKIA|ASIA)[\w-]{16,}|\bBearer\s+[\w.+/=-]{12,}/i.test(text)) {
        return "access credential"
    }
    if (/\b[a-z][a-z0-9+.-]{0,31}:\/\/[^\s/:@]+:[^\s/@]+@/i.test(text)) return "embedded credentials"
    const assignment = /(?:api[_-]?key|token|secret|password|passwd|private[_-]?key)["']?\s*[:=]\s*["']?([^\s"',;}]+)/gi
    for (const [, value] of text.matchAll(assignment)) {
        if (!/^(?:\$|<|process\.env\.|\*+$|null$|undefined$)/i.test(value)) return "possible credential"
    }
    if (/(?:[A-Z]:[\\/]+Users[\\/]+|\/(?:home|Users)\/)[^\s/\\"']+/i.test(text)) return "personal home directory"
    if (text.includes("@") && /[\w.+-]{1,64}@[\w.-]{1,253}\.[a-z]{2,}\b/i.test(text)) return "email address"
    if (/(?:phone|mobile|身份证|手机号)["']?\s*[:=]\s*["']?\+?\d[\d ()-]{6,}\d/i.test(text)) return "personal identifier"
    return undefined
}

try {
    const ignored = ignoredStagedPaths()
    if (ignored.length > 0) {
        console.warn(
            "被忽略的文件被添加到了git项目中， 检查此前是否存在该文件的添加， 如果存在， 可添加， 如果不存在， 则不添加， 同时检查文件是否存在密钥泄露或隐私泄露风险",
        )
    }
    for (const entry of ignored) {
        const known = previouslyAdded(entry)
        const risk = stagedRisk(entry)
        const reasons = [!known && "no prior addition in this branch", risk].filter(Boolean)
        const path = JSON.stringify(entry.path)
        if (reasons.length) {
            console.error(`Commit blocked: ${path} (${reasons.join("; ")}). The index is unchanged.`)
            process.exitCode = 1
        } else {
            console.warn(`Previously tracked: ${path}. No known risk pattern matched; review before sharing.`)
        }
    }
} catch (error) {
    console.error(`Cannot verify ignored files; commit blocked: ${error instanceof Error ? error.message : String(error)}`)
    process.exitCode = 2
}
