#!/usr/bin/env node
/**
 * Move finished sections out of a live coordination file, byte for byte.
 *
 * A coordination file holds only what is still being coordinated. Finished
 * history belongs in `archive/`, unchanged, so no one has to retype it and
 * nothing is silently reworded. This script splits a file on `## ` headings,
 * appends the sections you drop to an archive file verbatim, and rewrites the
 * live file with the retained sections in their original order.
 *
 * Usage:
 *   node scripts/coordinate-archive.mjs <file> --keep <id>[,<id>...] [--dry-run]
 *   node scripts/coordinate-archive.mjs <file> --keep-heading "<exact heading>"
 *   node scripts/coordinate-archive.mjs <file> --list
 *
 * A section id is the heading text after `## `, matched by exact string or by
 * the leading token of that heading (for example `12:41` matches
 * `## 12:41 some title`). Matching stays literal: a prefix matches only at a
 * heading start and never matches inside the section body.
 */

import { existsSync } from "node:fs"
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import { basename, dirname, extname, join } from "node:path"

const MAX_LINES = 400
const MAX_LINE_CHARS = 200
const PREAMBLE_ID = "(preamble)"

/** Split on `## ` headings. The preamble keeps every line before the first one. */
export function splitSections(text) {
    const lines = text.split(/\r?\n/)
    if (lines.at(-1) === "") lines.pop()
    const preamble = []
    const sections = []
    let current
    for (const line of lines) {
        const match = /^##\s+(.*)$/.exec(line)
        if (match) {
            current = { id: match[1].trim(), lines: [line] }
            sections.push(current)
            continue
        }
        if (current) current.lines.push(line)
        else preamble.push(line)
    }
    return { preamble, sections }
}

/** Keep a section when the caller named it, either exactly or by leading token. */
export function matchesKept(id, keep, prefixes = []) {
    for (const wanted of keep) {
        if (wanted === id) return true
        if (id.startsWith(`${wanted} `) || id.startsWith(`${wanted}\t`)) return true
    }
    for (const prefix of prefixes) {
        if (id.startsWith(prefix)) return true
    }
    return false
}

/** Report the limits the live file has to satisfy, without rewriting anything. */
function describeLimits(lines) {
    const overLong = []
    for (const [index, line] of lines.entries()) {
        if (line.length > MAX_LINE_CHARS) overLong.push({ line: index + 1, chars: line.length, text: line })
    }
    return { lineCount: lines.length, overLong, withinLimits: lines.length <= MAX_LINES && overLong.length === 0 }
}

/** Name the offending lines so the author can shorten them instead of guessing. */
function reportOverLong(overLong) {
    for (const entry of overLong) {
        const preview = entry.text.length > 60 ? `${entry.text.slice(0, 60)}…` : entry.text
        console.log(`  line ${String(entry.line)}: ${String(entry.chars)} chars — ${preview.replace(/\s+/g, " ")}`)
    }
}

async function main(argv) {
    const args = [...argv]
    const file = args.shift()
    if (!file || file.startsWith("--")) throw new Error("first argument must be the coordination file path")

    const keep = []
    const prefixes = []
    const flags = new Set()
    while (args.length > 0) {
        const arg = args.shift()
        if (arg === "--keep") {
            const value = args.shift()
            if (!value) throw new Error("--keep needs a comma-separated list of section ids")
            keep.push(
                ...value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter(Boolean),
            )
            continue
        }
        if (arg === "--keep-heading") {
            const value = args.shift()
            if (!value) throw new Error("--keep-heading needs an exact heading")
            keep.push(value.trim())
            continue
        }
        if (arg === "--keep-prefix") {
            const value = args.shift()
            if (!value) throw new Error("--keep-prefix needs a comma-separated list of heading prefixes")
            prefixes.push(
                ...value
                    .split(",")
                    .map((entry) => entry.trim())
                    .filter(Boolean),
            )
            continue
        }
        if (!arg.startsWith("--")) throw new Error(`unexpected argument: ${arg}`)
        flags.add(arg.slice(2))
    }

    const known = new Set(["dry-run", "list"])
    for (const flag of flags) {
        if (!known.has(flag)) throw new Error(`unknown flag --${flag}`)
    }

    if (!existsSync(file)) throw new Error(`no such coordination file: ${file}`)
    const original = await readFile(file, "utf8")
    const { preamble, sections } = splitSections(original)

    if (flags.has("list")) {
        const before = describeLimits(original.split(/\r?\n/))
        console.log(
            `${basename(file)}: ${String(before.lineCount)} lines, ${String(before.overLong.length)} over ${String(MAX_LINE_CHARS)} chars`,
        )
        reportOverLong(before.overLong)
        if (preamble.some((line) => line.trim() !== "")) console.log(`  ${PREAMBLE_ID} (${preamble.length} lines)`)
        for (const section of sections) console.log(`  ${section.id} (${section.lines.length} lines)`)
        return 0
    }

    const kept = []
    const dropped = []
    for (const section of sections) {
        if (matchesKept(section.id, keep, prefixes)) kept.push(section)
        else dropped.push(section)
    }
    if (prefixes.length > 0 && !kept.some((section) => prefixes.some((prefix) => section.id.startsWith(prefix)))) {
        throw new Error(`--keep-prefix matched no heading: ${prefixes.join(", ")}`)
    }
    if (kept.length === 0) throw new Error(`--keep matched no section; run --list to see the ${String(sections.length)} headings`)
    for (const wanted of keep) {
        if (!kept.some((section) => matchesKept(section.id, [wanted]))) {
            throw new Error(`--keep value matched no heading: ${wanted}`)
        }
    }

    const keptIds = new Set(kept.map((section) => section.id))
    const keptText = [
        ...preamble,
        ...sections.filter((section) => keptIds.has(section.id)).flatMap((section) => section.lines),
    ].join("\n")
    const keptLines = keptText.split(/\r?\n/)
    const after = describeLimits(keptLines)

    const archiveDir = join(dirname(file), "archive")
    const archiveFile = join(archiveDir, `${basename(file, extname(file))}-history.md`)
    const header = `\n<!-- archived from ${basename(file)} by scripts/coordinate-archive.mjs -->\n`
    const archiveChunk = dropped.flatMap((section) => section.lines).join("\n")

    console.log(
        `${basename(file)}: ${String(sections.length)} sections, keep ${String(kept.length)}, archive ${String(dropped.length)}`,
    )
    for (const section of dropped) console.log(`  -> ${archiveFile}: ${section.id}`)
    console.log(
        `live result: ${String(after.lineCount)} lines (limit ${String(MAX_LINES)}), ${String(after.overLong.length)} over ${String(MAX_LINE_CHARS)} chars`,
    )
    reportOverLong(after.overLong)
    if (!after.withinLimits)
        console.log("warning: the retained set still exceeds a limit; keep fewer sections or shorten the lines above")

    if (flags.has("dry-run")) {
        console.log("dry run: nothing written")
        return after.withinLimits ? 0 : 1
    }
    if (dropped.length === 0) {
        console.log("nothing to archive")
        return after.withinLimits ? 0 : 1
    }

    await mkdir(archiveDir, { recursive: true })
    const existing = existsSync(archiveFile) ? await readFile(archiveFile, "utf8") : ""
    await writeAtomic(archiveFile, `${existing}${header}${archiveChunk}\n`)
    await writeAtomic(file, `${keptText}\n`)

    const readBack = await readFile(file, "utf8")
    if (readBack !== `${keptText}\n`) throw new Error("live file read-back does not match the intended content")
    const archiveRead = await readFile(archiveFile, "utf8")
    if (!archiveRead.includes(archiveChunk)) throw new Error("archive read-back lost the moved sections")
    console.log(`wrote ${archiveFile} and ${basename(file)}; both read back`)
    return after.withinLimits ? 0 : 1
}

/** Replace a file through a temporary sibling so a partial write never lands. */
async function writeAtomic(target, content) {
    const temp = `${target}.tmp-${String(process.pid)}`
    try {
        await writeFile(temp, content, "utf8")
        await rename(temp, target)
    } finally {
        await rm(temp, { force: true })
    }
}

if (process.argv[1] && import.meta.url.endsWith(basename(process.argv[1]))) {
    try {
        process.exitCode = await main(process.argv.slice(2))
    } catch (error) {
        console.error(`coordinate-archive: ${error instanceof Error ? error.message : String(error)}`)
        process.exitCode = 2
    }
}
