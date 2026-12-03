import { ConflictError, GROUP_PREFIX, readAfter, readChannel, updateChannel } from "./bus-channel.mjs"

export const COORDINATOR = "coordinator"
export const replies = new Map([
    ["allow-work", "request-authorization"],
    ["deny-work", "request-authorization"],
    ["accept-review", "request-review"],
    ["request-changes", "request-review"],
])
export const requests = new Set(replies.values())
export const coordinatorKinds = new Set([
    "assign",
    "revise",
    "answer",
    "verdict",
    "release",
    "dismiss",
    "violation",
    ...replies.keys(),
])
export const domainKinds = new Set(["ack", "question", "evidence", "notstarted", ...requests])
export const postKinds = new Set([...coordinatorKinds, ...domainKinds, "progress"])
export const deliveryKinds = new Set([...postKinds, "waiting", "reminder", "unwait"])

/** A request remains open until its corresponding decision or a newer revision of the item. */
export function pendingRequests(messages) {
    const pending = new Map()
    for (const message of messages) {
        if (message.kind === "assign" || message.kind === "revise") {
            for (const [seq, request] of pending) {
                if (request.item === message.item && request.rev < message.rev) pending.delete(seq)
            }
        }
        if (requests.has(message.kind) || message.kind === "question") pending.set(message.seq, message)
        if (replies.has(message.kind) || message.kind === "answer") pending.delete(message.replyTo)
    }
    return pending
}

export function validateDecision(record, messages) {
    const expected = record.kind === "answer" ? "question" : replies.get(record.kind)
    if (!expected) return
    const pending = pendingRequests(messages)
    if (record.kind === "answer" && record.replyTo === undefined) {
        const candidates = [...pending.values()].filter(
            (request) => request.kind === expected && request.item === record.item && request.rev === record.rev,
        )
        if (candidates.length === 0) return
        if (candidates.length > 1) throw new ConflictError("select the question with --reply-to")
        record.replyTo = candidates[0].seq
    }
    const request = pending.get(record.replyTo)
    if (request?.kind !== expected || request.item !== record.item || request.rev !== record.rev) {
        throw new ConflictError(`${record.kind} needs an open ${expected} on the same channel, item and revision`)
    }
}

export function matchesWait(message, role, criteria) {
    const recipient = criteria.group ? `${GROUP_PREFIX}${criteria.group}` : role
    return (
        message.seq > criteria.after &&
        message.to === recipient &&
        criteria.kinds.includes(message.kind) &&
        (criteria.replyTo === undefined || message.replyTo === criteria.replyTo)
    )
}

/** The latest waiting record survives foreground command timeouts and daemon restarts. */
export function activeWait(messages) {
    const wait = messages.findLast((message) => message.kind === "waiting")
    if (!wait) return
    for (const message of messages) {
        if (message.seq <= wait.seq) continue
        if (message.kind === "dismiss" || message.kind === "unwait" || message.kind === "wait-ended") return
        if (!wait.criteria.group && matchesWait(message, wait.from, wait.criteria)) return
    }
    return wait
}

export function beginWait(busDir, role, criteria, reason) {
    return updateChannel(busDir, role, async (messages) => {
        const watched = await readAfter(busDir, criteria.group ? `${GROUP_PREFIX}${criteria.group}` : role, criteria.after)
        if (
            watched.some(
                (message) => matchesWait(message, role, criteria) || message.kind === "dismiss" || message.kind === "unwait",
            )
        )
            return
        const previous = activeWait(messages)
        if (
            previous?.body === reason &&
            previous.criteria.group === criteria.group &&
            previous.criteria.replyTo === criteria.replyTo &&
            previous.criteria.kinds.join() === criteria.kinds.join()
        )
            return
        return { kind: "waiting", from: role, to: COORDINATOR, body: reason, criteria }
    })
}

const reminderInterval = 600_000

function reminderDue(messages, wait, now) {
    const last = messages.findLast((message) => message.kind === "reminder" && message.waitSeq === wait.seq)
    return now - Date.parse((last ?? wait).at) >= reminderInterval
}

/** A delayed tick emits one reminder. Recheck under the channel lock before posting. */
export async function tickWait(busDir, role, messages, now = Date.now()) {
    const wait = activeWait(messages)
    if (!wait || !reminderDue(messages, wait, now)) return
    return updateChannel(busDir, role, async (latest) => {
        const current = activeWait(latest)
        if (current?.seq !== wait.seq || !reminderDue(latest, current, now)) return
        if (wait.criteria.group) {
            const group = await readChannel(busDir, `${GROUP_PREFIX}${wait.criteria.group}`)
            if (group.messages.some((message) => matchesWait(message, role, wait.criteria))) {
                return { kind: "wait-ended", from: role, to: role, waitSeq: wait.seq }
            }
        }
        return {
            kind: "reminder",
            from: role,
            to: role,
            waitSeq: wait.seq,
            at: new Date(now).toISOString(),
            body: `Still waiting since ${wait.at}: ${wait.body}. Check current or continue the foreground wait.`,
        }
    })
}
