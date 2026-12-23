#!/usr/bin/env node
/**
 * Coordination bus: one append-only channel per domain Task.
 *
 * A channel holds messages, and an item's state is folded from them. Nobody
 * edits a status by hand, so the projection of a channel and the channel
 * itself cannot disagree: the projection is regenerated, the channel is truth.
 *
 * Two properties matter more than the feature list.
 *
 * `wait` blocks only the foreground caller. A separate resident daemon must
 * continue receiving private and group traffic throughout the wait.
 *
 * `render` rewrites only the `## 当前协调` section of the coordination file.
 * Everything else, in particular `## 领域回复`, is preserved byte for byte,
 * because the domain may be writing there at the same moment.
 *
 * Usage:
 *   bus.mjs --bus <dir> post --to <ch> --kind <kind> --item <id> --rev <n> --body <text>
 *   bus.mjs --bus <dir> <ack|ask|answer|evidence|verdict|release> ...
 *   bus.mjs --bus <dir> wait --as <role> --after <seq> --reason <text>
 *   bus.mjs --bus <dir> render --channel <ch>
 *   bus.mjs --bus <dir> selftest
 *
 * The named commands are the readable spelling of `post --kind <kind>`: one
 * verb per move in the protocol, so an instruction can say `bus ask` instead of
 * `post --kind question`. They share one implementation, so they cannot drift.
 *
 * Exit codes: 0 ok or woken, 2 usage or conflict, 3 wait timed out,
 * 4 listener unavailable or finish refused, 5 gate not met, 6 wait cancelled.
 */

import { spawn } from "node:child_process"
import { existsSync, readFileSync } from "node:fs"
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { basename, dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import {
    archivePath,
    ConflictError,
    channelPath,
    GROUP_PREFIX,
    groupName,
    readAfter,
    readArchive,
    readChannel,
    UsageError,
    updateChannel,
    withLock,
} from "./bus-channel.mjs"
import { listenerStatus } from "./bus-listener.mjs"
import {
    activeWait,
    beginWait,
    COORDINATOR,
    coordinatorKinds,
    deliveryKinds,
    domainKinds,
    matchesWait,
    pendingRequests,
    postKinds,
    replies,
    requests,
    validateDecision,
} from "./bus-protocol.mjs"

const EXIT_OK = 0
const EXIT_USAGE = 2
const EXIT_TIMEOUT = 3
const EXIT_REFUSED = 4
const EXIT_GATE = 5
const EXIT_CANCELLED = 6

// Leave five minutes of headroom in a 30-minute cache window. This is not a keepalive.
const FOREGROUND_WAIT_SECONDS = 25 * 60
const MAX_PROBE_SECONDS = 300
const MAX_LINE_CHARS = 200
const MAX_LINES = 400
/**
 * A message body carries a whole finding, so the cap is generous. It exists to
 * stop a runaway paste, not to discourage detail; `--body-file` is the channel
 * for anything longer than one command line can hold.
 */
const MAX_BODY_CHARS = 40000
/**
 * A table row is a pointer inside a 200-char line limit; the body lives elsewhere.
 * The other five columns plus their separators cost roughly 120 characters, so
 * this cap keeps a fully populated row under the limit instead of relying on the
 * table never filling up.
 */
const ROW_BODY_CHARS = 50
const VISIBLE_ITEMS = 40
const RECENT_MESSAGES = 8
/**
 * How many delivered messages the readable current file holds before the oldest
 * move to history. The current file is meant to be read whole at a glance; the
 * archive is where a long conversation stays available in full.
 */
const CURRENT_MESSAGES = 8
const COORD_SECTION = "## 当前协调"
const REPLY_SECTION = "## 领域回复"

/**
 * A channel is a transcript; the per-domain folder is the readable record of it.
 *
 * The four categories are the moves a domain actually has to look up later: what
 * it was told to do, what it said back, what had to be corrected, and how the
 * work was judged. Every kind lands in exactly one category, so a message can
 * neither be filed nowhere nor filed twice.
 */
const CATEGORY_OF_KIND = {
    assign: "assignment",
    ack: "communication",
    question: "communication",
    answer: "communication",
    "request-authorization": "communication",
    "allow-work": "communication",
    "deny-work": "communication",
    "request-review": "review",
    "accept-review": "review",
    "request-changes": "review",
    waiting: "communication",
    reminder: "communication",
    unwait: "communication",
    "wait-ended": "communication",
    progress: "communication",
    revise: "correction",
    violation: "correction",
    notstarted: "correction",
    evidence: "review",
    verdict: "review",
    release: "review",
    dismiss: "review",
}

const CATEGORY_TITLES = {
    assignment: "派工",
    communication: "沟通",
    correction: "纠偏",
    review: "审查",
}

/**
 * The protocol verb a participant actually types, resolved here and nowhere
 * else. A skill that says `bus evidence` and a `post --kind evidence` therefore
 * write the same record, so documentation cannot drift from behaviour again.
 */
const NAMED_KINDS = {
    assign: "assign",
    revise: "revise",
    ack: "ack",
    ask: "question",
    ...Object.fromEntries([...requests, ...replies.keys()].map((kind) => [kind, kind])),
    answer: "answer",
    evidence: "evidence",
    dismiss: "dismiss",
    verdict: "verdict",
    release: "release",
    progress: "progress",
}

/** Who owes the next message after this kind, and whether the item survives it. */
const NEXT_OWNER = {
    assign: "domain",
    revise: "domain",
    ack: "domain",
    question: COORDINATOR,
    answer: "domain",
    evidence: COORDINATOR,
    verdict: "domain",
    notstarted: COORDINATOR,
    violation: "domain",
    release: "none",
    dismiss: "none",
}

/**
 * Verdicts and releases settle an item; everything else leaves it open.
 *
 * `dismiss` is deliberately not in this list even though it ends the channel:
 * dismissing is a lifecycle act, not an item verdict, and an item closed by
 * judgement must still show its verdict.
 */
function closesItem(kind, accept) {
    return kind === "release" || (kind === "verdict" && accept === true)
}

function sleep(ms) {
    return new Promise((done) => setTimeout(done, ms))
}

/* ------------------------------------------------------------------ */
/* argument parsing                                                     */
/* ------------------------------------------------------------------ */

function parseArguments(argv) {
    const flags = {}
    const positional = []
    for (let index = 0; index < argv.length; index += 1) {
        const argument = argv[index]
        if (!argument.startsWith("--")) {
            positional.push(argument)
            continue
        }
        const name = argument.slice(2)
        const equals = name.indexOf("=")
        if (equals !== -1) {
            flags[name.slice(0, equals)] = name.slice(equals + 1)
            continue
        }
        const next = argv[index + 1]
        if (next === undefined || next.startsWith("--")) {
            flags[name] = true
            continue
        }
        flags[name] = next
        index += 1
    }
    return { flags, positional }
}

function requireFlag(flags, name) {
    const value = flags[name]
    if (value === undefined || value === true || value === "") {
        throw new UsageError(`--${name} is required`)
    }
    return String(value)
}

function optionalFlag(flags, name) {
    const value = flags[name]
    if (value === undefined || value === true || value === "") return undefined
    return String(value)
}

function numberFlag(flags, name, fallback) {
    const value = optionalFlag(flags, name)
    if (value === undefined) return fallback
    const parsed = Number(value)
    if (!Number.isFinite(parsed) || parsed < 0) throw new UsageError(`--${name} must be a non-negative number`)
    return parsed
}

function splitList(value) {
    if (!value) return []
    return String(value)
        .split(",")
        .map((entry) => entry.trim())
        .filter(Boolean)
}

function isGroup(channel) {
    return groupName(channel) !== null
}

function coordinationPath(busDir, channel) {
    return join(dirname(busDir), `COORD-${channel}.md`)
}

/**
 * Domain channels exclude group and command journals.
 */
async function listChannels(busDir) {
    if (!existsSync(busDir)) return []
    const entries = await readdir(busDir, { withFileTypes: true })
    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .filter((entry) => entry.name !== "runs.jsonl" && entry.name !== `${COORDINATOR}.jsonl`)
        .map((entry) => basename(entry.name, ".jsonl"))
        .sort()
}

/** Group names, kept separate so a domain listing never mixes in a broadcast. */
async function listGroups(busDir) {
    const dir = join(busDir, "groups")
    if (!existsSync(dir)) return []
    const entries = await readdir(dir, { withFileTypes: true })
    return entries
        .filter((entry) => entry.isFile() && entry.name.endsWith(".jsonl"))
        .map((entry) => basename(entry.name, ".jsonl"))
        .sort()
}

function toLine(record) {
    return `${JSON.stringify(record)}\n`
}

/**
 * Resolve the single JSONL file that stores a message.
 *
 * A domain channel holds both coordinator->domain and domain->coordinator messages
 * for that domain so `foldChannel`, `render`, and `may-finish` see one complete
 * state machine instead of splitting outbound and inbound traffic across files.
 */
function storageChannelOf(record) {
    if (isGroup(record.to)) return record.to
    return record.from === COORDINATOR ? record.to : record.from
}

async function appendMessage(busDir, record) {
    return updateChannel(busDir, storageChannelOf(record), () => record)
}

/**
 * Replace a file through a sibling temp file so a partial write never lands.
 *
 * Windows refuses to replace a target that another process currently holds open (a reader such as
 * `presence`, or a second daemon for the same role) and reports EPERM, EBUSY or EACCES instead of
 * waiting. The competing handle belongs to one open() call, so a short bounded retry lands once
 * that call returns; without it a command exits and the channel keeps its stale content.
 */
const RETRYABLE_REPLACE = new Set(["EPERM", "EBUSY", "EACCES"])

async function writeAtomic(target, content) {
    const temp = `${target}.tmp-${String(process.pid)}`
    try {
        await writeFile(temp, content, "utf8")
        for (let attempt = 0; ; attempt += 1) {
            try {
                await rename(temp, target)
                return
            } catch (error) {
                if (!RETRYABLE_REPLACE.has(error?.code) || attempt >= 40) throw error
                await new Promise((resolve) => setTimeout(resolve, 5 + attempt * 5))
            }
        }
    } finally {
        await rm(temp, { force: true }).catch(() => {})
    }
}

/* ------------------------------------------------------------------ */
/* folding: channel -> item state                                       */
/* ------------------------------------------------------------------ */

/**
 * Fold messages into item state. The last message about an item decides who
 * owes the next one, which is what makes `status` actionable instead of
 * merely descriptive.
 */
function foldChannel(messages) {
    const items = new Map()
    for (const message of messages) {
        if (!message.item || requests.has(message.kind) || replies.has(message.kind)) continue
        const senderIsCoordinator = message.from === COORDINATOR
        const domainName = senderIsCoordinator ? message.to : message.from
        const coordinatorName = senderIsCoordinator ? message.from : message.to
        const previous = items.get(message.item) ?? {
            item: message.item,
            rev: 0,
            state: "open",
            settled: false,
            owedBy: null,
            lastSeq: 0,
            lastKind: null,
            lastBody: "",
            runs: [],
        }
        const rev = typeof message.rev === "number" ? message.rev : previous.rev
        const reopens =
            rev > previous.rev ||
            message.kind === "assign" ||
            message.kind === "revise" ||
            message.kind === "violation" ||
            (message.kind === "verdict" && message.ok !== true)
        let settled = reopens ? false : previous.settled
        const owner = NEXT_OWNER[message.kind] ?? "domain"
        const next = { ...previous, rev, lastSeq: message.seq, lastKind: message.kind, lastBody: message.body ?? "" }
        if (message.run && !next.runs.includes(message.run)) next.runs = [...next.runs, message.run]
        if (closesItem(message.kind, message.ok)) {
            next.state = "closed"
            settled = true
            next.owedBy = null
        } else if (settled) {
            if (message.kind === "question") {
                next.state = "open"
                next.owedBy = coordinatorName
            } else {
                next.state = "closed"
                next.owedBy = null
            }
        } else {
            next.state = "open"
            next.owedBy = owner === "domain" ? domainName : owner === "none" ? null : coordinatorName
        }
        next.settled = settled
        items.set(message.item, next)
    }
    return items
}

function openItems(items) {
    return [...items.values()].filter((item) => item.state === "open")
}

/* ------------------------------------------------------------------ */
/* projection: view file + coordination section                         */
/* ------------------------------------------------------------------ */

/**
 * One row per open item: identity, revision, whose move it is, and the kind that
 * put it there. No body.
 *
 * The coordination file is a fixed-width projection with a hard line limit, while
 * a message body is author-chosen and can be long. Carrying any of it here makes
 * the row length depend on text this function does not own, which is how an
 * over-long line appears in a file nobody hand-edited. The body belongs to the
 * channel, to `status`, and to the per-domain record; a row points at the item.
 */
function describeItem(item) {
    const owner = item.owedBy ?? "-"
    const runs = item.runs.length > 0 ? ` runs:${item.runs.join(",")}` : ""
    return `| ${item.item} | ${String(item.rev)} | ${owner} | ${item.lastKind ?? "-"}${runs} | 见 status / records |`
}

/**
 * Render one message as the text a participant actually reads.
 *
 * The transcript file is storage, not an interface. A domain that has to open
 * `bus/<channel>.jsonl` and parse JSON before it can learn what it was told has
 * left the protocol to do by hand, and the ones that skip that step are the ones
 * that go silent. Every command that hands a message to a person prints this
 * block, so reading and answering stay in the same channel while the file stays
 * the durable copy behind it.
 */
function describeMessage(message) {
    const revision = message.item ? ` ${message.item} r${String(message.rev ?? "-")}` : ""
    const verdict = message.kind === "verdict" ? (message.ok === true ? " accept" : ` reject ${message.class ?? "?"}`) : ""
    const lines = [
        `--- #${String(message.seq ?? "?")} ${message.kind} ${message.from} -> ${message.to ?? "-"}${revision}${verdict}`,
    ]
    if (message.at) lines.push(`at ${message.at}`)
    if (message.replyTo) lines.push(`reply to #${message.replyTo}`)
    if (message.body) {
        lines.push("")
        lines.push(message.body)
    }
    const facts = []
    if (message.channel && message.channel !== message.to) facts.push(`channel: ${message.channel}`)
    if (Array.isArray(message.refs) && message.refs.length > 0) facts.push(`refs: ${message.refs.join(", ")}`)
    if (message.run) facts.push(`run: ${message.run}`)
    if (facts.length > 0) {
        lines.push("")
        lines.push(facts.join(" · "))
    }
    return lines.join("\n")
}

function renderSection(channel, items, archivedThrough, seq) {
    const open = openItems(items)
    const lines = []
    lines.push("")
    lines.push(`<!-- generated by bus.mjs from bus/${channel}.jsonl; do not edit this section by hand -->`)
    lines.push("")
    lines.push(
        `channel \`${channel}\` · seq \`${String(seq)}\` · open \`${String(open.length)}\` · archived through \`${String(archivedThrough)}\``,
    )
    lines.push("")
    if (open.length === 0) {
        lines.push("没有未关闭事项。")
    } else {
        lines.push("| item | rev | 欠谁 | 最近状态 | 判据 |")
        lines.push("|---|---|---|---|---|")
        for (const item of open.slice(0, VISIBLE_ITEMS)) lines.push(describeItem(item))
        if (open.length > VISIBLE_ITEMS)
            lines.push(`| … | | | | 另有 ${String(open.length - VISIBLE_ITEMS)} 项，用 status 查看 |`)
    }
    lines.push("")
    return lines
}

/**
 * Replace exactly one section. The heading line and every byte outside the
 * section are kept, so a domain editing `## 领域回复` is never overwritten.
 */
/**
 * Locate the reply section. The heading is authored by the domain and may carry
 * a qualifier such as `## 领域回复（证据按条目归并）`, so it is matched by
 * prefix. One helper serves every reader: an exact comparison in one of them
 * silently misses the section and appends generated text after the domain's own.
 */
function findReplyIndex(lines) {
    return lines.findIndex((line) => line.trim().startsWith(REPLY_SECTION))
}

/** End of the section that starts at `start`, one past the next heading. */
function sectionEnd(lines, start) {
    for (let index = start + 1; index < lines.length; index += 1) {
        if (/^##\s+/.test(lines[index])) return index
    }
    return lines.length
}

/** The first authored `##` heading: where generated text stops and history starts. */
function firstHeadingIndex(lines) {
    return lines.findIndex((line) => /^##\s+/.test(line))
}

/**
 * The per-domain record: one file per category, rewritten from the channel.
 *
 * The coordination file answers "what is owed now"; it is deliberately short and
 * loses history as closed items are evicted. This record is the other half: every
 * message a domain ever sent or received, filed under what the move meant, so a
 * participant can find out why a decision was made without replaying the log.
 *
 * Full message bodies are written verbatim. A record that shortened them would
 * lose exactly the detail a domain reads it for.
 */
function recordEntry(message) {
    const where = `${message.from} → ${message.to}`
    const target = message.item ? ` · ${message.item} rev ${String(message.rev ?? "-")}` : ""
    const verdict = message.kind === "verdict" ? (message.ok === true ? " · accept" : ` · reject ${message.class ?? "?"}`) : ""
    const refs = message.refs?.length ? `\n- refs: ${message.refs.join(", ")}` : ""
    const run = message.run ? `\n- run: ${message.run}` : ""
    const body = message.body ? `\n\n${message.body}` : ""
    return `### #${String(message.seq)} ${message.at.slice(0, 19).replace("T", " ")} · \`${message.kind}\`\n\n- ${where}${target}${verdict}${refs}${run}${body}\n`
}

function renderCategory(channel, category, messages, seq) {
    const lines = []
    lines.push(`# ${channel} · ${CATEGORY_TITLES[category]}`)
    lines.push("")
    lines.push(
        `<!-- generated by bus.mjs from bus/${channel}.jsonl; ${String(messages.length)} message(s); do not edit by hand -->`,
    )
    lines.push("")
    if (messages.length === 0) lines.push("这一类还没有记录。")
    for (const message of messages) lines.push(recordEntry(message))
    return `${lines.join("\n").replace(/\n+$/, "")}\n`
}

/** One channel, live head first appended to its archived prefix. */
async function channelMessages(busDir, channel) {
    const archived = await readArchive(busDir, channel)
    const { messages } = await readChannel(busDir, channel)
    const seen = new Set(archived.map((message) => message.seq))
    return [...archived, ...messages.filter((message) => !seen.has(message.seq))]
}

/**
 * Every message a role took part in, across every channel, in time order.
 *
 * A domain's folder is the record of that domain, not of one file. An assignment
 * is written to the domain's channel while the evidence answering it is written
 * to the coordinator's, so filing only the channel would hide half of the
 * exchange from the participant that has to act on it. Render may also have
 * evicted a prefix, which is why the archive is read alongside the live head.
 */
async function participantTranscript(busDir, role) {
    const groupChannels = (await listGroups(busDir)).map((name) => `${GROUP_PREFIX}${name}`)
    const legacyCoordinator = existsSync(channelPath(busDir, COORDINATOR)) ? [COORDINATOR] : []
    const seen = new Set()
    const all = []
    for (const name of [...(await listChannels(busDir)), ...legacyCoordinator, ...groupChannels]) {
        for (const message of await channelMessages(busDir, name)) {
            // A broadcast belongs to its author; every other channel message belongs
            // to both of its ends.
            const involves = name.startsWith(GROUP_PREFIX) ? message.from === role : message.from === role || message.to === role
            if (!involves) continue
            const key = JSON.stringify(message)
            if (seen.has(key)) continue
            seen.add(key)
            all.push(message)
        }
    }
    return all.sort((left, right) => (left.at === right.at ? left.seq - right.seq : left.at < right.at ? -1 : 1))
}

async function writeRecord(busDir, channel, messages) {
    const dir = join(busDir, "records", channel)
    await mkdir(dir, { recursive: true })
    const counts = {}
    for (const category of Object.keys(CATEGORY_TITLES)) {
        const selected = messages.filter((message) => CATEGORY_OF_KIND[message.kind] === category)
        counts[category] = selected.length
        await writeAtomic(join(dir, `${category}.md`), renderCategory(channel, category, selected, messages.at(-1)?.seq ?? 0))
    }
    // An unknown kind would otherwise vanish from the record with no trace. Filing
    // it under its own name keeps the mistake visible instead of losing a message.
    const unknown = messages.filter((message) => !CATEGORY_OF_KIND[message.kind])
    if (unknown.length > 0) counts.other = unknown.length
    return counts
}

function replaceSection(text, heading, bodyLines) {
    const lines = text.split("\n")
    const trailing = lines.at(-1) === ""
    if (trailing) lines.pop()

    const start = lines.findIndex((line) => line.trim() === heading)

    const finish = (merged) => {
        // A file ends with one newline, not with the blank separator that used to
        // sit in front of a section this rewrite moved or removed.
        const trimmed = [...merged]
        while (trimmed.length > 0 && trimmed.at(-1) === "") trimmed.pop()
        return trailing ? `${trimmed.join("\n")}\n` : trimmed.join("\n")
    }

    const withoutSection = start === -1 ? [...lines] : [...lines.slice(0, start), ...lines.slice(sectionEnd(lines, start))]

    // The coordination section is what the domain must read first: it carries the
    // open items and the owed action. A file with no reply section used to append
    // it at the very end, behind every historical section, so the assignment was
    // written but never seen. Place it above the first authored heading instead,
    // which also carries it above `## 领域回复` when that section exists.
    const firstHeading = firstHeadingIndex(withoutSection)
    const insertAt = firstHeading === -1 ? withoutSection.length : firstHeading
    return finish([...withoutSection.slice(0, insertAt), heading, ...bodyLines, ...withoutSection.slice(insertAt)])
}

/** The domain owns this text; no rewrite may touch a byte of it. */
function replySectionOf(text) {
    const lines = text.split("\n")
    const start = findReplyIndex(lines)
    return start === -1 ? null : lines.slice(start + 1, sectionEnd(lines, start)).join("\n")
}

function describeLimits(text) {
    const lines = text.split("\n")
    const overLong = []
    for (const [index, line] of lines.entries()) {
        if (line.length > MAX_LINE_CHARS) overLong.push({ line: index + 1, chars: line.length })
    }
    const lineCount = lines.at(-1) === "" ? lines.length - 1 : lines.length
    return { lineCount, overLong, withinLimits: lineCount <= MAX_LINES && overLong.length === 0 }
}

function reportLimits(name, limits) {
    console.log(
        `${name}: ${String(limits.lineCount)} lines (limit ${String(MAX_LINES)}), ${String(limits.overLong.length)} over ${String(MAX_LINE_CHARS)} chars`,
    )
    for (const entry of limits.overLong) console.log(`  over-long line ${String(entry.line)}: ${String(entry.chars)} chars`)
    return limits.withinLimits
}

/* ------------------------------------------------------------------ */
/* archive                                                              */
/* ------------------------------------------------------------------ */

/**
 * Evict only a contiguous prefix whose items are all closed, so the live
 * channel never has a hole and the archive stays a readable transcript.
 */
function evictionBoundary(items, messages) {
    const open = openItems(items)
    if (open.length === 0) return messages.at(-1)?.seq ?? 0
    let earliestOpenSeq = Number.POSITIVE_INFINITY
    for (const message of messages) {
        const item = items.get(message.item)
        if (item && item.state === "open") earliestOpenSeq = Math.min(earliestOpenSeq, message.seq)
    }
    return earliestOpenSeq === Number.POSITIVE_INFINITY ? (messages.at(-1)?.seq ?? 0) : earliestOpenSeq - 1
}

async function archivePrefix(busDir, channel, through, messages) {
    if (through <= 0) return { archived: 0 }
    const moved = messages.filter((message) => message.seq <= through)
    if (moved.length === 0) return { archived: 0 }
    const path = archivePath(busDir, channel)
    await mkdir(dirname(path), { recursive: true })
    const existing = existsSync(path) ? await readFile(path, "utf8") : ""
    const chunk = moved.map((message) => JSON.stringify(message)).join("\n")
    const header = `\n<!-- archived from bus/${channel}.jsonl seq ${String(moved[0].seq)}-${String(moved.at(-1).seq)} -->\n`
    await writeAtomic(path, `${existing}${header}${chunk}\n`)

    const kept = messages.filter((message) => message.seq > through)
    const cursor = {
        meta: "archive-cursor",
        through,
        at: new Date().toISOString(),
        count: moved.length,
    }
    await writeAtomic(channelPath(busDir, channel), [...kept.map(toLine), toLine(cursor)].join(""))
    return { archived: moved.length }
}

/* ------------------------------------------------------------------ */
/* commands                                                             */
/* ------------------------------------------------------------------ */

/**
 * A body longer than one command line cannot travel as an argument on Windows
 * (the limit is near 32k), so the author writes it to a file and names it here.
 * A trailing newline from the editor is not part of the finding.
 */
function readBodyFile(path) {
    if (!existsSync(path)) throw new UsageError(`--body-file ${path} does not exist`)
    return readFileSync(path, "utf8").replace(/\r\n/g, "\n").replace(/\n+$/, "")
}

function buildMessage(flags) {
    const kind = requireFlag(flags, "kind")
    if (!postKinds.has(kind)) throw new UsageError(`unknown post kind ${kind}; expected one of ${[...postKinds].join(", ")}`)
    const item = optionalFlag(flags, "item")
    const fromCoordinator = coordinatorKinds.has(kind)
    const broadcast = kind === "progress"
    if (fromCoordinator && flags.as !== undefined && flags.as !== COORDINATOR)
        throw new UsageError(`${kind} is sent by the coordinator`)
    let from
    let to
    if (fromCoordinator) {
        from = COORDINATOR
        to = requireFlag(flags, "to")
    } else {
        from = requireFlag(flags, "as")
        // A broadcast is addressed to a group, not to the coordinator: every peer
        // reads it and nobody owes a reply, which is what makes progress visible
        // without turning into a second approval channel.
        to = broadcast ? `${GROUP_PREFIX}${requireFlag(flags, "group")}` : COORDINATOR
    }
    if (!broadcast && from === to) {
        throw new UsageError(`cannot address ${from} to itself`)
    }
    if (broadcast && item !== undefined) {
        throw new UsageError("progress has no --item; it reports state, it does not move an item")
    }
    // Only the kinds that answer a specific revision need one. Assignments carry
    // the revision they create; a violation describes a transgression and has no
    // revision to point at.
    const revisioned = new Set(["assign", "revise", "answer", "evidence", "verdict", "notstarted", "ack"])
    const rev = numberFlag(flags, "rev", undefined)
    if (item && rev === undefined && revisioned.has(kind)) throw new UsageError(`--rev is required for ${kind}`)
    if (kind === "evidence" && optionalFlag(flags, "run") === undefined) {
        throw new UsageError("--run is required for evidence; a conclusion without a recorded run is not evidence")
    }
    if (kind === "verdict" && flags.accept !== true && optionalFlag(flags, "reject") === undefined) {
        throw new UsageError("verdict needs --accept or --reject a|b|c")
    }
    if (kind === "verdict" && optionalFlag(flags, "reject") !== undefined) {
        const reason = optionalFlag(flags, "reject")
        if (!["a", "b", "c"].includes(reason))
            throw new UsageError("--reject takes a (wrong observable), b (derived value), or c (producer defect)")
    }
    const record = {
        at: new Date().toISOString(),
        from,
        to,
        kind,
    }
    if (item) record.item = item
    if (rev !== undefined) record.rev = rev
    if (requests.has(kind) || replies.has(kind)) {
        if (!item || rev === undefined) throw new UsageError(`${kind} needs --item and --rev`)
    }
    if (replies.has(kind) || (kind === "answer" && flags["reply-to"] !== undefined)) {
        const replyTo = Number(requireFlag(flags, "reply-to"))
        if (!Number.isSafeInteger(replyTo) || replyTo < 1) throw new UsageError("--reply-to must be a request sequence number")
        record.replyTo = replyTo
    } else if (flags["reply-to"] !== undefined) throw new UsageError(`${kind} does not decide a typed request`)
    if (kind === "verdict") record.ok = flags.accept === true
    if (kind === "verdict" && optionalFlag(flags, "reject")) record.class = optionalFlag(flags, "reject")
    const body = optionalFlag(flags, "body")
    const bodyFile = optionalFlag(flags, "body-file")
    if (body !== undefined && bodyFile !== undefined) {
        throw new UsageError("--body and --body-file are one body; pass one of them")
    }
    const bodyText = bodyFile === undefined ? body : readBodyFile(bodyFile)
    if ((requests.has(kind) || record.replyTo !== undefined) && !bodyText?.trim())
        throw new UsageError(`${kind} needs a request, reply or decision reason in --body or --body-file`)
    if (bodyText) {
        // A command line is capped near 32k on Windows, so a long finding needs a
        // file. The stored body is exactly what the author wrote: folding newlines
        // here would destroy the structure a reviewer needs to read.
        const length = bodyText.length
        if (length > MAX_BODY_CHARS) {
            throw new UsageError(
                `${bodyFile === undefined ? "--body" : "--body-file"} is ${String(length)} chars; a channel message holds ${String(MAX_BODY_CHARS)}`,
            )
        }
        record.body = bodyText
    }
    const refs = splitList(optionalFlag(flags, "refs"))
    if (refs.length > 0) record.refs = refs
    const run = optionalFlag(flags, "run")
    if (run) record.run = run
    return record
}

async function commandPost(busDir, flags) {
    const record = buildMessage(flags)
    const message = await updateChannel(busDir, storageChannelOf(record), (messages) => {
        validateDecision(record, messages)
        if (record.replyTo !== undefined && !record.body?.trim()) throw new UsageError(`${record.kind} needs a reply body`)
        if (record.item && typeof record.rev === "number") {
            const current = foldChannel(messages).get(record.item)
            if (current && record.rev < current.rev)
                throw new ConflictError(`item ${record.item} is at rev ${current.rev}; --rev ${record.rev} is stale`)
            if (record.kind === "release" && !current)
                throw new ConflictError(`item ${record.item} was never assigned; nothing to release`)
        }
        return record
    })
    // Echo what was actually written, not the flags that produced it: the record
    // carries the seq every later `--after` must use, and a caller who only sees
    // JSON has to parse it before replying to the same conversation.
    console.log(`sent ${record.kind} ${record.from} -> ${record.to} as seq ${String(message.seq)}`)
    if (message.body) console.log(message.body)
    return EXIT_OK
}

/**
 * Broadcast one progress note to a group. This is deliberately not an item move:
 * peers read it to know what they can already rely on, and nothing becomes owed.
 */
async function commandProgress(busDir, flags) {
    const group = requireFlag(flags, "group")
    const record = buildMessage({ ...flags, group, kind: "progress" })
    const message = await appendMessage(busDir, record)
    console.log(`sent progress ${record.from} -> group ${group} as seq ${String(message.seq)}`)
    if (message.body) console.log(message.body)
    return EXIT_OK
}

/**
 * Print what arrived on a role's stream, as text.
 *
 * `bus wait` blocks for the next message; `inbox` is the other half — what the
 * listener already delivered while the task was busy. Both print the same block
 * so a domain never has to open `stream/<role>.jsonl` and parse it, and a task
 * that was restarted can catch up with one command instead of a file read.
 *
 * Reading never removes anything. The stream file is the durable delivery record
 * and the fallback when the command output is gone, so "already read" is a
 * position in `stream/<role>.seen`, not a deletion. A consumer that had to
 * destroy the record to acknowledge it would leave nothing to audit.
 */
async function commandInbox(busDir, flags) {
    const role = requireFlag(flags, "as")
    const limit = numberFlag(flags, "limit", RECENT_MESSAGES)
    const advance = flags.peek !== true
    const streamDir = join(busDir, "stream")
    // The listener now keeps a readable current file; older `.jsonl` streams are
    // still read so an upgrade does not hide what a running listener delivered.
    const currentPath = join(streamDir, `${role}.md`)
    if (existsSync(currentPath)) return commandCurrent(busDir, { ...flags, as: role })
    const streamPath = join(streamDir, `${role}.jsonl`)
    const seenPath = join(streamDir, `${role}.seen`)
    if (!existsSync(streamPath)) {
        console.log(`inbox ${role}: no listener has delivered anything yet (${currentPath} is absent)`)
        return EXIT_OK
    }
    const raw = await readFile(streamPath, "utf8")
    const messages = []
    for (const line of raw.split("\n")) {
        if (line.trim() === "") continue
        try {
            messages.push(JSON.parse(line))
        } catch {
            throw new ConflictError(`corrupt stream line in ${streamPath}`)
        }
    }
    if (messages.length === 0) {
        console.log(`inbox ${role}: empty`)
        return EXIT_OK
    }
    let seen = 0
    if (existsSync(seenPath)) {
        const stored = Number((await readFile(seenPath, "utf8")).trim())
        if (Number.isFinite(stored) && stored > 0) seen = Math.min(stored, messages.length)
    }
    const unread = messages.slice(seen)
    if (unread.length === 0) {
        console.log(`inbox ${role}: ${String(messages.length)} message(s) on record, all already read`)
        return EXIT_OK
    }
    const shown = unread.slice(-limit)
    for (const message of shown) console.log(`${describeMessage(message)}\n`)
    console.log(
        `inbox ${role}: ${String(shown.length)} of ${String(unread.length)} unread shown · ` +
            `${String(messages.length)} on record · read through line ${String(advance ? messages.length : seen)}`,
    )
    // The record stays whole; only the read position moves. `--peek` leaves it
    // where it was, which is how a task re-reads the same batch after a restart.
    if (advance) await writeAtomic(seenPath, `${String(messages.length)}\n`)
    return EXIT_OK
}

/** One pasted copy of a message: header, blank line, then the body with its own newlines. */
function messageBlock(message) {
    const revision = message.item ? ` ${message.item} r${String(message.rev ?? "-")}` : ""
    const verdict = message.kind === "verdict" ? (message.ok === true ? " accept" : ` reject ${message.class ?? "?"}`) : ""
    const head = `## #${String(message.seq ?? "?")} ${message.kind} ${message.from} -> ${message.to ?? "-"}${revision}${verdict}`
    const lines = [head, "", `at ${message.at ?? "-"}`]
    if (message.channel) lines.push(`channel ${message.channel}`)
    if (message.replyTo) lines.push(`reply-to ${message.replyTo}`)
    if (Array.isArray(message.refs) && message.refs.length > 0) lines.push(`refs ${message.refs.join(", ")}`)
    if (message.run) lines.push(`run ${message.run}`)
    lines.push("")
    lines.push(message.body ?? "(no body)")
    return `${lines.join("\n")}\n`
}

/** Parse a current-message file back into messages, oldest first. */
function readBlocks(text) {
    const messages = []
    for (const chunk of text.split(/^## (?=#\d+ \S+ \S+ -> \S+)/m).slice(1)) {
        const header = chunk.split("\n", 1)[0].trim()
        const match = /^#(\d+) (\S+) (\S+) -> (\S+)(?: (\S+) r(\S+))?( accept| reject \S+)?$/.exec(header)
        if (!match) throw new ConflictError(`unreadable current-message header: ${header}`)
        const [, seq, kind, from, to, item, rev, verdict] = match
        const lines = chunk.split("\n")
        const metaStart = lines[1] === "" ? 2 : 1
        let bodyAt = lines.indexOf("", metaStart)
        const metaProbe = lines.slice(metaStart, bodyAt === -1 ? lines.length : bodyAt)
        const hasMeta = metaProbe.some(
            (line) =>
                line.startsWith("at ") || line.startsWith("channel ") || line.startsWith("run ") || line.startsWith("refs "),
        )
        if (bodyAt === -1) bodyAt = hasMeta ? lines.length : metaStart - 1
        const body = lines
            .slice(bodyAt + 1)
            .join("\n")
            .replace(/\n+$/, "")
        const message = { seq: Number(seq), kind, from, to, body }
        if (item) message.item = item
        if (rev !== undefined && rev !== "" && rev !== "-" && Number.isFinite(Number(rev))) {
            message.rev = Number(rev)
        }
        if (verdict === " accept") message.ok = true
        if (verdict?.startsWith(" reject") === true) message.ok = false
        for (const line of lines.slice(metaStart, bodyAt)) {
            if (line.startsWith("at ")) message.at = line.slice(3)
            if (line.startsWith("channel ")) message.channel = line.slice(8)
            if (line.startsWith("reply-to ")) message.replyTo = Number(line.slice(9))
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
 * Print a role's current messages and keep that file readable.
 *
 * The current file is for reading: each message is pasted in full, with its own
 * newlines intact, so a body that spans lines survives. It is not the archive.
 * When it outgrows its budget the oldest messages move to
 * `stream/<role>.history.jsonl` — the appender that survives trimming — and a
 * marked line records where the current file now begins. Nothing is deleted:
 * the history holds the same messages in the form a machine can re-read, and
 * `--all` prints it again.
 */
async function commandCurrent(busDir, flags) {
    const role = requireFlag(flags, "as")
    const keep = Math.max(1, numberFlag(flags, "keep", CURRENT_MESSAGES))
    const includeHistory = flags.all === true
    const streamDir = join(busDir, "stream")
    const currentPath = join(streamDir, `${role}.md`)
    const historyPath = join(streamDir, `${role}.history.jsonl`)
    if (!existsSync(currentPath)) {
        console.log(`current ${role}: nothing delivered yet (${currentPath} is absent)`)
        return EXIT_OK
    }
    const messages = readBlocks(await readFile(currentPath, "utf8"))
    const archived = messages.length > keep ? messages.slice(0, messages.length - keep) : []
    const kept = archived.length > 0 ? messages.slice(-keep) : messages
    if (archived.length > 0) {
        const lines = archived.map((message) => JSON.stringify({ ...message, archivedFrom: `${role}.md` })).join("\n")
        const existing = existsSync(historyPath) ? await readFile(historyPath, "utf8") : ""
        await writeAtomic(historyPath, `${existing}${existing === "" || existing.endsWith("\n") ? "" : "\n"}${lines}\n`)
        const marker = `<!-- ${String(archived.length)} message(s) archived to ${basename(historyPath)}; current keeps the latest ${String(keep)} -->\n`
        await writeAtomic(currentPath, `${marker}${kept.map(messageBlock).join("")}`)
    }
    if (includeHistory && existsSync(historyPath)) {
        for (const line of (await readFile(historyPath, "utf8")).split("\n")) {
            if (line.trim() === "") continue
            console.log(`${describeMessage(JSON.parse(line))}\n`)
        }
    }
    for (const message of kept) console.log(describeMessage(message))
    console.log(
        `current ${role}: ${String(kept.length)} current` +
            (archived.length > 0 ? `, ${String(archived.length)} archived just now` : "") +
            (includeHistory ? " · history included above" : ""),
    )
    return EXIT_OK
}

/**
 * Forward one message to a group so the whole batch learns it at once.
 *
 * Point-to-point traffic is deliberate: a finding reported to the coordinator is
 * not automatically a finding for five other domains. But a *state* change is,
 * and the two got confused: a domain waiting for a peer's verdict had no way to
 * learn that the peer's work was finished, because that fact only ever travelled
 * on the peer's own channel. Board-style reporting was the wrong answer — it asks
 * everyone to poll a summary. Forwarding keeps one authority (the coordinator)
 * deciding what the batch needs to know, and delivers it on the channel every
 * listener already watches.
 *
 * The forwarded body quotes the original rather than restating it, so the peer's
 * own words survive; `--refs` points back at the original channel and seq.
 */
async function commandRelay(busDir, flags) {
    const group = requireFlag(flags, "group")
    const fromSeq = numberFlag(flags, "seq", undefined)
    const channel = optionalFlag(flags, "channel")
    if (fromSeq === undefined || channel === undefined) {
        throw new UsageError("relay needs --channel <ch> --seq <n>; it forwards a message that already exists")
    }
    const { messages, archivedThrough } = await readChannel(busDir, channel)
    const archived = fromSeq <= archivedThrough ? await readArchive(busDir, channel) : []
    const original = [...archived, ...messages].find((message) => message.seq === fromSeq)
    if (original === undefined) throw new ConflictError(`no #${String(fromSeq)} on channel ${channel}`)
    const note = optionalFlag(flags, "note")
    const header = `${original.kind} ${original.from} -> ${original.to ?? "-"}${original.item ? ` ${original.item} r${String(original.rev ?? "-")}` : ""}`
    const quoted = [`forwarded: ${header}`, `from: ${channel} #${String(fromSeq)}`]
    if (note) quoted.push("", note)
    quoted.push("", "--- original ---", original.body ?? "(no body)")
    const record = {
        at: new Date().toISOString(),
        from: COORDINATOR,
        to: `${GROUP_PREFIX}${group}`,
        kind: "progress",
        refs: [`${channel}#${String(fromSeq)}`],
        body: quoted.join("\n"),
    }
    const message = await appendMessage(busDir, record)
    console.log(`relayed ${channel} #${String(fromSeq)} to group ${group} as seq ${String(message.seq)}`)
    return EXIT_OK
}

async function commandGroups(busDir, flags) {
    const only = optionalFlag(flags, "group")
    const groups = only ? [only] : await listGroups(busDir)
    if (groups.length === 0) {
        console.log("no groups yet")
        return EXIT_OK
    }
    for (const name of groups) {
        const { messages } = await readChannel(busDir, `${GROUP_PREFIX}${name}`)
        const seq = messages.at(-1)?.seq ?? 0
        console.log(`${name}: seq ${String(seq)}, ${String(messages.length)} messages`)
        for (const message of messages.slice(-RECENT_MESSAGES)) {
            const body = message.body ? ` — ${message.body.replace(/\s+/g, " ")}` : ""
            console.log(`  #${String(message.seq)} ${message.from}${body}`)
        }
    }
    return EXIT_OK
}

async function commandStatus(busDir, flags) {
    const all = flags.all === true
    const channel = optionalFlag(flags, "channel")
    const channels = all ? await listChannels(busDir) : channel ? [channel] : []
    if (channels.length === 0) throw new UsageError("status needs --channel <ch> or --all")
    for (const name of channels) {
        const { messages, archivedThrough } = await readChannel(busDir, name)
        const items = foldChannel(messages)
        const open = openItems(items)
        const seq = messages.at(-1)?.seq ?? 0
        console.log(`${name}: seq ${String(seq)}, archived through ${String(archivedThrough)}, ${String(open.length)} open`)
        for (const item of open) {
            console.log(
                `  ${item.item} rev ${String(item.rev)} — ${item.owedBy ?? "-"} owes next (last: ${item.lastKind ?? "-"})`,
            )
            if (item.lastBody) console.log(`    ${item.lastBody.replace(/\s+/g, " ")}`)
        }
    }
    return EXIT_OK
}

async function commandResume(busDir, flags) {
    const role = requireFlag(flags, "as")
    const channels = await listChannels(busDir)
    if (channels.length === 0) {
        console.log("no channels yet")
        return EXIT_OK
    }
    for (const name of channels) {
        const { messages, archivedThrough } = await readChannel(busDir, name)
        const items = foldChannel(messages)
        const open = openItems(items)
        const mine = open.filter(
            (item) => item.owedBy !== null && (role === COORDINATOR ? item.owedBy === COORDINATOR : item.owedBy === name),
        )
        const seq = messages.at(-1)?.seq ?? 0
        console.log(
            `${name}: seq ${String(seq)} · archived ${String(archivedThrough)} · open ${String(open.length)} · owed by you ${String(mine.length)}`,
        )
        for (const item of mine) console.log(`  you owe: ${item.item} rev ${String(item.rev)} (after ${item.lastKind ?? "-"})`)
        for (const item of open.filter((entry) => !mine.includes(entry)))
            console.log(`  other:  ${item.item} rev ${String(item.rev)} — ${item.owedBy ?? "-"}`)
        const recent = messages.slice(-RECENT_MESSAGES)
        for (const message of recent)
            console.log(
                `  #${String(message.seq)} ${message.from}->${message.to} ${message.kind}${message.item ? ` ${message.item}@${String(message.rev ?? "")}` : ""}`,
            )
    }
    return EXIT_OK
}

async function commandRender(busDir, flags) {
    const channel = requireFlag(flags, "channel")
    const { items, refreshed } = await withLock(busDir, async () => {
        const { messages, archivedThrough } = await readChannel(busDir, channel)
        const items = foldChannel(messages)
        let boundary = evictionBoundary(items, messages)
        for (const seq of pendingRequests(messages).keys()) boundary = Math.min(boundary, seq - 1)
        const wait = activeWait(messages)
        if (wait) boundary = Math.min(boundary, wait.seq - 1)
        if (boundary > archivedThrough) await archivePrefix(busDir, channel, boundary, messages)
        return { items, refreshed: await readChannel(busDir, channel) }
    })
    const seq = refreshed.messages.at(-1)?.seq ?? refreshed.archivedThrough
    const section = renderSection(channel, items, refreshed.archivedThrough, seq)

    const view = [
        "\n",
        ...section,
        "## 最近消息",
        "",
        ...refreshed.messages
            .slice(-VISIBLE_ITEMS)
            .map(
                (message) =>
                    `- #${String(message.seq)} ${message.from}→${message.to} \`${message.kind}\`${message.item ? ` ${message.item} r${String(message.rev ?? "")}` : ""}${message.body ? ` — ${message.body.replace(/\s+/g, " ").replace(/\|/g, "\\|").slice(0, ROW_BODY_CHARS)}` : ""}`,
            ),
        "",
    ].join("\n")
    const viewPath = join(busDir, `${channel}.md`)
    await writeAtomic(viewPath, view)

    const coordPath = coordinationPath(busDir, channel)
    const existing = existsSync(coordPath)
        ? await readFile(coordPath, "utf8")
        : `# COORD-${channel}\n\n${COORD_SECTION}\n\n${REPLY_SECTION}\n`
    const updated = replaceSection(existing, COORD_SECTION, section)

    // The reply section is the domain's own text, so a rewrite that alters it is a
    // defect in this script, not a normal outcome. Blank separator lines around a
    // section are structural, not content, so a section that has to move is
    // compared on what the domain actually wrote.
    const replyBefore = replySectionOf(existing)
    const replyAfter = replySectionOf(updated)
    if (replyBefore !== null && replyBefore.trim() !== replyAfter?.trim()) {
        throw new ConflictError("rewriting the coordination section would change the reply section; refusing to write")
    }

    await writeAtomic(coordPath, updated)

    const transcript = await participantTranscript(busDir, channel)
    const counts = await writeRecord(busDir, channel, transcript)
    const filed = Object.entries(counts)
        .map(([category, count]) => `${category} ${String(count)}`)
        .join(", ")

    const limits = describeLimits(updated)
    const within = reportLimits(`COORD-${channel}.md`, limits)
    console.log(`wrote ${viewPath} and ${coordPath}; archived through ${String(refreshed.archivedThrough)}`)
    console.log(`record ${join(busDir, "records", channel)}: ${String(transcript.length)} message(s) — ${filed}`)
    return within ? EXIT_OK : 1
}

/**
 * This marker describes only the foreground waiter, never the resident listener.
 *
 * `wait` used to block inside its own process and write nothing, so a domain
 * that had entered a foreground wait was indistinguishable from a domain that
 * had ended its turn. The coordinator then polled until its own timeout, which
 * is exactly the guessing this file exists to remove. The marker file is the
 * signal: it carries who is waiting, since when, and what it is waiting for.
 */
function waitingPath(busDir, role) {
    return join(busDir, "stream", `${role}.waiting.json`)
}

async function writeWaiting(busDir, role, after, kinds, group, reason) {
    const path = waitingPath(busDir, role)
    await mkdir(dirname(path), { recursive: true })
    await writeAtomic(
        path,
        `${JSON.stringify({
            meta: "waiting",
            role,
            since: new Date().toISOString(),
            pid: process.pid,
            after,
            for: kinds,
            reason,
            ...(group === undefined ? {} : { group }),
        })}\n`,
    )
    return path
}

async function clearWaiting(busDir, role) {
    await rm(waitingPath(busDir, role), { force: true })
}

async function readWaiting(busDir, role) {
    const path = waitingPath(busDir, role)
    if (!existsSync(path)) return undefined
    try {
        return JSON.parse(await readFile(path, "utf8"))
    } catch {
        return undefined
    }
}

async function hasListener(busDir, role) {
    const { label } = await listenerStatus(busDir, role)
    if (label === "listening") return true
    console.error(
        `wait: ${role} background listener ${label}. Restore one resident bus-daemon.mjs (background: true, timeout: 0), verify presence and read current before resuming the original wait.`,
    )
    return false
}

async function commandWait(busDir, flags, probe = false) {
    const entered = performance.now()
    const role = requireFlag(flags, "as")
    const automatic = role === COORDINATOR && flags.after === undefined
    const requestedReply = numberFlag(flags, "reply-to", undefined)
    if (!automatic && flags.after === undefined && requestedReply === undefined)
        throw new UsageError("supply --after or --reply-to for a domain wait")
    if (automatic && (flags.for || flags.channel || flags.group)) throw new UsageError("use --after for a filtered wait")
    const after = numberFlag(flags, "after", requestedReply ?? 0)
    const cursorFile = join(busDir, "stream", "coordinator.wait-cursors.json")
    const cursors = automatic && existsSync(cursorFile) ? JSON.parse(await readFile(cursorFile, "utf8")) : {}
    const timeout = probe ? Math.min(numberFlag(flags, "timeout", 0), MAX_PROBE_SECONDS) : FOREGROUND_WAIT_SECONDS
    const heartbeat = numberFlag(flags, "heartbeat", Number.POSITIVE_INFINITY)
    const wanted = splitList(optionalFlag(flags, "for"))
    const defaultKinds = role === COORDINATOR ? [...domainKinds, "waiting"] : [...coordinatorKinds]
    const kinds = wanted.length > 0 ? wanted : defaultKinds
    for (const kind of kinds) {
        if (!deliveryKinds.has(kind)) throw new UsageError(`--for has unknown kind ${kind}`)
    }
    // A wait is a claim on somebody else's attention, so it has to say what it is
    // for. Without a reason a peer sees only "blocked since 6m", which is the same
    // information the timeout gave the coordinator after the wait was already wasted.
    const reason = requireFlag(flags, "reason")
    if (reason.trim() === "") throw new UsageError("--reason cannot be blank")
    // A domain may legitimately wait before its channel exists: the coordinator
    // creates it with the first assignment. Refusing here would push the domain
    // into ending its turn to wait, which is the behaviour this script exists to
    // remove. Wait for the channel instead.
    const group = optionalFlag(flags, "group")
    const channelOpt = optionalFlag(flags, "channel")
    if (group && channelOpt) throw new UsageError("use either --group or --channel, not both")
    if (role !== COORDINATOR && channelOpt && channelOpt !== role) {
        throw new UsageError(`${role} may only wait on its own channel or a --group channel`)
    }
    // `--group` narrows the wait to a broadcast channel; without it a participant
    // watches what is addressed to it, which is what keeps assignment traffic
    // from being buried under peer progress.
    if (role !== COORDINATOR) await mkdir(busDir, { recursive: true })

    // Announcing the wait is what makes it observable. A coordinator watching
    // only its own channel otherwise cannot tell "domain is waiting on me" from
    // "domain ended its turn", and has to poll to its own timeout.
    let replyTo = requestedReply
    if (role !== COORDINATOR && !group && (replyTo !== undefined || after > 0)) {
        const seq = replyTo ?? after
        const messages = await readAfter(busDir, role, seq - 1)
        const original = messages[0]
        const request =
            original?.seq === seq && original.from === role && (original.kind === "question" || requests.has(original.kind))
        if (request) {
            // Only a typed request — one that named an item and revision — can be answered
            // through `--reply-to`. A question posted without them has no typed reply to
            // match, so pinning it would hide every plain answer and leave the wait asleep;
            // such a wait must accept the next message addressed to the role instead.
            //
            // A fresh --after can be an idle cursor. A resumed wait, however, keeps its
            // original correlation across unrelated assignments and an answer in the gap.
            const typed = original.item !== undefined && typeof original.rev === "number"
            if (typed && requestedReply === undefined) {
                const prior = messages.findLast((message) => message.kind === "waiting")
                const resume =
                    prior?.criteria.replyTo === seq &&
                    prior.criteria.after === after &&
                    (pendingRequests(messages).has(seq) ||
                        messages.some((message) => message.replyTo === seq && kinds.includes(message.kind)))
                const received = messages.some(
                    (message) => message.from !== role && (message.to === role || String(message.to ?? "").startsWith("group:")),
                )
                if (resume || !received) replyTo = seq
            }
        } else if (requestedReply !== undefined) throw new UsageError(`no matching outgoing request at ${role}#${seq}`)
    }
    // A bounded diagnostic can inspect an offline channel. Never park a Task on one.
    if (!probe && !(await hasListener(busDir, role))) return EXIT_REFUSED
    const criteria = { after, kinds, group, replyTo }
    if (role !== COORDINATOR) await beginWait(busDir, role, criteria, reason)
    await writeWaiting(busDir, role, after, kinds, group, reason)
    console.log(`waiting as ${role}: ${reason}`)
    const startedAt = Date.now()
    const started = probe ? performance.now() : entered
    let lastBeat = 0
    let lastReminder = 0
    try {
        for (;;) {
            if (!probe && !(await hasListener(busDir, role))) return EXIT_REFUSED
            const channels = group
                ? [`${GROUP_PREFIX}${group}`]
                : channelOpt
                  ? [channelOpt]
                  : role === COORDINATOR
                    ? await listChannels(busDir)
                    : [role]
            for (const name of channels) {
                const position = automatic ? (cursors[name] ?? 0) : after
                const messages = await readAfter(busDir, name, position)
                for (const message of messages) {
                    const control = message.to === role && (message.kind === "unwait" || message.kind === "dismiss")
                    if (!control && !matchesWait(message, role, criteria)) continue
                    if (group && role !== COORDINATOR)
                        await updateChannel(busDir, role, (latest) => {
                            const wait = activeWait(latest)
                            if (wait?.criteria.group === group)
                                return { kind: "wait-ended", from: role, to: role, waitSeq: wait.seq }
                        })
                    if (automatic) {
                        cursors[name] = message.seq
                        await writeAtomic(cursorFile, JSON.stringify(cursors))
                    }
                    console.log(describeMessage({ ...message, channel: name }))
                    if (message.kind === "unwait" || (replyTo !== undefined && message.kind === "dismiss")) return EXIT_CANCELLED
                    return EXIT_OK
                }
            }
            if (!existsSync(waitingPath(busDir, role))) {
                // The coordinator can end anybody's wait, and the blocked process has to
                // learn that instead of sitting out its timeout: the reason the answer is
                // not coming is more useful than three more minutes of silence.
                console.error(`wait cancelled for ${role}`)
                return EXIT_CANCELLED
            }
            if (role !== COORDINATOR) {
                const { messages } = await readChannel(busDir, role)
                const notice = messages.findLast((message) => message.kind === "reminder" && Date.parse(message.at) >= startedAt)
                if (notice && notice.seq > lastReminder && activeWait(messages)?.seq === notice.waitSeq) {
                    console.log(describeMessage(notice))
                    lastReminder = notice.seq
                }
            }
            // Check delivery and cancellation first. Expiry ends only this foreground invocation.
            const elapsed = performance.now() - started
            if (elapsed >= timeout * 1000) {
                console.error(
                    probe
                        ? `wait: no message after seq ${String(after)} within ${String(timeout)}s`
                        : `wait: ${role} foreground interval elapsed (${timeout}s); no message consumed. Read current and resume the same wait if still blocked.`,
                )
                return EXIT_TIMEOUT
            }
            if (elapsed - lastBeat >= heartbeat * 1000) {
                lastBeat = elapsed
                console.error(`waiting ${String(Math.round(elapsed / 1000))}s/${String(timeout)}s seq=${String(after)}`)
            }
            await sleep(Math.min(2000, timeout * 1000 - elapsed))
        }
    } finally {
        await clearWaiting(busDir, role)
    }
}

/**
 * Report who is blocked right now, and how long they have been blocked.
 *
 * `presence` answers "is a listener alive"; this answers "is it stuck on me".
 * The second question is the one that used to be unanswerable without waiting
 * for a timeout, so it gets its own command rather than a flag.
 */
async function commandWaiting(busDir, flags) {
    if (flags.pending === true) {
        for (const role of await listChannels(busDir)) {
            const wait = activeWait((await readChannel(busDir, role)).messages)
            if (wait) console.log(`${role} since ${wait.at} (#${wait.seq}): ${wait.body}`)
        }
        return EXIT_OK
    }
    const dir = join(busDir, "stream")
    const names = existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith(".waiting.json")) : []
    const roles = names.map((name) => name.slice(0, -".waiting.json".length)).sort()
    if (roles.length === 0) {
        console.log("waiting: nobody is blocked on the bus")
        return EXIT_OK
    }
    const now = Date.now()
    for (const role of roles) {
        const marker = await readWaiting(busDir, role)
        if (marker === undefined) {
            console.log(`${role}: foreground wait marker unreadable`)
            continue
        }
        const seconds = Math.max(0, Math.round((now - Date.parse(marker.since)) / 1000))
        const kinds = Array.isArray(marker.for) ? marker.for.join(",") : "?"
        const { label } = await listenerStatus(busDir, role)
        console.log(
            `${role}: waiting ${String(seconds)}s on ${kinds} after seq ${String(marker.after)} (pid ${String(marker.pid)}); background: ${label}`,
        )
        // The reason is what a peer acts on; the kinds and the seq only say what shape
        // of message would end the wait.
        if (typeof marker.reason === "string" && marker.reason !== "") console.log(`  ${marker.reason}`)
    }
    return EXIT_OK
}

/**
 * End a wait from outside.
 *
 * A domain runs `wait` in its own foreground process, so nothing it does can end
 * somebody else's wait — and the coordinator is the one party that has to be able
 * to say "stop waiting, the answer you wanted is not coming, do this instead".
 * The marker is removed here; the blocked process notices on its next poll and
 * returns with its own explanation rather than sitting out the timeout.
 *
 * A domain may end only its own wait: releasing a peer's would silently deprive
 * that peer of the message it is waiting for.
 */
async function commandUnwait(busDir, flags) {
    const actor = requireFlag(flags, "as")
    const target = optionalFlag(flags, "to") ?? actor
    if (target !== actor && actor !== COORDINATOR) {
        throw new UsageError(`only ${COORDINATOR} can end another role's wait; ${actor} may only end its own`)
    }
    const marker = await readWaiting(busDir, target)
    const note = optionalFlag(flags, "reason") ?? "wait cancelled"
    const ended =
        target === COORDINATOR
            ? undefined
            : await updateChannel(busDir, target, (messages) => {
                  const wait = activeWait(messages)
                  if (wait || marker)
                      return { kind: "unwait", from: actor, to: target, body: `${actor} ended the wait of ${target}: ${note}` }
              })
    if (marker) await clearWaiting(busDir, target)
    console.log(ended?.body ?? `unwait ${target}: ${marker ? note : "not waiting"}`)
    return EXIT_OK
}

/**
 * A listener's per-channel positions, short enough for one presence line.
 */
function formatCursors(cursors) {
    if (cursors === null || typeof cursors !== "object") return ""
    const parts = Object.entries(cursors)
        .filter(([, seq]) => typeof seq === "number")
        .map(([channel, seq]) => `${channel}=${String(seq)}`)
    return parts.join(" ")
}

async function commandPresence(busDir, flags) {
    const only = optionalFlag(flags, "as")
    const staleSeconds = numberFlag(flags, "stale", 20)
    const dir = join(busDir, "stream")
    const entries = existsSync(dir) ? (await readdir(dir)).filter((name) => name.endsWith(".status.json")) : []
    // A role with an assignment but no listener has no status file yet.
    const known = entries.map((name) => name.slice(0, -".status.json".length))
    const roles = only ? [only] : [...new Set([COORDINATOR, ...(await listChannels(busDir)), ...known])].sort()
    let missing = 0
    for (const role of roles) {
        const { status, label, age } = await listenerStatus(busDir, role, staleSeconds)
        if (label !== "listening") missing += 1
        if (!status) {
            console.log(`${role}: ${label}`)
            continue
        }
        const cursors = formatCursors(status.cursors)
        console.log(
            `${role}: ${label} pid=${String(status.pid)}${cursors === "" ? "" : ` at ${cursors}`}` +
                `${status.emitted === undefined ? "" : ` emitted=${String(status.emitted)}`} updated ${String(age)}s ago`,
        )
    }
    if (missing === 0) return EXIT_OK
    // The start line is part of the answer: a role that is not listening needs
    // the exact command, not a description of the mechanism. The read side names
    // the command too, so nobody has to learn that the message files exist.
    const here = dirname(fileURLToPath(import.meta.url))
    console.log(
        `start a listener with: node ${join(here, "bus-daemon.mjs")} --bus ${busDir} --as <role> ` +
            `(execute_command with background: true, timeout: 0), then read what it delivered with: ` +
            `node ${join(here, basename(fileURLToPath(import.meta.url)))} --bus ${busDir} current --as <role>`,
    )
    return EXIT_REFUSED
}

async function commandMayFinish(busDir, flags) {
    const role = requireFlag(flags, "as")
    const channels = role === COORDINATOR ? await listChannels(busDir) : [role]
    const blockers = []
    for (const name of channels) {
        const { messages } = await readChannel(busDir, name)
        const items = foldChannel(messages)
        // An item-scoped release retires that item only. The channel is released by
        // a release that names no item; conflating the two would let a single
        // accepted item stand in for the whole workstream.
        //
        // Accepting a batch and ending the task are separate decisions. `release`
        // settles items but keeps the task alive, so work discovered later can be
        // assigned to the same participant. Only `dismiss` ends the task, which is
        // why the finish gate reads it and not the release.
        // Both decisions outlive eviction: `archivePrefix` moves a closed prefix into
        // the archive, so a channel that rendered its own release would otherwise be
        // unable to finish. The archive holds the same records, so it answers for the
        // retired part of this channel here.
        const retired = await readArchive(busDir, name)
        const recorded = [...retired, ...messages]
        const released = recorded.some((message) => message.kind === "release" && message.item === undefined)
        const dismissed = recorded.some((message) => message.kind === "dismiss")
        const open = openItems(items)
        for (const request of pendingRequests(messages).values())
            blockers.push(`${name}: ${request.kind} #${request.seq} awaits a decision`)
        if (!dismissed) {
            blockers.push(
                released
                    ? `${name}: batch released but task not dismissed; run dismiss --to ${name} when no further work will be assigned`
                    : `${name}: no channel release recorded`,
            )
        }
        for (const item of open)
            blockers.push(`${name}: ${item.item} rev ${String(item.rev)} still open, ${item.owedBy ?? "-"} owes next`)
    }
    if (blockers.length > 0) {
        console.error(`may-finish: refused for ${role}`)
        for (const blocker of blockers) console.error(`  ${blocker}`)
        return EXIT_REFUSED
    }
    console.log(`may-finish: ${role} is released and has no open item`)
    return EXIT_OK
}

async function commandViolations(busDir, flags) {
    const channel = optionalFlag(flags, "as") ?? optionalFlag(flags, "channel")
    const channels = flags.all === true ? await listChannels(busDir) : channel ? [channel] : []
    if (channels.length === 0) throw new UsageError("violations needs --as <ch> or --all")
    for (const name of channels) {
        const { messages } = await readChannel(busDir, name)
        const found = messages.filter((message) => message.kind === "violation")
        console.log(`${name}: ${String(found.length)} violation(s)`)
        for (const message of found) console.log(`  #${String(message.seq)} ${message.item ?? "-"} — ${message.body ?? ""}`)
    }
    return EXIT_OK
}

async function commandShow(busDir, flags) {
    const channel = requireFlag(flags, "channel")
    const { messages, archivedThrough } = await readChannel(busDir, channel)
    const item = optionalFlag(flags, "item")
    const selected = item ? messages.filter((message) => message.item === item) : messages
    console.log(
        `${channel}: seq ${String(messages.at(-1)?.seq ?? 0)}, archived through ${String(archivedThrough)}, ${String(selected.length)} message(s) shown`,
    )
    for (const message of selected) console.log(JSON.stringify(message))
    return EXIT_OK
}

async function commandGate(busDir, flags) {
    const channel = requireFlag(flags, "to")
    const needs = splitList(requireFlag(flags, "needs"))
    if (needs.length === 0) throw new UsageError("--needs takes at least one <producer>:<port> entry")
    for (const need of needs) {
        if (!need.includes(":")) throw new UsageError(`--needs entry must be <producer>:<port>, got ${need}`)
    }
    const record = buildMessage({
        ...flags,
        kind: "notstarted",
        item: requireFlag(flags, "item"),
        rev: String(numberFlag(flags, "rev", 1)),
        body: `not started; needs ${needs.join(", ")}`,
        as: optionalFlag(flags, "as") ?? channel,
    })
    record.from = channel
    record.to = COORDINATOR
    await appendMessage(busDir, record)
    console.log(`recorded not-started for ${channel}; the item is not waiting, it has not begun`)
    return EXIT_GATE
}

/* ------------------------------------------------------------------ */
/* selftest                                                             */
/* ------------------------------------------------------------------ */

async function commandSelftest() {
    const root = join(tmpdir(), `bus-selftest-${String(process.pid)}`)
    const bus = join(root, "parallel", "bus")
    await mkdir(bus, { recursive: true })
    const script = resolve(process.argv[1])
    const failures = []

    const run = (args, options = {}) =>
        new Promise((done) => {
            const child = spawn(process.execPath, [script, "--bus", bus, ...args], { cwd: root, ...options })
            let out = ""
            let err = ""
            child.stdout.on("data", (chunk) => {
                out += chunk
            })
            child.stderr.on("data", (chunk) => {
                err += chunk
            })
            child.on("close", (code) => done({ code, out, err }))
        })

    const check = async (name, fn) => {
        try {
            await fn()
            console.log(`ok - ${name}`)
        } catch (error) {
            failures.push(`${name}: ${error instanceof Error ? error.message : String(error)}`)
            console.log(`fail - ${name}`)
        }
    }

    const expect = (condition, message) => {
        if (!condition) throw new Error(message)
    }

    // Assert the record the channel holds, not the shape of stdout: the printed
    // form is for a reader, the file is the fact. Tests that parse stdout only
    // pin the presentation, so changing how a message is shown would look like a
    // protocol change.
    const lastMessage = async (channel) => {
        const text = await readFile(join(bus, `${channel}.jsonl`), "utf8")
        const lines = text.split("\n").filter((line) => line.trim() !== "")
        return JSON.parse(lines.at(-1))
    }

    await check("post appends seq 1", async () => {
        const result = await run([
            "post",
            "--to",
            "P01",
            "--kind",
            "assign",
            "--item",
            "P01-01",
            "--rev",
            "1",
            "--body",
            "wire the port",
        ])
        expect(result.code === 0, `exit ${String(result.code)}: ${result.err}`)
        expect((await lastMessage("P01")).seq === 1, "seq was not 1")
    })

    await check("post prints the body, not just a seq", async () => {
        const result = await run([
            "post",
            "--to",
            "P01",
            "--kind",
            "assign",
            "--item",
            "P01-01",
            "--rev",
            "1",
            "--body",
            "wire the port",
        ])
        expect(result.code === 0, `exit ${String(result.code)}: ${result.err}`)
        expect(result.out.includes("wire the port"), "the reply did not echo what was written")
        // The seq is required, its exact value is not: pinning "seq 1" would make
        // this case fail whenever an earlier case wrote first, which is a fixture
        // detail, not the behaviour under test.
        expect(/seq \d+/.test(result.out), `the reply did not name the seq: ${result.out}`)
    })

    await check("stale rev is refused", async () => {
        await run(["post", "--to", "P01", "--kind", "revise", "--item", "P01-01", "--rev", "2", "--body", "second"])
        const stale = await run([
            "post",
            "--to",
            "P01",
            "--kind",
            "revise",
            "--item",
            "P01-01",
            "--rev",
            "1",
            "--body",
            "backwards",
        ])
        expect(stale.code === EXIT_USAGE, `expected exit ${String(EXIT_USAGE)}, got ${String(stale.code)}`)
    })

    await check("evidence requires a run", async () => {
        const missing = await run([
            "post",
            "--kind",
            "evidence",
            "--as",
            "P01",
            "--item",
            "P01-01",
            "--rev",
            "2",
            "--body",
            "done",
        ])
        expect(missing.code === EXIT_USAGE, `expected exit ${String(EXIT_USAGE)}, got ${String(missing.code)}`)
    })

    // The skills teach these verbs by name. If a verb and its `post --kind` spelling
    // ever diverge, an instruction becomes a usage error at the domain instead of a
    // message, which is exactly how a channel ends up with prose receipts only.
    await check("a named verb writes the same record as post --kind", async () => {
        const verb = await run(["ack", "--as", "P01", "--item", "P01-01", "--rev", "2", "--body", "started"])
        expect(verb.code === 0, `ack exit ${String(verb.code)}: ${verb.err}`)
        const written = await lastMessage("P01")
        expect(written.kind === "ack", `ack wrote kind ${String(written.kind)}`)
        expect(written.from === "P01" && written.to === COORDINATOR, "ack did not address the coordinator from the domain")

        const asked = await run(["ask", "--as", "P01", "--item", "P01-01", "--rev", "2", "--body", "which port"])
        expect(asked.code === 0, `ask exit ${String(asked.code)}: ${asked.err}`)
        expect((await lastMessage("P01")).kind === "question", "ask did not write a question")
        const qStatus = await run(["status", "--channel", "P01"])
        expect(qStatus.out.includes(`${COORDINATOR} owes next`), `ask did not mark coordinator owes next: ${qStatus.out}`)

        const answered = await run(["answer", "--to", "P01", "--item", "P01-01", "--rev", "2", "--body", "use the port"])
        expect(answered.code === 0, `answer exit ${String(answered.code)}: ${answered.err}`)
        expect((await lastMessage("P01")).kind === "answer", "answer did not write an answer")
        const aStatus = await run(["status", "--channel", "P01"])
        expect(aStatus.out.includes("P01 owes next"), `answer did not mark P01 owes next: ${aStatus.out}`)
    })

    await check("a named verb refuses a competing --kind", async () => {
        const mixed = await run(["ack", "--as", "P01", "--item", "P01-01", "--rev", "2", "--kind", "assign", "--body", "x"])
        expect(mixed.code === EXIT_USAGE, `expected exit ${String(EXIT_USAGE)}, got ${String(mixed.code)}`)
    })

    await check("may-finish refuses without release", async () => {
        const refused = await run(["may-finish", "--as", "P01"])
        expect(refused.code === EXIT_REFUSED, `expected exit ${String(EXIT_REFUSED)}, got ${String(refused.code)}`)
        expect(refused.err.includes("P01-01"), "blocked item was not named")
    })

    await check("verdict reject keeps the item open", async () => {
        await run([
            "post",
            "--to",
            "P01",
            "--kind",
            "verdict",
            "--item",
            "P01-01",
            "--rev",
            "2",
            "--reject",
            "a",
            "--body",
            "wrong observable",
        ])
        const status = await run(["status", "--channel", "P01"])
        expect(status.out.includes("P01-01") && status.out.includes("1 open"), `status did not keep it open: ${status.out}`)
    })

    await check("reply section survives render", async () => {
        const coord = join(root, "parallel", "COORD-P01.md")
        await writeFile(
            coord,
            `# COORD-P01\n\n${COORD_SECTION}\n\nplaceholder\n\n${REPLY_SECTION}\n\ndomain wrote this line\n`,
            "utf8",
        )
        const rendered = await run(["render", "--channel", "P01"])
        expect(rendered.code === 0, `exit ${String(rendered.code)}: ${rendered.err}`)
        const text = await readFile(coord, "utf8")
        expect(text.endsWith(`${REPLY_SECTION}\n\ndomain wrote this line\n`), "reply section bytes changed")
        expect(!text.includes("placeholder"), "coordination section was not replaced")
    })

    await check("a file with replies but no coordination section keeps replies last", async () => {
        const coord = join(root, "parallel", "COORD-P01.md")
        // The real shape of an established coordination file: prose sections and a
        // reply section, with no generated section yet. Appending at end of file
        // would put the generated section inside the domain's area.
        await writeFile(coord, `# COORD-P01\n\n## 13:05 裁定\n\ntext\n\n${REPLY_SECTION}\n\ndomain wrote this line\n`, "utf8")
        const rendered = await run(["render", "--channel", "P01"])
        expect(rendered.code === 0, `exit ${String(rendered.code)}: ${rendered.err}`)
        const text = await readFile(coord, "utf8")
        expect(text.endsWith(`${REPLY_SECTION}\n\ndomain wrote this line\n`), `replies no longer last:\n${text}`)
        const generatedAt = text.indexOf("generated by bus.mjs")
        const replyAt = text.indexOf(REPLY_SECTION)
        expect(generatedAt !== -1 && generatedAt < replyAt, "generated section landed after the reply section")
    })

    await check("a misplaced coordination section is moved above the replies", async () => {
        const coord = join(root, "parallel", "COORD-P01.md")
        await writeFile(
            coord,
            `# COORD-P01\n\n${REPLY_SECTION}\n\ndomain wrote this line\n\n${COORD_SECTION}\n\nstale body\n`,
            "utf8",
        )
        const rendered = await run(["render", "--channel", "P01"])
        expect(rendered.code === 0, `exit ${String(rendered.code)}: ${rendered.err}`)
        const text = await readFile(coord, "utf8")
        expect(text.endsWith(`${REPLY_SECTION}\n\ndomain wrote this line\n`), `replies no longer last:\n${text}`)
        expect(!text.includes("stale body"), "stale section body survived the rewrite")
    })

    await check("violations counts protocol breaches", async () => {
        const empty = await run(["violations", "--as", "P01"])
        expect(empty.out.includes("P01: 0 violation"), `unexpected: ${empty.out}`)
        await run(["post", "--to", "P01", "--kind", "violation", "--item", "P01-01", "--body", "ended a turn without release"])
        const counted = await run(["violations", "--as", "P01"])
        expect(counted.out.includes("P01: 1 violation"), `unexpected: ${counted.out}`)
    })

    await check("release closes the item but grant is still required", async () => {
        await run(["post", "--to", "P01", "--kind", "release", "--item", "P01-01", "--body", "item accepted"])
        const status = await run(["status", "--channel", "P01"])
        expect(status.out.includes("0 open"), `item did not close: ${status.out}`)
        const stillRefused = await run(["may-finish", "--as", "P01"])
        expect(stillRefused.code === EXIT_REFUSED, "finish was allowed without a channel release")
        expect(stillRefused.err.includes("no channel release recorded"), `wrong reason: ${stillRefused.err}`)
    })

    await check("release accepts the batch but does not end the task", async () => {
        await run(["post", "--to", "P01", "--kind", "release", "--body", "released for this workstream"])
        const stillAlive = await run(["may-finish", "--as", "P01"])
        expect(stillAlive.code === EXIT_REFUSED, "release alone must not end the task")
        expect(stillAlive.err.includes("not dismissed"), `wrong reason: ${stillAlive.err}`)
    })

    await check("dismiss then may-finish passes", async () => {
        await run(["post", "--to", "P01", "--kind", "dismiss", "--body", "task ended"])
        const allowed = await run(["may-finish", "--as", "P01"])
        expect(allowed.code === 0, `expected exit 0, got ${String(allowed.code)}: ${allowed.err}`)
    })

    await check("an archived release and dismiss still allow finishing", async () => {
        // Eviction keeps the records but moves them out of the live channel. The
        // finish gate reads the retired part too, so rendering a channel must not be
        // what makes a released domain unable to end.
        await run(["render", "--channel", "P01"])
        const rendered = await run(["status", "--channel", "P01"])
        expect(
            rendered.out.includes("archived through") && !rendered.out.includes("archived through 0"),
            `nothing evicted: ${rendered.out}`,
        )
        const allowed = await run(["may-finish", "--as", "P01"])
        expect(allowed.code === 0, `eviction revoked the release: ${allowed.err}`)
    })

    await check("closed items leave the live channel exactly once", async () => {
        const first = await run(["render", "--channel", "P01"])
        expect(first.code === 0, `exit ${String(first.code)}: ${first.err}`)
        const archive = await readFile(archivePath(bus, "P01"), "utf8")
        const counts = archive.split("<!-- archived from").length - 1
        expect(counts === 1, `expected one archive chunk, got ${String(counts)}`)
        const coord = await readFile(join(root, "parallel", "COORD-P01.md"), "utf8")
        expect(coord.includes("没有未关闭事项"), "live section still lists an item")
        expect(coord.includes("domain wrote this line"), "reply section did not survive archiving")
        await run(["render", "--channel", "P01"])
        const again = await readFile(archivePath(bus, "P01"), "utf8")
        expect(again === archive, "second render appended a duplicate chunk")
    })

    // A wait that is invisible forces the coordinator to poll to its own
    // timeout. The marker is what turns "I am blocked on you" into a fact.
    await check("a wait is visible while it blocks and gone after it ends", async () => {
        const waiting = run([
            "probe",
            "--as",
            "P05",
            "--after",
            "0",
            "--for",
            "assign",
            "--reason",
            "P05 needs its assignment",
            "--timeout",
            "4",
        ])
        await sleep(1200)
        const seen = await run(["waiting"])
        expect(seen.code === 0, `waiting exit ${String(seen.code)}: ${seen.err}`)
        expect(/P05: waiting \d+s on assign/.test(seen.out), `the blocked role was not reported: ${seen.out}`)
        await waiting
        const after = await run(["waiting"])
        expect(after.out.includes("nobody is blocked"), `the marker outlived the wait: ${after.out}`)
    })

    const { withListener } = await import("./bus-protocol-selftest.mjs")
    const checkWait = (role, name, fn, directory = bus) => check(name, () => withListener(directory, role, fn))
    await checkWait(COORDINATOR, "a coordinator wait wakes when a peer enters one", async () => {
        const position = (await lastMessage("P05")).seq
        const coordinator = run([
            "wait",
            "--as",
            COORDINATOR,
            "--channel",
            "P05",
            "--after",
            String(position),
            "--for",
            "waiting",
            "--reason",
            "coordinator watches for the domain to block",
            "--timeout",
            "20",
        ])
        await sleep(900)
        const peer = run([
            "probe",
            "--as",
            "P05",
            "--after",
            "0",
            "--for",
            "assign",
            "--reason",
            "P05 waits for its assignment",
            "--timeout",
            "3",
        ])
        const woken = await coordinator
        expect(woken.code === 0, `the coordinator did not wake: ${woken.code} ${woken.err}`)
        expect(woken.out.includes("P05 waits for its assignment"), `no peer announcement: ${woken.out}`)
        await peer
    })

    await check("a bounded probe times out with exit 3", async () => {
        const timed = await run([
            "probe",
            "--as",
            "P02",
            "--after",
            "0",
            "--for",
            "assign",
            "--reason",
            "P02 waits for an assignment",
            "--timeout",
            "1",
        ])
        expect(timed.code === EXIT_TIMEOUT, `expected exit ${String(EXIT_TIMEOUT)}, got ${String(timed.code)}`)
    })

    await checkWait("P02", "wait wakes on a later post", async () => {
        await run(["post", "--to", "P02", "--kind", "assign", "--item", "P02-01", "--rev", "1", "--body", "seed"])
        const seed = await lastMessage("P02")
        const waiting = new Promise((done) => {
            const child = spawn(
                process.execPath,
                [
                    script,
                    "--bus",
                    bus,
                    "wait",
                    "--as",
                    "P02",
                    "--after",
                    String(seed.seq),
                    "--for",
                    "assign",
                    "--reason",
                    "P02 waits for a later post",
                    "--timeout",
                    "25",
                ],
                { cwd: root },
            )
            let out = ""
            child.stdout.on("data", (chunk) => {
                out += chunk
            })
            child.on("close", (code) => done({ code, out }))
        })
        await sleep(700)
        await run(["post", "--to", "P02", "--kind", "assign", "--item", "P02-02", "--rev", "1", "--body", "wake"])
        const woken = await waiting
        expect(woken.code === 0, `expected exit 0, got ${String(woken.code)}`)
        expect(woken.out.includes("P02-02"), `woken message was not printed: ${woken.out}`)
    })

    await check("resume agrees with status", async () => {
        const resumed = await run(["resume", "--as", COORDINATOR])
        const status = await run(["status", "--all"])
        expect(resumed.code === 0 && status.code === 0, "resume or status failed")
        expect(resumed.out.includes("P02"), "resume did not report the live channel")
    })

    // The cap is large enough that the body has to arrive from a file: a command
    // line cannot carry it on Windows. This also proves the file path is checked
    // against the same limit instead of bypassing it.
    await check("an over-long message body is refused at authorship", async () => {
        const path = join(root, "over-long.txt")
        await writeFile(path, "x".repeat(MAX_BODY_CHARS + 40), "utf8")
        const refused = await run([
            "post",
            "--to",
            "P03",
            "--kind",
            "assign",
            "--item",
            "P03-01",
            "--rev",
            "1",
            "--body-file",
            path,
        ])
        expect(refused.code === EXIT_USAGE, `expected exit ${String(EXIT_USAGE)}, got ${String(refused.code)}`)
        expect(refused.err.includes("body-file"), `the refusal should name what was too long: ${refused.err}`)
    })

    await check("a long body arrives whole through a file", async () => {
        const path = join(root, "long-body.txt")
        const long = `${"line one\n".repeat(400)}last line`
        await writeFile(path, `${long}\n`, "utf8")
        const posted = await run([
            "post",
            "--to",
            "P03",
            "--kind",
            "assign",
            "--item",
            "P03-02",
            "--rev",
            "1",
            "--body-file",
            path,
        ])
        expect(posted.code === 0, `post exit ${String(posted.code)}: ${posted.err}`)
        const status = await run(["status", "--channel", "P03"])
        expect(status.out.includes("last line"), `a long body was truncated: ${status.out}`)
        expect(status.out.includes("line one"), `a long body lost its head: ${status.out}`)
    })

    await check("render reports an over-long line the domain wrote", async () => {
        await run(["post", "--to", "P03", "--kind", "assign", "--item", "P03-01", "--rev", "1", "--body", "short"])
        const coord = join(root, "parallel", "COORD-P03.md")
        const longReply = "y".repeat(MAX_LINE_CHARS + 40)
        await writeFile(coord, `# COORD-P03\n\n${COORD_SECTION}\n\n${REPLY_SECTION}\n\n${longReply}\n`, "utf8")
        const rendered = await run(["render", "--channel", "P03"])
        expect(rendered.code === 1, `expected exit 1, got ${String(rendered.code)}`)
        expect(/over-long line \d+/.test(rendered.out), `no line number reported: ${rendered.out}`)
    })

    // A coordinator reads `status` to decide the next move, and a domain reads its
    // own record to recover why a decision was made. Both need the message itself,
    // so a shortened body is a defect the day someone has to act on it.
    await check("status prints the whole body, not a preview", async () => {
        const long = `head ${"z".repeat(MAX_BODY_CHARS - 20)} tail`
        const path = join(root, "status-body.txt")
        await writeFile(path, long, "utf8")
        const posted = await run([
            "post",
            "--to",
            "P04",
            "--kind",
            "assign",
            "--item",
            "P04-01",
            "--rev",
            "1",
            "--body-file",
            path,
        ])
        expect(posted.code === 0, `assign exit ${String(posted.code)}: ${posted.err}`)
        const status = await run(["status", "--channel", "P04"])
        expect(status.out.includes(long), `status shortened the body:\n${status.out}`)
    })

    // The record is the half of the projection that keeps history: the live
    // coordination section evicts closed work, and this is where it stays readable.
    await check("render files every message into its per-domain record", async () => {
        await run(["post", "--to", "P04", "--kind", "revise", "--item", "P04-01", "--rev", "2", "--body", "wrong layer"])
        await run(["evidence", "--as", "P04", "--item", "P04-01", "--rev", "2", "--run", "r-0009", "--body", "cut the branch"])
        const rendered = await run(["render", "--channel", "P04"])
        expect(rendered.code === 0, `render exit ${String(rendered.code)}: ${rendered.err}`)
        const dir = join(bus, "records", "P04")
        const assignment = await readFile(join(dir, "assignment.md"), "utf8")
        const correction = await readFile(join(dir, "correction.md"), "utf8")
        const review = await readFile(join(dir, "review.md"), "utf8")
        expect(assignment.includes("P04-01"), "assignment record lost the item it was filed under")
        expect(correction.includes("wrong layer"), "correction record lost the message body")
        expect(review.includes("r-0009"), "review record lost the run id")
        expect(!assignment.includes("wrong layer"), "a correction was filed as an assignment")
    })

    // Eviction moves a prefix out of the live channel. The record must still show
    // the whole history afterwards, otherwise it silently restarts at the head.
    await check("the record survives archiving", async () => {
        await run(["post", "--to", "P04", "--kind", "release", "--item", "P04-01", "--body", "accepted"])
        await run(["render", "--channel", "P04"])
        const archive = await readFile(archivePath(bus, "P04"), "utf8")
        expect(archive.includes("P04-01"), "nothing was archived, so the check proves nothing")
        const assignment = await readFile(join(bus, "records", "P04", "assignment.md"), "utf8")
        expect(assignment.includes("P04-01"), "the record dropped a message that archiving removed")
    })

    // `wait` and `inbox` are the two ways a participant receives. Both must print
    // the body itself: a reader that receives JSON has to parse the bus before it
    // can act, and a task that has to open the transcript will eventually skip it.
    await checkWait("P05-live", "wait prints the message body, not JSON", async () => {
        const waiting = run(["wait", "--as", "P05-live", "--after", "0", "--reason", "P05 waits on the bus", "--timeout", "20"])
        await new Promise((done) => setTimeout(done, 300))
        await run([
            "post",
            "--to",
            "P05-live",
            "--kind",
            "assign",
            "--item",
            "P05-01",
            "--rev",
            "1",
            "--body",
            "render the details row",
        ])
        const result = await waiting
        expect(result.code === 0, `wait exit ${String(result.code)}: ${result.err}`)
        expect(result.out.includes("render the details row"), `wait did not print the body: ${result.out}`)
        expect(!result.out.trim().startsWith("{"), "wait printed raw JSON")
        expect(result.out.includes("assign") && result.out.includes("P05-01"), "wait did not name the kind and item")
    })

    // The stream is the durable delivery record, so reading it must never shrink
    // it. "Already read" is a cursor; a consumer that acknowledges by deleting is
    // leaving nothing behind to audit or to recover from.
    await check("inbox prints the record and keeps it whole", async () => {
        await mkdir(join(bus, "stream"), { recursive: true })
        const line = JSON.stringify({
            seq: 7,
            at: new Date().toISOString(),
            from: COORDINATOR,
            to: "P05",
            kind: "revise",
            item: "P05-01",
            rev: 2,
            body: "keep the row one line",
            channel: "P05",
        })
        const streamPath = join(bus, "stream", "P05.jsonl")
        await writeFile(streamPath, `${line}\n`, "utf8")
        const shown = await run(["inbox", "--as", "P05", "--peek"])
        expect(shown.code === 0, `inbox exit ${String(shown.code)}: ${shown.err}`)
        expect(shown.out.includes("keep the row one line"), `inbox did not print the body: ${shown.out}`)
        expect(existsSync(join(bus, "stream", "P05.seen")) === false, "--peek advanced the read position")
        const read = await run(["inbox", "--as", "P05"])
        expect(read.code === 0, `inbox exit ${String(read.code)}: ${read.err}`)
        expect(read.out.includes("keep the row one line"), "consuming did not show what it was consuming")
        expect((await readFile(streamPath, "utf8")).trim() === line, "inbox deleted from the delivery record")
        const again = await run(["inbox", "--as", "P05"])
        expect(again.code === 0, `inbox exit ${String(again.code)}: ${again.err}`)
        expect(again.out.includes("all already read"), `inbox replayed a message it had already read: ${again.out}`)
        const replay = await run(["inbox", "--as", "P05", "--peek"])
        expect(replay.out.includes("all already read"), "--peek should also respect the cursor")
    })

    // The current file is the readable copy: each message is pasted whole, the
    // oldest move into the archive instead of being dropped, and a body that spans
    // lines survives the round trip.
    await check("current keeps bodies whole and archives the oldest", async () => {
        await mkdir(join(bus, "stream"), { recursive: true })
        const currentPath = join(bus, "stream", "P06.md")
        const historyPath = join(bus, "stream", "P06.history.jsonl")
        const block = (seq, body) =>
            `## #${String(seq)} ack P06 -> ${COORDINATOR} P06-01 r1\nat 2026-12-01T09:0${String(seq)}:00.000Z\nchannel P06\n\n${body}\n`
        await writeFile(
            currentPath,
            block(1, "oldest finding") + block(2, "middle finding") + block(3, "line one\nline two"),
            "utf8",
        )
        const shown = await run(["current", "--as", "P06", "--keep", "2"])
        expect(shown.code === 0, `current exit ${String(shown.code)}: ${shown.err}`)
        expect(shown.out.includes("line one\nline two"), `current flattened a multi-line body: ${shown.out}`)
        expect(!shown.out.includes("oldest finding"), "current printed a message it had just archived")
        const history = await readFile(historyPath, "utf8")
        expect(history.trim().split("\n").length === 1, `history should hold one archived message: ${history}`)
        expect(history.includes("oldest finding"), "the archived message was deleted instead of moved")
        const kept = await readFile(currentPath, "utf8")
        expect(!kept.includes("oldest finding"), "the current file still holds the archived message")
        expect(kept.includes("line one\nline two"), "the current file flattened a multi-line body")
        expect(kept.startsWith("<!-- 1 message(s) archived"), `missing the archive marker: ${kept.slice(0, 80)}`)
        const replay = await run(["current", "--as", "P06", "--all"])
        expect(replay.code === 0, `current --all exit ${String(replay.code)}: ${replay.err}`)
        expect(replay.out.includes("oldest finding"), `--all did not replay the archive: ${replay.out}`)
    })

    // The point of a group broadcast is that it reaches the *other* domains, and it
    // has to reach them while their own channel is far ahead of it. A shared cursor
    // let the busiest channel raise the bar past every broadcast, so the group file
    // was skipped in silence and a waiting peer never learned anything.
    await check("a group broadcast reaches a peer whose own channel is far ahead", async () => {
        const daemon = resolve(dirname(script), "bus-daemon.mjs")
        // The peer's own channel runs well ahead of the group channel, which is the normal
        // shape: a domain and the coordinator trade many messages while the batch channel
        // only carries the few states everybody needs.
        for (let index = 1; index <= 12; index += 1) {
            const posted = await run([
                "post",
                "--to",
                "P07",
                "--kind",
                "assign",
                "--item",
                `P07-${String(index)}`,
                "--rev",
                "1",
                "--body",
                `step ${String(index)}`,
            ])
            expect(posted.code === 0, `post ${String(index)} exit ${String(posted.code)}: ${posted.err}`)
        }
        // The listener joins the batch the way a domain does: it starts, records where each
        // channel stands, and then keeps working while traffic arrives.
        const listener = spawn(process.execPath, [daemon, "--bus", bus, "--as", "P08", "--interval", "100"], { cwd: root })
        await sleep(900)
        const broadcast = await run(["progress", "--as", "P07", "--group", "batch", "--body", "P03 finished its work"])
        expect(broadcast.code === 0, `progress exit ${String(broadcast.code)}: ${broadcast.err}`)
        await sleep(1200)
        await writeFile(join(bus, "stream", "P08.stop"), "", "utf8")
        await new Promise((done) => listener.on("close", done))
        const current = await run(["current", "--as", "P08"])
        expect(current.code === 0, `current exit ${String(current.code)}: ${current.err}`)
        expect(current.out.includes("P03 finished its work"), `the broadcast never reached P08: ${current.out}`)
    })

    // A wait is a claim on somebody's attention: the reason is what a peer acts on,
    // and the coordinator is the party that has to be able to release it.
    await checkWait("P11", "a wait carries its reason and the coordinator can end it", async () => {
        const waiting = spawn(
            process.execPath,
            [
                script,
                "--bus",
                bus,
                "wait",
                "--as",
                "P11",
                "--after",
                "0",
                "--reason",
                "needs P03's verdict on P03-18",
                "--timeout",
                "25",
            ],
            { cwd: root },
        )
        await sleep(900)
        const seen = await run(["waiting"])
        expect(seen.code === 0, `waiting exit ${String(seen.code)}: ${seen.err}`)
        expect(seen.out.includes("needs P03's verdict on P03-18"), `waiting hid the reason: ${seen.out}`)

        // A domain may not release a peer: that would take away the message it waits for.
        const refused = await run(["unwait", "--as", "P12", "--to", "P11"])
        expect(refused.code === EXIT_USAGE, `a domain ended another role's wait: ${refused.out}${refused.err}`)

        const released = await run(["unwait", "--as", COORDINATOR, "--to", "P11", "--reason", "P03-18 is mine to answer now"])
        expect(released.code === 0, `unwait exit ${String(released.code)}: ${released.err}`)
        const after = await run(["waiting"])
        expect(!after.out.includes("P11:"), `the wait marker survived the release: ${after.out}`)
        // The release is delivered as an `answer`, not as a bare timeout: the blocked
        // peer has to learn that the message it wanted is not coming, and why.
        const ended = await new Promise((done) => waiting.on("close", (code) => done(code)))
        expect(ended === EXIT_CANCELLED, `expected explicit cancellation, got ${String(ended)}`)
    })

    // A status file outlives the process that wrote it, so "running" alone is a claim.
    // `presence` has to ask the operating system, otherwise a dead listener reads as
    // merely stale and everybody keeps talking into a channel nobody reads.
    await check("presence reports a dead listener instead of a stale one", async () => {
        const streamDir = join(bus, "stream")
        await mkdir(streamDir, { recursive: true })
        const dead = spawn(process.execPath, ["-e", "process.exit(0)"], { cwd: root })
        const deadPid = dead.pid
        await new Promise((done) => dead.on("close", done))
        await writeFile(
            join(streamDir, "P09.status.json"),
            `${JSON.stringify({ role: "P09", state: "running", pid: deadPid, emitted: 3, updatedAt: new Date().toISOString() })}\n`,
            "utf8",
        )
        const presence = await run(["presence", "--as", "P09"])
        expect(presence.out.includes("dead"), `presence did not report a dead process: ${presence.out}`)
        expect(!presence.out.includes("listening"), `presence called a dead process listening: ${presence.out}`)
    })

    await check("post-accept ack or answer keeps item closed while question alerts coordinator", async () => {
        await run(["assign", "--to", "P13", "--item", "P13-01", "--rev", "1", "--body", "check"])
        await run(["verdict", "--to", "P13", "--item", "P13-01", "--rev", "1", "--accept", "--body", "ok"])
        await run(["ack", "--as", "P13", "--item", "P13-01", "--rev", "1", "--body", "noted"])
        await run(["answer", "--to", "P13", "--item", "P13-01", "--rev", "1", "--body", "extra note"])
        const closed = await run(["status", "--channel", "P13"])
        expect(closed.out.includes("0 open"), `post-accept ack/answer reopened closed item: ${closed.out}`)

        const asked = await run(["ask", "--as", "P13", "--item", "P13-01", "--rev", "1", "--body", "need detail"])
        expect(asked.code === 0, `ask exit ${String(asked.code)}: ${asked.err}`)
        const reopened = await run(["status", "--channel", "P13"])
        expect(reopened.out.includes(`${COORDINATOR} owes next`), `question did not alert coordinator: ${reopened.out}`)
    })

    await check("self-addressed message is refused", async () => {
        const selfCoord = await run([
            "post",
            "--to",
            COORDINATOR,
            "--kind",
            "assign",
            "--item",
            "P13-02",
            "--rev",
            "1",
            "--body",
            "loop",
        ])
        expect(
            selfCoord.code === EXIT_USAGE,
            `expected exit ${String(EXIT_USAGE)} for coord->coord, got ${String(selfCoord.code)}`,
        )
        const selfAck = await run([
            "post",
            "--as",
            COORDINATOR,
            "--kind",
            "ack",
            "--item",
            "P13-02",
            "--rev",
            "1",
            "--body",
            "loop",
        ])
        expect(selfAck.code === EXIT_USAGE, `expected exit ${String(EXIT_USAGE)} for coord ack, got ${String(selfAck.code)}`)
    })

    const waitBus = join(root, "wait-bus")
    await checkWait(
        COORDINATOR,
        "coordinator wait discovers new channels and ignores outbound assign",
        async () => {
            await mkdir(waitBus, { recursive: true })
            const runIn = (args) =>
                new Promise((done) => {
                    const child = spawn(process.execPath, [script, "--bus", waitBus, ...args], { cwd: root })
                    let out = ""
                    let err = ""
                    child.stdout.on("data", (chunk) => {
                        out += chunk
                    })
                    child.stderr.on("data", (chunk) => {
                        err += chunk
                    })
                    child.on("close", (code) => done({ code, out, err }))
                })
            let finished = false
            let waitOut = ""
            const waitDone = new Promise((done) => {
                const child = spawn(
                    process.execPath,
                    [
                        script,
                        "--bus",
                        waitBus,
                        "wait",
                        "--as",
                        COORDINATOR,
                        "--after",
                        "0",
                        "--reason",
                        "waiting P14",
                        "--timeout",
                        "15",
                    ],
                    { cwd: root },
                )
                child.stdout.on("data", (chunk) => {
                    waitOut += chunk
                })
                child.on("close", (code) => {
                    finished = true
                    done(code)
                })
            })
            await sleep(500)
            await runIn(["assign", "--to", "P14", "--item", "P14-01", "--rev", "1", "--body", "start P14"])
            await sleep(400)
            expect(!finished, "coordinator wait woke on its own outbound assign")
            await runIn(["ack", "--as", "P14", "--item", "P14-01", "--rev", "1", "--body", "started P14"])
            const waitCode = await waitDone
            expect(
                waitCode === EXIT_OK && waitOut.includes("started P14"),
                `coordinator wait failed: code=${String(waitCode)} out=${waitOut}`,
            )
            const badChannel = await runIn([
                "wait",
                "--as",
                "P14",
                "--after",
                "0",
                "--channel",
                "P15",
                "--reason",
                "bad",
                "--timeout",
                "2",
            ])
            expect(
                badChannel.code === EXIT_USAGE,
                `domain --channel P15 expected exit ${String(EXIT_USAGE)}, got ${String(badChannel.code)}`,
            )
        },
        waitBus,
    )

    await check("listChannels excludes runs.jsonl and coordinator.jsonl", async () => {
        const metaBus = join(root, "meta-bus")
        await mkdir(metaBus, { recursive: true })
        await writeFile(join(metaBus, "runs.jsonl"), '{"id":"r-0001","label":"smoke","exit":0}\n', "utf8")
        await writeFile(
            join(metaBus, "coordinator.jsonl"),
            '{"seq":1,"kind":"ack","from":"P01","to":"coordinator","item":"P01-01","rev":1,"body":"legacy"}\n',
            "utf8",
        )
        const runIn = (args) =>
            new Promise((done) => {
                const child = spawn(process.execPath, [script, "--bus", metaBus, ...args], { cwd: root })
                let out = ""
                let err = ""
                child.stdout.on("data", (chunk) => {
                    out += chunk
                })
                child.stderr.on("data", (chunk) => {
                    err += chunk
                })
                child.on("close", (code) => done({ code, out, err }))
            })
        await runIn(["assign", "--to", "P16", "--item", "P16-01", "--rev", "1", "--body", "do work"])
        await runIn(["verdict", "--to", "P16", "--item", "P16-01", "--rev", "1", "--accept", "--body", "ok"])
        await runIn(["release", "--to", "P16", "--body", "released"])
        await runIn(["dismiss", "--to", "P16", "--body", "done"])
        const status = await runIn(["status", "--all"])
        expect(
            status.code === 0 && !status.out.includes("runs:") && !status.out.includes("coordinator:"),
            `unexpected status: ${status.out}`,
        )
        const mf = await runIn(["may-finish", "--as", COORDINATOR])
        expect(mf.code === EXIT_OK, `may-finish blocked by meta files: ${mf.err}`)
    })

    await check("bus-daemon renders dismiss and ack, current trims cleanly, and stop exits 0", async () => {
        const dBus = join(root, "daemon-bus")
        await mkdir(join(dBus, "stream"), { recursive: true })
        const daemon = resolve(dirname(script), "bus-daemon.mjs")
        const startDaemon = (role) => {
            const child = spawn(process.execPath, [daemon, "--bus", dBus, "--as", role, "--interval", "100"], { cwd: root })
            let err = ""
            child.stderr.on("data", (chunk) => {
                err += chunk
            })
            const closed = new Promise((done) => child.on("close", (code) => done({ code, err })))
            return { child, closed }
        }
        const runIn = (args) =>
            new Promise((done) => {
                const child = spawn(process.execPath, [script, "--bus", dBus, ...args], { cwd: root })
                let out = ""
                let err = ""
                child.stdout.on("data", (chunk) => {
                    out += chunk
                })
                child.stderr.on("data", (chunk) => {
                    err += chunk
                })
                child.on("close", (code) => done({ code, out, err }))
            })
        const cDaemon = startDaemon(COORDINATOR)
        const dDaemon = startDaemon("P15")
        try {
            await sleep(600)
            await runIn(["assign", "--to", "P15", "--item", "P15-01", "--rev", "1", "--body", "line a\nline b"])
            await runIn(["ack", "--as", "P15", "--item", "P15-01", "--rev", "1", "--body", "ack p15"])
            await runIn(["evidence", "--as", "P15", "--item", "P15-01", "--rev", "1", "--run", "r-0001", "--body", "ev p15"])
            await runIn(["verdict", "--to", "P15", "--item", "P15-01", "--rev", "1", "--accept", "--body", "ok p15"])
            await runIn(["release", "--to", "P15", "--body", "released p15"])
            await runIn(["dismiss", "--to", "P15", "--body", "dismissed p15"])

            let coordMd = ""
            let p15Md = ""
            const deadline = Date.now() + 4000
            while (Date.now() < deadline) {
                coordMd = existsSync(join(dBus, "stream", "coordinator.md"))
                    ? await readFile(join(dBus, "stream", "coordinator.md"), "utf8")
                    : ""
                p15Md = existsSync(join(dBus, "stream", "P15.md")) ? await readFile(join(dBus, "stream", "P15.md"), "utf8") : ""
                if (coordMd.includes("ack p15") && coordMd.includes("ev p15") && p15Md.includes("dismissed p15")) break
                await sleep(100)
            }
            expect(
                coordMd.includes("ack p15") && coordMd.includes("ev p15"),
                `coordinator daemon missed ack/evidence: ${coordMd}`,
            )
            expect(!coordMd.includes("line a\nline b"), `coordinator daemon echoed own outbound assign: ${coordMd}`)
            expect(
                p15Md.includes("line a\nline b") && p15Md.includes("dismissed p15"),
                `P15 daemon missed assign/dismiss: ${p15Md}`,
            )

            const cur = await runIn(["current", "--as", "P15", "--keep", "2"])
            expect(cur.code === 0, `current --keep 2 failed: ${cur.err}`)
            const historyRaw = await readFile(join(dBus, "stream", "P15.history.jsonl"), "utf8")
            const archived = historyRaw
                .trim()
                .split("\n")
                .map((line) => JSON.parse(line))
            expect(
                archived.length >= 1 && archived[0].body === "line a\nline b" && typeof archived[0].at === "string",
                `readBlocks corrupted archived block: ${historyRaw}`,
            )
            const replay = await runIn(["current", "--as", "P15", "--all"])
            expect(replay.code === 0 && replay.out.includes("line a\nline b"), `current --all failed: ${replay.err}`)

            await writeFile(join(dBus, "stream", "coordinator.stop"), "", "utf8")
            await writeFile(join(dBus, "stream", "P15.stop"), "", "utf8")
            const [cExit, dExit] = await Promise.all([cDaemon.closed, dDaemon.closed])
            expect(
                cExit.code === 0 && dExit.code === 0,
                `daemon stop failed: c=${JSON.stringify(cExit)} d=${JSON.stringify(dExit)}`,
            )
        } finally {
            await writeFile(join(dBus, "stream", "coordinator.stop"), "", "utf8").catch(() => undefined)
            await writeFile(join(dBus, "stream", "P15.stop"), "", "utf8").catch(() => undefined)
            await Promise.race([Promise.all([cDaemon.closed, dDaemon.closed]), sleep(1500)])
            if (cDaemon.child.exitCode === null) cDaemon.child.kill()
            if (dDaemon.child.exitCode === null) dDaemon.child.kill()
        }
    })

    await check("correlated decisions, resident reminders and durable waits", async () => {
        const { checkProtocol } = await import("./bus-protocol-selftest.mjs")
        await checkProtocol(root, script)
    })

    await check("bounded-run assigns unique sequential ids under concurrency", async () => {
        const runBus = join(root, "run-bus")
        await mkdir(runBus, { recursive: true })
        const runner = resolve(dirname(script), "bounded-run.mjs")
        const execRun = (label) =>
            new Promise((done) => {
                const child = spawn(
                    process.execPath,
                    [
                        runner,
                        "--bus",
                        runBus,
                        "--label",
                        label,
                        "--timeout",
                        "15",
                        "--",
                        process.execPath,
                        "-e",
                        `console.log(${JSON.stringify(label)})`,
                    ],
                    { cwd: root },
                )
                let out = ""
                let err = ""
                child.stdout.on("data", (chunk) => {
                    out += chunk
                })
                child.stderr.on("data", (chunk) => {
                    err += chunk
                })
                child.on("close", (code) => done({ code, out, err }))
            })
        const [r1, r2] = await Promise.all([execRun("c1"), execRun("c2")])
        expect(r1.code === 0 && r2.code === 0, `bounded-run failed: r1=${JSON.stringify(r1)} r2=${JSON.stringify(r2)}`)
        const runs = (await readFile(join(runBus, "runs.jsonl"), "utf8"))
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line))
        const ids = runs.map((entry) => entry.id).sort()
        expect(ids.length === 2 && ids[0] === "r-0001" && ids[1] === "r-0002", `duplicate or bad run ids: ${JSON.stringify(ids)}`)
        expect(
            existsSync(join(runBus, "runs", "r-0001.log")) && existsSync(join(runBus, "runs", "r-0002.log")),
            "missing run log files",
        )
    })

    await rm(root, { recursive: true, force: true }).catch(() => undefined)
    if (failures.length > 0) {
        console.error(`\n${String(failures.length)} selftest failure(s):`)
        for (const failure of failures) console.error(`  ${failure}`)
        return 1
    }
    console.log("\nselftest passed")
    return EXIT_OK
}

/* ------------------------------------------------------------------ */
/* entry point                                                          */
/* ------------------------------------------------------------------ */

const HELP = `bus.mjs — coordination channel for domain Tasks

  --bus <dir>          bus directory (required)

  post      --to <ch> --kind <kind> [--item <id> --rev <n>] [--body <text> | --body-file <path>]
            [--refs a,b] [--run <id>]
            a body holds up to 40000 chars; --body-file reads it from a file,
            which is the only way to send one near that size on Windows
            --kind assign|revise|answer|verdict|release|dismiss|violation  (coordinator)
            --kind ack|question|evidence|notstarted  with --as <ch>  (domain)
  assign    --to <ch> --item <id> --rev <n> --body <text>
  revise    --to <ch> --item <id> --rev <n> --body <text>
  ack       --as <ch> --item <id> --rev <n> [--body <text>]
  ask       --as <ch> --item <id> --rev <n> --body <text>
  answer    --to <ch> --item <id> --rev <n> --body <text>
  request-authorization | request-review   --as <ch> --item <id> --rev <n> --body <request>
  allow-work | deny-work                   --to <ch> --item <id> --rev <n> --reply-to <request-seq> --body <decision>
  accept-review | request-changes          --to <ch> --item <id> --rev <n> --reply-to <request-seq> --body <finding>
            These decisions concern engineering work within existing user authorization.
            Add --reply-to <request-seq> to a domain wait for the matching decision.
  evidence  --as <ch> --item <id> --rev <n> --run <id> --body <text>
  verdict   --to <ch> --item <id> --rev <n> --accept | --reject a|b|c --body <text>
  release   --to <ch> [--item <id> --rev <n>] --body <text>
            settles an item, or the whole batch with no --item; the task
            stays alive and can receive more work
  dismiss   --to <ch> --body <text>
            ends the task; may-finish needs this, not the release
  progress  --as <ch> --group <name> --body <text>
            broadcast to peers; no item, nobody owes a reply
  relay     --group <name> --channel <ch> --seq <n> [--note <text>]
            forward an existing message to the whole batch, quoted whole.
            Point-to-point traffic is targeted; a state the whole batch needs
            (a peer finished, a contract moved) must be forwarded here, because
            otherwise it only reaches the one channel it was written on
  groups    [--group <name>]
  status    --channel <ch> | --all
  resume    --as <role>            re-read state after a context loss
  show      --channel <ch> [--item <id>]
  render    --channel <ch>         rewrite view, coordination section, archive, and
                                   records/<ch>/{assignment,communication,correction,review}.md
                                   with every message body verbatim
  wait      --as <role> [--after <seq>] --reason <text> [--reply-to <seq>] [--for k1,k2] [--channel <ch> | --group <name>]
            Separate foreground wait; keep the role's resident background daemon running.
            Exit 3 after ${FOREGROUND_WAIT_SECONDS}s without a match. Read current; resume the same wait if still blocked.
            Expiry leaves requests and receive cursors intact. Only probe uses --timeout.
            Exit 4 if the listener is unavailable before or during wait; exit 6 on explicit cancellation.
            Omit --after for the coordinator's unfiltered, per-channel receive cursor.
  probe     bounded offline diagnostic only, with optional --timeout <seconds>, default 0.
            prints the message body in full; this is how a participant reads the bus.
            --reason is required: a wait is a claim on somebody's attention, so it
            must say what it is for, not only that it is blocked
  current   --as <role> [--keep <n>] [--all]
            prints stream/<role>.md — what the listener delivered — whole and with
            each body's own line breaks. The current file keeps the newest
            messages and moves the oldest, still whole, into
            stream/<role>.history.jsonl; nothing is deleted. --all replays the
            archive first, which is how you re-read a long conversation
  inbox     --as <role> [--limit <n>] [--peek]
            the same reading entry under its older name: when stream/<role>.md
            exists it delegates to current; otherwise it reads a legacy
            stream/<role>.jsonl and advances stream/<role>.seen
  may-finish --as <role>           exit 0 only when dismissed with nothing open
  waiting   who is blocked right now, on what, for how long, and why
            a wait writes a marker; without this a coordinator cannot tell
            "domain is waiting on me" from "domain ended its turn". The reason
            line is the part a peer acts on. Use waiting --pending for durable unresolved waits.
  unwait    --as <actor> [--to <role>] [--reason <text>]
            end a wait from outside. The coordinator may end any role's wait;
            a domain may end only its own. Ending another role's wait also
            records an unwait control message with its reason
  presence  [--as <role>] [--stale <s>]
            which roles have a listener running, from the status file each
            listener writes; exit 4 when any role is not listening
  violations --as <ch> | --all
  notstarted --to <ch> --as <ch> --item <id> --rev <n> --needs producer:port,...
  selftest

Exit codes: 0 ok/woken, 2 usage or conflict, 3 foreground interval elapsed or probe timeout, 4 listener unavailable or finish refused, 5 gate unmet, 6 wait cancelled.`

async function main(argv) {
    const { flags, positional } = parseArguments(argv)
    if (flags.help === true || positional.length === 0) {
        console.log(HELP)
        return flags.help === true ? EXIT_OK : EXIT_USAGE
    }
    const command = positional[0]
    if (command === "selftest") return commandSelftest()
    const busDir = resolve(requireFlag(flags, "bus"))

    // One verb per protocol move. These are the same write as `post --kind <kind>`,
    // spelled so an instruction can name the act instead of encoding it: a domain
    // told to `ack` cannot silently post an `assign`, and a reader of the transcript
    // sees the move in the command it was given.
    // `progress` is addressed to a group rather than to the coordinator, so it has
    // its own entry point and is not a `--kind` alias.
    const asPostKind = command === "progress" ? undefined : NAMED_KINDS[command]
    if (asPostKind !== undefined) {
        if (flags.kind !== undefined) {
            throw new UsageError(`${command} already means --kind ${asPostKind}; drop --kind`)
        }
        return commandPost(busDir, { ...flags, kind: asPostKind })
    }
    if (command === "progress") return commandProgress(busDir, flags)
    if (command === "relay") return commandRelay(busDir, flags)
    if (command === "groups") return commandGroups(busDir, flags)

    switch (command) {
        case "post":
            return commandPost(busDir, flags)
        case "status":
            return commandStatus(busDir, flags)
        case "resume":
            return commandResume(busDir, flags)
        case "render":
            return commandRender(busDir, flags)
        case "probe":
            return commandWait(busDir, flags, true)
        case "wait":
            return commandWait(busDir, flags)
        case "inbox":
            return commandInbox(busDir, flags)
        case "current":
            return commandCurrent(busDir, flags)
        case "may-finish":
            return commandMayFinish(busDir, flags)
        case "waiting":
            return commandWaiting(busDir, flags)
        case "unwait":
            return commandUnwait(busDir, flags)
        case "presence":
            return commandPresence(busDir, flags)
        case "violations":
            return commandViolations(busDir, flags)
        case "show":
            return commandShow(busDir, flags)
        case "notstarted":
        case "gate":
            return commandGate(busDir, flags)
        default:
            throw new UsageError(`unknown command ${command}`)
    }
}

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) {
    try {
        process.exitCode = await main(process.argv.slice(2))
    } catch (error) {
        const prefix = error instanceof UsageError ? "usage" : error instanceof ConflictError ? "conflict" : "bus"
        console.error(`bus: ${prefix}: ${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = EXIT_USAGE
    }
}
