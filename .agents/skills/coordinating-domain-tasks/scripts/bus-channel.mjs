import { appendFile, mkdir, open, readFile, rm } from "node:fs/promises"
import { basename, dirname, join } from "node:path"
import { setTimeout as sleep } from "node:timers/promises"

export class ConflictError extends Error {}
export class UsageError extends Error {}
export const GROUP_PREFIX = "group:"
export const groupName = (target) => (target?.startsWith(GROUP_PREFIX) ? target.slice(GROUP_PREFIX.length) : null)

export function channelPath(busDir, channel) {
    const group = groupName(channel)
    const name = group ?? channel
    if (!/^[A-Za-z0-9._-]+$/.test(name)) throw new UsageError(`invalid channel or group name: ${name}`)
    return group === null ? join(busDir, `${name}.jsonl`) : join(busDir, "groups", `${name}.jsonl`)
}

export async function readChannel(busDir, channel) {
    const path = channelPath(busDir, channel)
    const text = await readFile(path, "utf8").catch((error) => {
        if (error.code === "ENOENT") return ""
        throw error
    })
    const messages = []
    let archivedThrough = 0
    const lines = text.split("\n")
    for (const [index, line] of lines.entries()) {
        if (!line.trim()) continue
        let record
        try {
            record = JSON.parse(line)
        } catch {
            if (index === lines.length - 1) break
            throw new ConflictError(`corrupt channel line ${index + 1} in ${basename(path)}`)
        }
        if (record.meta === "archive-cursor") archivedThrough = Math.max(archivedThrough, Number(record.through) || 0)
        else messages.push(record)
    }
    return { messages, archivedThrough }
}

export function archivePath(busDir, channel) {
    return join(dirname(busDir), "archive", "bus", `${channel}.jsonl`)
}

export async function readArchive(busDir, channel) {
    const path = archivePath(busDir, channel)
    const text = await readFile(path, "utf8").catch((error) => {
        if (error.code === "ENOENT") return ""
        throw error
    })
    return text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith("<!--"))
        .map((line) => JSON.parse(line))
}

export async function readAfter(busDir, channel, after, live) {
    const { messages, archivedThrough } = live ?? (await readChannel(busDir, channel))
    const archived = after < archivedThrough ? await readArchive(busDir, channel) : []
    return [...archived.filter((message) => message.seq <= archivedThrough), ...messages].filter((message) => message.seq > after)
}

export async function withLock(busDir, work) {
    await mkdir(busDir, { recursive: true })
    const path = join(busDir, ".lock")
    const deadline = Date.now() + 15_000
    for (;;) {
        let handle
        try {
            handle = await open(path, "wx")
        } catch (error) {
            if (error.code !== "EEXIST") throw error
            const stamp = Number(await readFile(path, "utf8").catch(() => ""))
            if (stamp > 0 && Date.now() - stamp > 60_000) await rm(path, { force: true })
            else if (Date.now() > deadline) throw new ConflictError(`lock is held: ${path}`)
            else await sleep(20)
            continue
        }
        try {
            await handle.writeFile(String(Date.now()))
            return await work()
        } finally {
            await handle.close()
            await rm(path, { force: true })
        }
    }
}

/** Choose and append under the same lock as archive rotation and concurrent replies. */
export function updateChannel(busDir, channel, choose) {
    return withLock(busDir, async () => {
        const { messages, archivedThrough } = await readChannel(busDir, channel)
        const record = await choose(messages)
        if (!record) return
        const seq = Math.max(archivedThrough, messages.at(-1)?.seq ?? 0) + 1
        const posted = { seq, at: new Date().toISOString(), ...record }
        const path = channelPath(busDir, channel)
        await mkdir(dirname(path), { recursive: true })
        await appendFile(path, `${JSON.stringify(posted)}\n`, "utf8")
        return posted
    })
}
