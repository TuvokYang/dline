import type { UiMessage } from "@shared/ExtensionMessage"
import { describe, expect, it } from "vitest"
import { translateUi, type UiTranslator } from "@/i18n/messages"
import { headCheckpoint, projectBrowserSession } from "../browser-session/browser-session-model"
import { completion, finishedRequest } from "./components/messages/activityFoldStoryFixtures"
import { describeActivityFoldParts, summarizeActivityFold } from "./utils/activityFoldSummary"
import { isActivityFold, isBrowserSession } from "./utils/chatRowKinds"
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
    it.each([false, true])("reports only actual MCP failures in folded turns (failed: %s)", (failed) => {
        const messages = [user, checkpoint(2), finishedRequest(3)]
        for (const requestTs of [4, 6, 8, 10]) {
            const call = { type: "use_mcp_tool", serverName: "workspace", toolName: "inspect", arguments: "{}" }
            const result = { type: "mcp_server_response", requestTs, responses: ["response"], isError: failed && requestTs === 8 }
            messages.push(
                { ts: requestTs, type: "say", say: "use_mcp_server", text: JSON.stringify(call) },
                { ts: requestTs + 1, type: "say", say: "mcp_server_response", text: JSON.stringify(result) },
            )
        }
        const [fold] = turnRows([...messages, completion(12, "Done")]).filter(isActivityFold)
        const summary = summarizeActivityFold(fold, new Map())
        for (const language of ["en", "zh-CN"] as const) {
            const t: UiTranslator = (key, ...args) => translateUi(language, key, ...args)
            const mcp = describeActivityFoldParts(summary, t).find((part) => part.kind === "mcp")
            expect(mcp?.isFailure).toBe(failed)
            expect(mcp?.text.match(/\d+/g)).toEqual(failed ? ["1", "4", "1"] : ["1", "4"])
            expect(mcp?.text).not.toMatch(/[,，]\s*[)）]/)
        }
    })

    it("keeps only each retained browser action's own capture across a rewind and a new branch", () => {
        const launch: UiMessage = { ts: 81, type: "say", say: "browser_action_launch", text: "https://example.invalid/" }
        const capture = (ts: number, screenshot: string): UiMessage => ({
            ts,
            type: "say",
            say: "browser_action_result",
            text: JSON.stringify({ screenshot }),
        })
        const click: UiMessage = { ts: 6, type: "say", say: "browser_action", text: '{"action":"click","coordinate":"4,2"}' }
        const retained = [user, request(90), launch, capture(82, "first")]
        const marker = checkpoint(4)
        const thought: UiMessage = { ts: 3, type: "say", say: "reasoning", text: "inspect" }
        const update: UiMessage = { ts: 89, type: "say", say: "text", text: "Checking the next page." }
        const pending = [...retained, update, marker, request(5), thought, click]
        const project = (messages: UiMessage[]) => {
            const session = groupChatRows(messages).find(isBrowserSession)
            if (!session) throw new Error("Browser session missing")
            return projectBrowserSession(session)
        }
        const original = project([...pending, capture(2, "discarded")])
        expect(headCheckpoint(original.steps)).toBeUndefined()
        expect(original.steps.flatMap((step) => step.lead)).toEqual([update, marker, thought])
        expect(original.steps.at(-1)?.page?.state.screenshot).toBe("discarded")
        expect(project(pending).steps.at(-1)?.page).toBeUndefined()
        expect(groupChatRows([...retained, update, command]).slice(-2)).toEqual([update, command])
        expect(project(retained).steps).toHaveLength(1)
        const branch = project([...retained, checkpoint(42), request(43), { ...click, ts: 44 }, capture(45, "new")])
        expect(branch.pages.map((page) => page.state.screenshot)).toEqual(["first", "new"])
        expect(branch.steps[1].lead).toEqual([checkpoint(42)])
        expect(branch.steps[1].page).toBe(branch.pages[1])
    })

    it("never draws an explanation progress, failure or completion row when restoring old messages", () => {
        const history = ["generating", "error", "complete"].map(
            (status, ts): UiMessage => ({
                ts: ts + 12,
                type: "say",
                say: "generate_explanation",
                text: JSON.stringify({ status }),
            }),
        )
        const marker = checkpoint(15)
        expect(groupChatRows([user, ...history, marker, command]).flat()).toEqual([user, marker, command])
    })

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
