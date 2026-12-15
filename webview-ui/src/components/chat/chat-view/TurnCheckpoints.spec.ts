import type { UiMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { summarizeActivityFold } from "./utils/activityFoldSummary"
import { isActivityFold } from "./utils/chatRowKinds"
import { groupChatRows } from "./utils/messageUtils"

function checkpoint(ts: number, extra: Partial<UiMessage> = {}): UiMessage {
    return {
        ts,
        type: "say",
        say: "checkpoint_created",
        lastCheckpointHash: ["unchanged"],
        checkpointSource: { kind: "round_start", turnId: `request-${ts}` },
        ...extra,
    }
}

const request = (ts: number): UiMessage => ({ ts, type: "say", say: "api_req_started", text: "{}" })
const read = (ts: number): UiMessage => ({ ts, type: "say", say: "tool", text: JSON.stringify({ tool: "readFile", path: "a" }) })
const user: UiMessage = { ts: 1, type: "say", say: "user_feedback", text: "check" }
const command: UiMessage = { ts: 9, type: "say", say: "command", text: "echo test", commandStatus: "running" }
const prefix = [user, checkpoint(2), request(3), read(4)]

function turnRows(messages: UiMessage[]) {
    return groupChatRows(messages, undefined, { level: "user_turn" })
}

describe("turn checkpoint grouping", () => {
    it("folds a ready marker without hiding the current read group or command or claiming their usage", () => {
        const rows = turnRows([...prefix, checkpoint(5), request(6), read(7), command])
        const folds = rows.filter(isActivityFold)
        expect(folds).toHaveLength(1)
        expect(summarizeActivityFold(folds[0], new Map())).toMatchObject({ checkpoints: 2, rounds: 1 })
        expect(folds[0]._children.flat().map((m) => m.ts)).toEqual([2, 4, 5])
        const remaining = rows.slice(2).flat()
        expect(remaining.map((m) => m.ts)).toEqual([7, 9])
        expect(rows.at(-1)).toBe(command)
    })

    it("folds complete requests even if the window starts inside a turn, without crossing a new user message", () => {
        const next = { ...user, ts: 10 }
        const rows = turnRows([
            read(1),
            ...prefix.slice(1),
            checkpoint(5),
            request(6),
            read(7),
            next,
            checkpoint(11),
            request(12),
            read(13),
            { type: "say", ts: 14, say: "completion_result", text: "done" },
        ])
        expect(rows.filter(isActivityFold).map((fold) => fold.map((member) => member.ts))).toEqual([
            [2, 4, 5, 7],
            [11, 13],
        ])
        const visible = rows.filter((row) => !isActivityFold(row)).flat()
        expect(visible.map((member) => member.ts)).toEqual([1, 10, 14])
    })

    it("absorbs only a ready round marker while a new request is still empty", () => {
        const rows = turnRows([...prefix, checkpoint(5), request(6)])
        const folded = rows.filter(isActivityFold).flat()
        expect(folded.map((message) => message.ts)).toEqual([2, 4, 5])
        for (const extra of [{ partial: true }, { isCheckpointCheckedOut: true }]) {
            const protectedMarker = checkpoint(5, extra)
            const live = turnRows([...prefix, protectedMarker, request(6), read(7), command])
            expect(live.filter((row) => !isActivityFold(row)).flat()).toContain(protectedMarker)
        }
    })

    it("keeps the current round intact in the other modes", () => {
        for (const level of ["none", "round", "message_segment"] as const) {
            const marker = checkpoint(5)
            const rows = groupChatRows([...prefix, marker, request(6), command], undefined, { level })
            expect(rows.filter((row) => !isActivityFold(row)).flat()).toContain(marker)
        }
    })
})
