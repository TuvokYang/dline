#!/usr/bin/env node
/**
 * Keep one channel open and stream new messages to disk while a task keeps working.
 *
 * `bus wait` answers one message and exits, so a domain that wants to stay reachable
 * has to relaunch it after every reply. That relaunch is the idle loop this script
 * removes: run it in the background once, keep working, and read the stream file
 * whenever you need to know what arrived.
 *
 * The daemon never decides anything. It copies every message it has not yet emitted
 * into `<bus>/stream/<role>.jsonl` in `seq` order and maintains a small status file,
 * so a reader can poll a file instead of blocking a foreground command.
 *
 * Usage:
 *   bus-daemon.mjs --bus <dir> --as <role> [--interval 1000] [--idle-exit 0] [--once]
 *
 * Exit codes: 0 stopped cleanly, 2 usage error.
 * Stop it with `<bus>/stream/<role>.stop`, or by killing the process.
 */

import { existsSync } from "node:fs"
import { appendFile, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, join, resolve } from "node:path"

const DEFAULT_INTERVAL = 1_000
const MIN_INTERVAL = 100
const EXIT_USAGE = 2
const COORDINATOR = "coordinator"
const RELEVANT_KINDS = new Set([
    "assign",
    "revise",
    "ack",
    "question",
    "answer",
    "evidence",
    "verdict",
    "release",
    "dismiss",
    "notstarted",
    "violation",
    "progress",
])

class UsageError extends Error {}

function parseArguments(argv) {
    const flags = {}
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index]
        if (!argument.startsWith("--")) throw new UsageError(`unexpected argument: ${argument}`)
        const name = argument.slice(2)
        const next = argv[index + 1]
        if (next === undefined || next.startsWith("--")) {
            flags[name] = true
            continue
        }
        flags[name] = next
        index += 1
    }
    return flags
}

function requireFlag(flags, name) {
    const value = flags[name]
    if (value === undefined || value === true || value === "") throw new UsageError(`--${name} is required`)
    return String(value)
}

function numberFlag(flags, name, fallback) {
    const raw = flags[name]
    if (raw === undefined) return fallback
    if (raw === true) throw new UsageError(`--${name} needs a number`)
    const value = Number(raw)
    if (!Number.isFinite(value)) throw new UsageError(`--${name} must be a number`)
    return value
}

function sleep(ms) {
    return new Promise((done) => setTimeout(done, ms))
}

/** Read one channel, ignoring a torn trailing line so a concurrent write cannot break the loop. */
async function readMessages(path) {
    if (!existsSync(path)) return []
    const text = await readFile(path, "utf8")
    const lines = text.split(/\r?\n/)
    const messages = []
    for (const line of lines) {
        if (line.trim() === "") continue
        try {
            messages.push(JSON.parse(line))
        } catch {
            // A partially written last line is normal while a writer appends; skip it and
            // pick it up on the next pass rather than treating the channel as corrupt.
        }
    }
    return messages.sort((left, right) => left.seq - right.seq)
}

async function listChannels(busDir) {
    if (!existsSync(busDir)) return []
    const entries = await readdir(busDir, { withFileTypes: true })
    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .filter((entry) => entry.name !== "runs.jsonl" && entry.name !== "coordinator.jsonl")
        .map((entry) => entry.name.slice(0, -".jsonl".length))
}

/**
 * Decide which file a role must watch.
 *
 * A domain owns exactly one channel named after itself. The coordinator owns every
 * channel, because a domain's message is addressed to `coordinator` while it lives
 * in that domain's file.
 */
const GROUP_PREFIX = "group:"

/** Group files, kept apart from domain channels so a role listing stays readable. */
async function listGroups(busDir) {
    const dir = join(busDir, "groups")
    if (!existsSync(dir)) return []
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => `${GROUP_PREFIX}${entry.name.slice(0, -".jsonl".length)}`)
}

function pathFor(busDir, name) {
    const group = name.startsWith(GROUP_PREFIX) ? name.slice(GROUP_PREFIX.length) : null
    return group === null ? join(busDir, `${name}.jsonl`) : join(busDir, "groups", `${group}.jsonl`)
}

/**
 * Decide which files a role must watch.
 *
 * A domain owns its channel, the coordinator owns every channel, and both also
 * watch every group: a broadcast is how a peer learns what it can already rely
 * on, so leaving it out would make the daemon blind to exactly the traffic that
 * group channels exist for.
 */
async function channelsFor(busDir, role) {
    const groups = await listGroups(busDir)
    if (role !== COORDINATOR) return [role, ...groups]
    return [...(await listChannels(busDir)), ...groups]
}

function isFor(role, message) {
    // A group channel already selected its audience by being written to; its `to`
    // names the group, so comparing it against the role would drop every broadcast.
    if (typeof message.to === "string" && message.to.startsWith(GROUP_PREFIX)) return true
    if (role === COORDINATOR) return message.to === COORDINATOR
    return message.to === role
}

/** Replace a file through a sibling temp file so concurrent readers never observe half a write. */
async function writeAtomic(target, content) {
    const temp = `${target}.tmp-${String(process.pid)}`
    try {
        await writeFile(temp, content, "utf8")
        await rename(temp, target)
    } finally {
        await rm(temp, { force: true })
    }
}

/** How many messages the readable current file keeps before the oldest move to history. */
const KEEP_CURRENT = 8

/**
 * One message as readable text: a heading a person can scan, then the body exactly
 * as written. Newlines inside the body survive because they are part of the body.
 */
function renderBlock(message) {
    const revision = message.item ? ` ${message.item} r${String(message.rev ?? "-")}` : ""
    const verdict = message.kind === "verdict" ? (message.ok === true ? " accept" : ` reject ${message.class ?? "?"}`) : ""
    const head = `## #${String(message.seq ?? "?")} ${message.kind} ${message.from} -> ${message.to ?? "-"}${revision}${verdict}`
    // One metadata field per line, matching `bus.mjs` so the same parser reads a
    // file whichever of the two wrote it.
    const lines = [head, "", `at ${message.at ?? "-"}`]
    if (message.channel) lines.push(`channel ${message.channel}`)
    if (Array.isArray(message.refs) && message.refs.length > 0) lines.push(`refs ${message.refs.join(", ")}`)
    if (message.run) lines.push(`run ${message.run}`)
    lines.push("")
    lines.push(message.body ?? "(no body)")
    return `${lines.join("\n")}\n\n`
}

function readBlocks(text) {
    const messages = []
    for (const chunk of text.split(/^## /m).slice(1)) {
        const [head, ...rest] = chunk.split("\n")
        const match = /^#(\d+) (\S+) (\S+) -> (\S+)(?: (\S+) r(\S+))?( accept| reject \S+)?$/.exec(head.trim())
        if (!match) continue
        const [, seq, kind, from, to, item, rev, verdict] = match
        let metaStart = 0
        while (metaStart < rest.length && rest[metaStart].trim() === "") metaStart += 1
        let bodyAt = metaStart
        while (bodyAt < rest.length && rest[bodyAt] !== "") bodyAt += 1
        const message = {
            seq: Number(seq),
            kind,
            from,
            to,
            body: rest
                .slice(bodyAt + 1)
                .join("\n")
                .replace(/\n+$/, ""),
        }
        if (item) message.item = item
        if (rev !== undefined && rev !== "" && rev !== "-" && Number.isFinite(Number(rev))) message.rev = Number(rev)
        if (verdict === " accept") message.ok = true
        if (verdict?.startsWith(" reject") === true) message.ok = false
        for (const line of rest.slice(metaStart, bodyAt)) {
            if (line.startsWith("at ")) message.at = line.slice(3)
            if (line.startsWith("channel ")) message.channel = line.slice(8)
            if (line.startsWith("run ")) message.run = line.slice(4)
            if (line.startsWith("refs "))
                message.refs = line
                    .slice(5)
                    .split(", ")
                    .filter((ref) => ref !== "")
        }
        messages.push(message)
    }
    return messages
}

/**
 * Keep the readable current file short by moving its oldest messages to the archive.
 *
 * The archive is append-only JSONL so a trimmed message is still readable by a
 * machine later; nothing is deleted, and the current file always starts with a
 * marker that says how much moved.
 */
async function trimCurrent(currentPath, historyPath, keep) {
    const messages = readBlocks(await readFile(currentPath, "utf8"))
    if (messages.length <= keep) return 0
    const moved = messages.slice(0, messages.length - keep)
    const kept = messages.slice(-keep)
    const existing = existsSync(historyPath) ? await readFile(historyPath, "utf8") : ""
    const chunk = moved.map((message) => JSON.stringify(message)).join("\n")
    await writeAtomic(historyPath, `${existing}${existing === "" || existing.endsWith("\n") ? "" : "\n"}${chunk}\n`)
    const marker = `<!-- ${String(moved.length)} message(s) moved to ${basename(historyPath)}; this file keeps the latest ${String(keep)} -->\n\n`
    await writeAtomic(currentPath, `${marker}${kept.map(renderBlock).join("")}`)
    return moved.length
}

/**
 * Every `channel#seq` the readable file already holds.
 *
 * A restart replays from the persisted cursors, and those cursors are written after
 * the append, so the last message is expected to arrive twice. The readable file is
 * meant to be read whole, so the repeat has to be recognised rather than appended as
 * a second copy of the same finding.
 */
async function renderedKeys(currentPath, historyPath) {
    const keys = new Set()
    if (existsSync(currentPath)) {
        for (const message of readBlocks(await readFile(currentPath, "utf8"))) {
            const channel = message.channel
            if (typeof channel !== "string" || message.seq === undefined) continue
            keys.add(`${channel}#${String(message.seq)}`)
        }
    }
    if (existsSync(historyPath)) {
        for (const line of (await readFile(historyPath, "utf8")).split(/\r?\n/)) {
            if (line.trim() === "") continue
            try {
                const message = JSON.parse(line)
                if (typeof message.channel === "string" && message.seq !== undefined) {
                    keys.add(`${message.channel}#${String(message.seq)}`)
                }
            } catch {
                // Ignore a partially written trailing history line.
            }
        }
    }
    return keys
}

async function main(argv) {
    const flags = parseArguments(argv)
    if (flags.help === true) {
        console.log(README)
        return 0
    }
    const busDir = resolve(requireFlag(flags, "bus"))
    const role = requireFlag(flags, "as")
    const interval = Math.max(MIN_INTERVAL, numberFlag(flags, "interval", DEFAULT_INTERVAL))
    const idleExit = numberFlag(flags, "idle-exit", 0)
    const once = flags.once === true

    const streamDir = join(busDir, "stream")
    await mkdir(streamDir, { recursive: true })
    // The readable current file is what a participant opens: bodies keep their own
    // newlines, so a multi-line finding is never flattened. The `.jsonl` beside it
    // is the durable archive the readable file trims into, not a log to grep.
    const currentPath = join(streamDir, `${role}.md`)
    const historyPath = join(streamDir, `${role}.history.jsonl`)
    const statusPath = join(streamDir, `${role}.status.json`)
    const stopPath = join(streamDir, `${role}.stop`)
    const cursorPath = join(streamDir, `${role}.cursor`)

    // A stale stop file would make a fresh daemon exit on its first pass, so a new
    // start is also the moment the previous stop request is consumed.
    await rm(stopPath, { force: true })

    // Cursors are per channel, and they have to be. A domain channel runs into the
    // tens while a group channel is still at single digits, so one shared number lets
    // the domain channel raise the bar past every broadcast and the group is then
    // never read again — which is exactly how a broadcast reached nobody.
    /** @type {Record<string, number>} */
    const cursors = {}
    if (existsSync(cursorPath)) {
        const stored = (await readFile(cursorPath, "utf8")).trim()
        if (stored.startsWith("{")) {
            try {
                for (const [channel, seq] of Object.entries(JSON.parse(stored))) {
                    const value = Number(seq)
                    if (Number.isFinite(value) && value > 0) cursors[channel] = value
                }
            } catch {
                console.error(`daemon: ${role}: cursor file unreadable; replaying from the start`)
            }
        } else if (stored !== "") {
            // A legacy cursor counted all channels together, so it cannot be credited to
            // any one of them. Replaying costs a repeated line, a wrong high-water mark
            // would cost a missed assignment.
            console.error(`daemon: ${role}: legacy single cursor ${stored} ignored; replaying per channel`)
        }
    }

    // A start position has to be taken from what exists *now*, and only now. A channel
    // that appears later was created after this listener joined, so everything in it is
    // new to this role and it must be read from the beginning. Deciding that per pass
    // instead made a freshly created group channel look like history and swallow its
    // first messages — the exact reason a broadcast reached nobody.
    /** Channels this listener saw at start; anything else was created while it ran. */
    const startedWith = new Set()
    for (const channel of await channelsFor(busDir, role)) {
        startedWith.add(channel)
        const messages = await readMessages(pathFor(busDir, channel))
        const head = messages.at(-1)?.seq ?? 0
        const since = cursors[channel]
        // Archiving rewrites a channel, so `seq` can restart below its stored cursor: the
        // renumbered messages would then look already emitted. A cursor past that
        // channel's head therefore starts that channel from the beginning again.
        if (since !== undefined && head > 0 && head < since) {
            console.error(
                `daemon: ${role}: cursor ${String(since)} is past ${channel} head ${String(head)} (archived channel); replaying ${channel} from the start`,
            )
            delete cursors[channel]
            continue
        }
        if (since === undefined) cursors[channel] = head
    }
    await writeAtomic(cursorPath, `${JSON.stringify(cursors)}\n`)

    /** Every `channel#seq` already written, so a restart replay cannot duplicate a line. */
    const rendered = await renderedKeys(currentPath, historyPath)
    const startedAt = Date.now()
    let stopped = false
    const stop = () => {
        stopped = true
    }
    process.on("SIGINT", stop)
    process.on("SIGTERM", stop)

    let emitted = 0
    let idleSince = Date.now()

    const writeStatus = async (state, note) => {
        const payload = {
            role,
            state,
            pid: process.pid,
            cursors,
            emitted,
            channels: await channelsFor(busDir, role),
            intervalMs: interval,
            startedAt: new Date(startedAt).toISOString(),
            updatedAt: new Date().toISOString(),
            note,
        }
        await writeAtomic(statusPath, `${JSON.stringify(payload, null, 2)}\n`)
    }

    await writeStatus("running", "waiting for messages")

    for (;;) {
        if (stopped || existsSync(stopPath)) {
            await writeStatus("stopped", existsSync(stopPath) ? "stop file observed" : "signal received")
            await rm(stopPath, { force: true })
            console.log(`daemon: ${role} stopped after ${String(emitted)} message(s), cursors ${JSON.stringify(cursors)}`)
            return 0
        }

        const channels = await channelsFor(busDir, role)
        let emittedThisPass = 0
        let initialised = false
        for (const channel of channels) {
            const messages = await readMessages(pathFor(busDir, channel))
            /** @type {number | undefined} */
            let cursor = cursors[channel]
            // A channel that was already there when this listener started begins at its
            // head: a listener that joins a batch must not replay a conversation it was
            // not part of. A channel created *after* the start is different — everything
            // in it is new to this role, so it begins at zero. Treating the two alike
            // made a group channel created later swallow its first messages, which is
            // exactly how a broadcast reached nobody.
            if (cursor === undefined) {
                cursor = startedWith.has(channel) ? (messages.at(-1)?.seq ?? 0) : 0
                cursors[channel] = cursor
                initialised = true
            }
            for (const message of messages) {
                if (message.seq <= cursor) continue
                // Whatever this role does not care about is still passed over, otherwise
                // every pass rescans the whole file.
                if (!RELEVANT_KINDS.has(message.kind)) {
                    cursor = message.seq
                    continue
                }
                if (!isFor(role, message)) {
                    cursor = message.seq
                    continue
                }
                const key = `${channel}#${String(message.seq)}`
                // A restart replays from the persisted cursor, and the cursor is written
                // after the append: the repeat is expected, so it must not become a second
                // copy of the same finding in the readable file.
                if (!rendered.has(key)) {
                    await appendFile(currentPath, renderBlock({ ...message, channel }), "utf8")
                    rendered.add(key)
                    emitted += 1
                    emittedThisPass += 1
                }
                cursor = message.seq
            }
            cursors[channel] = cursor
        }

        if (emittedThisPass > 0 || initialised) {
            idleSince = Date.now()
            // Persist the cursors after the append, so a crash replays a message instead
            // of losing one. Replayed duplicates are cheap; a lost assignment is not.
            await writeAtomic(cursorPath, `${JSON.stringify(cursors)}\n`)
            if (emittedThisPass > 0) await trimCurrent(currentPath, historyPath, KEEP_CURRENT)
            await writeStatus("running", `${String(emittedThisPass)} new message(s)`)
            if (emittedThisPass > 0) console.log(`daemon: ${String(emittedThisPass)} new message(s)`)
        } else {
            await writeStatus("running", "idle")
        }

        if (once) {
            await writeStatus("stopped", "single pass requested")
            console.log(`daemon: ${role} single pass complete`)
            return 0
        }
        if (idleExit > 0 && Date.now() - idleSince >= idleExit * 1000) {
            await writeStatus("stopped", `no message for ${String(idleExit)}s`)
            console.log(`daemon: ${role} idle exit after ${String(idleExit)}s`)
            return 0
        }

        await sleep(interval)
    }
}

const README = `bus-daemon.mjs — keep one role reachable without relaunching wait

  --bus <dir>        bus directory (required)
  --as <role>        role to watch; "coordinator" watches every channel (required)
  --interval <ms>    poll period, minimum ${String(MIN_INTERVAL)} (default ${String(DEFAULT_INTERVAL)})
  --idle-exit <s>    stop after this long with no new message; 0 keeps running (default 0)
  --once             one pass, then exit; use it to drain what already arrived

New messages are appended to <bus>/stream/<role>.md, each carrying its channel and
each body keeping its own line breaks. That current file is meant to be read whole:
once it holds more than ${String(KEEP_CURRENT)} messages the oldest ones move, still
whole, into <bus>/stream/<role>.history.jsonl, which is never deleted.
<bus>/stream/<role>.status.json reports pid, per-channel cursors and state, so a task
can tell "nothing arrived" apart from "the daemon died".
<bus>/stream/<role>.cursor holds each channel's last emitted seq as a JSON object; a
restart resumes from it. Cursors are per channel on purpose: domain channels run into
the tens while a group channel is still at single digits, so one shared number would
let the busiest channel hide every later broadcast.

Read it with: node bus.mjs --bus <dir> current --as <role>

Stop it by writing <bus>/stream/<role>.stop, or by killing the process.

Exit codes: 0 stopped, ${String(EXIT_USAGE)} usage error.`

if (import.meta.url.endsWith(basename(process.argv[1] ?? ""))) {
    try {
        process.exitCode = await main(process.argv.slice(2))
    } catch (error) {
        console.error(`bus-daemon: usage: ${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = EXIT_USAGE
    }
}
