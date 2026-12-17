import type { UiMessage } from "@shared/ExtensionMessage"
import { GetTaskRateMetricsResponse, TaskRateUsageQuality } from "@shared/proto/dline/task"
import { convertClineMessageToProto } from "@shared/proto-conversions/cline-message"
import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useResultStats } from "../chat-view/hooks/useResultStats"

const rpc = vi.hoisted(() => ({ fetchMessage: vi.fn(), getTaskRateMetrics: vi.fn() }))
vi.mock("@/services/grpc-client", () => ({ TaskServiceClient: rpc }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))

const state = {
    taskViewState: { taskId: "task", taskInstanceId: "opening" },
    taskTitleMessage: { ts: 1000, type: "say", say: "task", text: "Start" },
    clineMessages: [] as UiMessage[],
    firstItemIndex: 0,
}
const plan: UiMessage = { ts: 5000, type: "ask", ask: "make_plan", text: "Plan" }
const report: UiMessage = { ts: 35000, type: "ask", ask: "generate_report", text: "Report" }
const done: UiMessage = { ts: 40000, type: "say", say: "completion_result", text: "Done" }
const send = (ts: number, usage: object): UiMessage => ({ ts, type: "say", say: "api_req_started", text: JSON.stringify(usage) })

function measurement(duration: number, tokensOut: number) {
    return {
        providerDurationMs: duration,
        providerRoundCount: 1,
        outputTokens: tokensOut,
        inputTokens: 25,
        usageAvailable: true,
        usageQuality: TaskRateUsageQuality.TASK_RATE_USAGE_QUALITY_EXACT,
    }
}

beforeEach(() => {
    state.taskViewState = { taskId: "task", taskInstanceId: "opening" }
    state.firstItemIndex = 0
    rpc.fetchMessage.mockReset()
    rpc.getTaskRateMetrics.mockReset().mockResolvedValue(GetTaskRateMetricsResponse.create(state.taskViewState))
})

describe("result intervals in the chat history", () => {
    it("separates adjacent results, excludes waits and weights cache hits and output speed by their denominators", async () => {
        state.clineMessages = [
            send(2000, { tokensIn: 10000, tokensOut: 1000 }),
            plan,
            send(10000, { tokensIn: 20, cacheWrites: 10, cacheReads: 70, tokensOut: 30 }),
            { ts: 11000, type: "say", say: "command" },
            { ts: 12000, type: "say", say: "command_output", commandTs: 11000 },
            { ts: 13000, type: "say", say: "user_feedback", queuedInputMode: "steering" },
            { ts: 14000, type: "ask", ask: "followup", text: "Which?" },
            { ts: 29000, type: "say", say: "user_feedback" },
            send(30000, { tokensIn: 150, cacheReads: 50 }),
            { ts: 31000, type: "say", say: "api_req_finished", text: '{"tokensOut":70}' },
            { ts: 32000, type: "ask", ask: "completion_result", partial: true, text: "Preview" },
            report,
            send(36000, { tokensIn: 50, tokensOut: 10, cacheReads: 0 }),
            done,
            { ...done, type: "ask", say: undefined, ask: "completion_result" },
        ]
        rpc.getTaskRateMetrics.mockResolvedValueOnce(
            GetTaskRateMetricsResponse.create({ ...state.taskViewState, points: [measurement(1000, 30), measurement(3000, 70)] }),
        )
        const { result, rerender } = renderHook(useResultStats, { initialProps: report })
        await waitFor(() => expect(result.current?.tps).toBe(25))
        expect(result.current).toMatchObject({
            startedAt: 5000,
            endedAt: 35000,
            workMs: 9000,
            toolCalls: 3,
            toolUsage: [
                { tool: "execute_command", count: 1 },
                { tool: "ask_followup_question", count: 1 },
                { tool: "generate_report", count: 1 },
            ],
            rounds: 2,
            inputTokens: 300,
            outputTokens: 100,
            cacheHitRate: 0.4,
        })
        expect(rpc.getTaskRateMetrics.mock.calls[0][0]).toMatchObject({ startMs: 5001, endMs: 35001 })
        rerender(done)
        expect(result.current).toMatchObject({ startedAt: 35000, rounds: 1, inputTokens: 50, cacheHitRate: 0, toolCalls: 1 })
        expect(result.current?.toolUsage).toEqual([{ tool: "attempt_completion", count: 1 }])
        expect(result.current?.tps).toBeUndefined()
        rerender(plan)
        expect(result.current).toMatchObject({ startedAt: 1000, inputTokens: 10000, workMs: 3000 })
        expect(result.current?.cacheHitRate).toBeUndefined()
    })

    it("reads through the message window and fills a missing request without counting subagent usage twice", async () => {
        state.firstItemIndex = 2
        state.clineMessages = [{ ts: 32000, type: "say", say: "subagent_usage", text: '{"tokensIn":5,"tokensOut":4}' }, report]
        rpc.fetchMessage.mockResolvedValue({
            ...state.taskViewState,
            startIndex: 0,
            messages: [plan, send(9000, {})].map(convertClineMessageToProto),
        })
        rpc.getTaskRateMetrics.mockResolvedValue(
            GetTaskRateMetricsResponse.create({ ...state.taskViewState, points: [measurement(2000, 100)] }),
        )
        const { result } = renderHook(() => useResultStats(report))
        expect(result.current).toBeUndefined()
        await waitFor(() => expect(result.current?.tps).toBe(50))
        expect(result.current).toMatchObject({ startedAt: 5000, inputTokens: 30, outputTokens: 104, rounds: 1 })
    })

    it("never carries a late rate into a reopened task or substitutes elapsed time for missing metrics", async () => {
        state.clineMessages = [send(2000, { tokensIn: 0, tokensOut: 20 }), plan]
        const previous = Promise.withResolvers<GetTaskRateMetricsResponse>()
        const old = GetTaskRateMetricsResponse.create({ ...state.taskViewState, points: [measurement(1000, 20)] })
        rpc.getTaskRateMetrics.mockReturnValueOnce(previous.promise).mockRejectedValueOnce(new Error("Unavailable"))
        const { result, rerender } = renderHook(() => useResultStats(plan))
        state.taskViewState = { taskId: "task", taskInstanceId: "another" }
        rerender()
        await act(async () => previous.resolve(old))
        expect(result.current?.outputTokens).toBe(20)
        expect(result.current?.tps).toBeUndefined()
        expect(result.current?.cacheHitRate).toBeUndefined()
    })
})
