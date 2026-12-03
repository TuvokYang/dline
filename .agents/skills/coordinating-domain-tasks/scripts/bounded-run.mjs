#!/usr/bin/env node
/**
 * Run one command under a hard time limit and keep its output on disk.
 *
 * A test run that takes minutes cannot be attended: the output is truncated,
 * the turn is effectively lost, and the next attempt starts without knowing
 * what happened. This wrapper makes one run a durable record instead.
 *
 * The limit is clamped, not configurable upwards: `--timeout 900` is refused
 * rather than silently honoured, so no caller can reintroduce an unbounded
 * run by relabelling it.
 *
 * Usage:
 *   bounded-run.mjs --bus <dir> [--label <text>] [--timeout 240] -- <command...>
 *
 * Exit codes: 0-127 the command's own status, 124 timed out, 2 usage error.
 * The full output is `<bus>/runs/<id>.log`; stdout carries only the summary
 * plus the tail, so a caller can cite `<id>` instead of pasting a transcript.
 */

import { spawn } from "node:child_process"
import { existsSync } from "node:fs"
import { appendFile, mkdir, open, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"

const DEFAULT_TIMEOUT = 240
const MAX_TIMEOUT = 300
const TAIL_LINES = 40
const EXIT_USAGE = 2
const EXIT_TIMEOUT = 124
const LOCK_STALE_MS = 60_000

function sleep(ms) {
    return new Promise((done) => setTimeout(done, ms))
}

async function withRunLock(runsDir, task) {
    await mkdir(runsDir, { recursive: true })
    const lockPath = join(runsDir, ".lock")
    const deadline = Date.now() + 15_000
    for (;;) {
        try {
            const handle = await open(lockPath, "wx")
            await handle.close()
            break
        } catch (error) {
            if (error.code !== "EEXIST") throw error
            if (existsSync(lockPath)) {
                const text = await readFile(lockPath, "utf8").catch(() => "")
                const stamp = Number(text.trim())
                if (Number.isFinite(stamp) && stamp > 0 && Date.now() - stamp > LOCK_STALE_MS) {
                    await rm(lockPath, { force: true })
                    continue
                }
            }
            if (Date.now() > deadline) throw new Error(`run lock is held: ${lockPath}`)
            await sleep(20)
        }
    }
    await writeFile(lockPath, String(Date.now()), "utf8").catch(() => undefined)
    try {
        return await task()
    } finally {
        await rm(lockPath, { force: true })
    }
}

async function writeAtomic(target, content) {
    const temp = `${target}.tmp-${String(process.pid)}`
    try {
        await writeFile(temp, content, "utf8")
        await rename(temp, target)
    } finally {
        await rm(temp, { force: true })
    }
}

class UsageError extends Error {}

function parseArguments(argv) {
    const split = argv.indexOf("--")
    if (split === -1) throw new UsageError("the command must follow --, for example: --bus <dir> -- npx vitest run")
    const flags = {}
    const before = argv.slice(0, split)
    for (let index = 0; index < before.length; index += 1) {
        const argument = before[index]
        if (!argument.startsWith("--")) throw new UsageError(`unexpected argument before --: ${argument}`)
        const name = argument.slice(2)
        const next = before[index + 1]
        if (next === undefined || next.startsWith("--")) {
            flags[name] = true
            continue
        }
        flags[name] = next
        index += 1
    }
    return { flags, command: argv.slice(split + 1) }
}

function requireFlag(flags, name) {
    const value = flags[name]
    if (value === undefined || value === true || value === "") throw new UsageError(`--${name} is required`)
    return String(value)
}

function timeoutFlag(flags) {
    const raw = flags.timeout
    if (raw === undefined) return DEFAULT_TIMEOUT
    if (raw === true) throw new UsageError("--timeout needs a number of seconds")
    const seconds = Number(raw)
    if (!Number.isFinite(seconds) || seconds <= 0) throw new UsageError("--timeout must be a positive number of seconds")
    if (seconds > MAX_TIMEOUT) {
        throw new UsageError(
            `--timeout ${String(seconds)} exceeds the ${String(MAX_TIMEOUT)}s ceiling; split the run into scoped batches instead`,
        )
    }
    return seconds
}

/**
 * Resolve the real argv. Spawning with `shell: true` makes cmd.exe re-parse the
 * argument list and strip quoting, which corrupts any command containing a
 * space or a quote. Only npm-style wrappers genuinely need the shell, so the
 * shell is used for those alone and the command is passed through explicitly.
 */
function spawnTarget(command) {
    const head = command[0]
    const wrapper = /\.(cmd|bat)$/i.test(head)
    if (process.platform === "win32" && wrapper) {
        return ["cmd.exe", ["/d", "/s", "/c", ...command]]
    }
    return [head, command.slice(1)]
}

/** Kill the whole tree: a killed shell leaves vite and esbuild holding ports. */
function killTree(child) {
    if (process.platform === "win32") {
        spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" })
        return
    }
    try {
        process.kill(-child.pid, "SIGTERM")
    } catch {
        child.kill("SIGTERM")
    }
    setTimeout(() => {
        try {
            process.kill(-child.pid, "SIGKILL")
        } catch {
            child.kill("SIGKILL")
        }
    }, 3_000).unref()
}

function tailOf(text, lines) {
    const all = text.split(/\r?\n/)
    const kept = all.slice(Math.max(0, all.length - lines))
    return kept.join("\n")
}

async function main(argv) {
    const { flags, command } = parseArguments(argv)
    if (flags.help === true) {
        console.log(README)
        return 0
    }
    if (command.length === 0) throw new UsageError("no command after --")
    const busDir = resolve(requireFlag(flags, "bus"))
    const timeout = timeoutFlag(flags)
    const label = flags.label === undefined || flags.label === true ? command.join(" ") : String(flags.label)

    const runsDir = join(busDir, "runs")
    await mkdir(runsDir, { recursive: true })
    const { id, logPath } = await reserveRun(busDir, runsDir, label, command)

    const startedAt = Date.now()
    let output = ""
    let timedOut = false

    const child = spawn(...spawnTarget(command), {
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
        windowsVerbatimArguments: false,
    })
    child.stdout.on("data", (chunk) => {
        output += chunk.toString()
    })
    child.stderr.on("data", (chunk) => {
        output += chunk.toString()
    })

    const limit = setTimeout(() => {
        timedOut = true
        killTree(child)
    }, timeout * 1000)

    const exitCode = await new Promise((done) => {
        child.on("close", (code, signal) => done(signal ? 137 : (code ?? 1)))
        child.on("error", (error) => {
            output += `\nfailed to start: ${error.message}\n`
            done(127)
        })
    })
    clearTimeout(limit)

    const elapsedMs = Date.now() - startedAt
    const banner = timedOut
        ? `TIMEOUT after ${String(timeout)}s; the process tree was killed, the output below is partial`
        : `exit ${String(exitCode)} in ${(elapsedMs / 1000).toFixed(1)}s`
    await writeAtomic(logPath, `${banner}\n$ ${command.join(" ")}\n\n${output}`)

    const record = {
        id,
        label,
        cmd: command.join(" "),
        exit: timedOut ? EXIT_TIMEOUT : exitCode,
        ms: elapsedMs,
        timeout,
        log: logPath,
        at: new Date().toISOString(),
    }
    await withRunLock(runsDir, async () => {
        await appendFile(join(busDir, "runs.jsonl"), `${JSON.stringify(record)}\n`, "utf8")
    })

    console.log(`run ${id} exit ${String(record.exit)} in ${(elapsedMs / 1000).toFixed(1)}s — ${logPath}`)
    console.log(`\n${tailOf(output, TAIL_LINES)}`)
    if (timedOut) {
        console.error(`bounded-run: ${id} hit the ${String(timeout)}s ceiling; cite ${id} and scope the next run smaller`)
        return EXIT_TIMEOUT
    }
    return exitCode
}

/** Reserve one exclusive run id and placeholder log before spawning concurrent runs. */
async function reserveRun(busDir, runsDir, label, command) {
    return withRunLock(runsDir, async () => {
        const indexPath = join(busDir, "runs.jsonl")
        const ids = []
        if (existsSync(indexPath)) {
            const text = await readFile(indexPath, "utf8")
            for (const match of text.matchAll(/"id":"r-(\d+)"/g)) ids.push(Number(match[1]))
        }
        for (const name of await readdir(runsDir)) {
            const match = /^r-(\d+)\.log$/.exec(name)
            if (match) ids.push(Number(match[1]))
        }
        let ordinal = (ids.length === 0 ? 0 : Math.max(...ids)) + 1
        for (;;) {
            const id = `r-${String(ordinal).padStart(4, "0")}`
            const logPath = join(runsDir, `${id}.log`)
            try {
                const handle = await open(logPath, "wx")
                await handle.writeFile(`RUNNING ${label}\n$ ${command.join(" ")}\n`, "utf8")
                await handle.close()
                return { id, logPath }
            } catch (error) {
                if (error.code !== "EEXIST") throw error
                ordinal += 1
            }
        }
    })
}

const README = `bounded-run.mjs — one command, one durable run record

  --bus <dir>        bus directory holding runs/ and runs.jsonl (required)
  --label <text>     what this run establishes; defaults to the command
  --timeout <s>      hard ceiling in seconds, default ${String(DEFAULT_TIMEOUT)}, maximum ${String(MAX_TIMEOUT)}
  -- <command...>    the command to run (required)

The full output is written to <bus>/runs/<id>.log and indexed in
<bus>/runs.jsonl. Only a summary and the last ${String(TAIL_LINES)} lines reach stdout, so cite
the run id in evidence instead of pasting a transcript.

Exit codes: the command's own status, ${String(EXIT_TIMEOUT)} on timeout, ${String(EXIT_USAGE)} on a usage error.`

if (import.meta.url.endsWith(basename(process.argv[1] ?? ""))) {
    try {
        process.exitCode = await main(process.argv.slice(2))
    } catch (error) {
        console.error(`bounded-run: usage: ${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = EXIT_USAGE
    }
}
