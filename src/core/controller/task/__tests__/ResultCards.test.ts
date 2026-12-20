import type { UiMessage } from "@shared/ExtensionMessage"
import { GetResultIntervalResponse } from "@shared/proto/dline/task"
import { ClineMessage } from "@shared/proto/dline/ui"
import { convertProtoToClineMessage, fromResultSummary } from "@shared/proto-conversions/cline-message"
import { expect, it } from "vitest"
import type { Controller } from "../.."
import { getResultInterval, liveMessage } from "../getResultInterval"

const opening = { taskId: "task", taskInstanceId: "active" }
const done: UiMessage = { type: "say", say: "completion_result", ts: 40000, text: "Done" }
const ask: UiMessage = { type: "ask", ask: "completion_result", ts: 40000, text: "Done", interactionId: "completion" }
const rows: UiMessage[] = [
    { ts: 1000, type: "say", say: "task", text: "start" },
    { ts: 2000, type: "say", say: "api_req_started", text: '{"tokensIn":999,"tokensOut":888}' },
    { ts: 5000, type: "ask", ask: "make_plan", text: "Plan" },
    { ts: 6000, type: "say", say: "api_req_started", text: '{"tokensIn":20,"cacheWrites":10,"cacheReads":70,"tokensOut":15}' },
    ...Array.from({ length: 420 }, (_, i): UiMessage => ({ ts: 7000 + i, type: "say", say: "text", text: "not sent" })),
    { ts: 9000, type: "say", say: "subagent_usage", text: '{"tokensIn":10,"tokensOut":5}' },
    { ts: 39000, type: "say", say: "api_req_started", text: '{"tokensIn":10,"cacheReads":20,"tokensOut":35}' },
]
const expected = {
    startedAt: 5000,
    endedAt: 40000,
    rounds: 2,
    requests: { inputTokens: 130, outputTokens: 50, cacheReads: 90, cacheWrites: 10 },
    additional: { inputTokens: 10, outputTokens: 5 },
    toolCalls: 1,
    incomplete: false,
}

it("publishes the complete interval with both live row forms, but never a preview or a persisted copy", () => {
    for (const row of [done, ask]) {
        const task = { ...opening, owners: { messages: { clineMessages: [...rows, row] } } }
        const controller = { task, currentOpening: () => task } as unknown as Controller
        const wire = liveMessage(controller, opening, row)
        const received = convertProtoToClineMessage(ClineMessage.decode(ClineMessage.encode(wire).finish()))
        expect(received.resultInterval).toMatchObject(expected)
        expect(row).not.toHaveProperty("resultInterval")
        expect(liveMessage(controller, opening, { ...row, partial: true }).resultInterval).toBeUndefined()
    }
})

it("rebuilds a long interval on a history-only opening without returning the intervening messages", async () => {
    const history = { ...opening, taskInstanceId: "history" }
    const transcript = [...rows, done, ask, { ...done, ts: 50000 }]
    const controller = {
        currentOpening: () => history,
        fetchCurrentTaskMessages: async (start: number, count: number, anchor?: number) => {
            const startIndex = anchor === undefined ? start : transcript.map((row) => row.ts).lastIndexOf(anchor)
            return {
                startIndex,
                anchorFound: startIndex >= 0,
                totalCount: transcript.length,
                messages: transcript.slice(startIndex, startIndex + count),
            }
        },
    } as unknown as Controller
    const response = await getResultInterval(controller, { ...history, resultTs: ask.ts })
    const received = GetResultIntervalResponse.decode(GetResultIntervalResponse.encode(response).finish())
    expect(received).toMatchObject(history)
    expect(fromResultSummary(received.interval)).toMatchObject(expected)
    await expect(getResultInterval(controller, { ...opening, resultTs: done.ts })).rejects.toThrow()
    await expect(getResultInterval(controller, { ...history, resultTs: 7000 })).resolves.toMatchObject({ interval: undefined })
})
