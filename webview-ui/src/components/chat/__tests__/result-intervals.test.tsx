import type { UiMessage } from "@shared/ExtensionMessage"
import {
    GetResultIntervalResponse,
    GetTaskRateMetricsResponse,
    TaskRateMetricsResolution,
    TaskRateUsageQuality,
} from "@shared/proto/dline/task"
import { convertClineMessageToProto, convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import { act, renderHook, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { useResultStats } from "../chat-view/hooks/useResultStats"

const rpc = vi.hoisted(() => ({ getResultInterval: vi.fn(), getTaskRateMetrics: vi.fn() }))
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
        requestCount: 1,
        outputTokens: tokensOut,
        inputTokens: 25,
        usageAvailable: true,
        usageQuality: TaskRateUsageQuality.TASK_RATE_USAGE_QUALITY_EXACT,
    }
}

beforeEach(() => {
    state.taskViewState = { taskId: "task", taskInstanceId: "opening" }
    state.firstItemIndex = 0
    rpc.getResultInterval.mockReset()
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
        expect(rpc.getTaskRateMetrics.mock.calls[0][0]).toMatchObject({
            startMs: 5001,
            endMs: 35001,
            resolution: TaskRateMetricsResolution.TASK_RATE_METRICS_RESOLUTION_RESULT,
        })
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
        rpc.getResultInterval.mockResolvedValue(
            GetResultIntervalResponse.create({
                ...state.taskViewState,
                interval: {
                    startedAt: 5000,
                    endedAt: report.ts,
                    rounds: 1,
                    incomplete: true,
                    requests: {},
                    additional: { inputTokens: 5, outputTokens: 4 },
                },
            }),
        )
        rpc.getTaskRateMetrics.mockResolvedValue(
            GetTaskRateMetricsResponse.create({ ...state.taskViewState, points: [measurement(2000, 100)] }),
        )
        const { result } = renderHook(() => useResultStats(report))
        expect(result.current).toBeUndefined()
        await waitFor(() => expect(result.current?.tps).toBe(50))
        expect(result.current).toMatchObject({ startedAt: 5000, inputTokens: 30, outputTokens: 104, rounds: 1 })
    })

    it("shows totals on the final frame and resolves a reopened history once even if the visible page moves", async () => {
        const interval = {
            startedAt: 5000,
            endedAt: done.ts,
            rounds: 1,
            requests: { inputTokens: 100, outputTokens: 30, cacheReads: 70 },
            additional: {},
            toolCalls: 1,
            toolUsage: [{ tool: "attempt_completion", count: 1 }],
            compactions: 0,
            incomplete: false,
        }
        const row = convertProtoToClineMessage(convertClineMessageToProto({ ...done, resultInterval: interval }))
        state.firstItemIndex = 840
        state.clineMessages = [row]
        const { result, rerender } = renderHook(useResultStats, { initialProps: row })
        const expected = { inputTokens: 100, outputTokens: 30, cacheHitRate: 0.7 }
        expect(result.current).toMatchObject(expected)
        expect(rpc.getResultInterval).not.toHaveBeenCalled()
        const history = Promise.withResolvers<GetResultIntervalResponse>()
        rpc.getResultInterval.mockReturnValueOnce(history.promise)
        state.taskViewState = { taskId: "task", taskInstanceId: "history" }
        state.clineMessages = [done]
        rerender(done)
        expect(result.current).toBeUndefined()
        state.firstItemIndex = 640
        rerender(done)
        await act(async () => history.resolve(GetResultIntervalResponse.create({ ...state.taskViewState, interval })))
        expect(result.current).toMatchObject(expected)
        expect(rpc.getResultInterval).toHaveBeenCalledTimes(1)
        expect(rpc.getResultInterval.mock.calls[0][0]).toMatchObject({ ...state.taskViewState, resultTs: done.ts })
    })

    it.each([
        { name: "all attempts", requests: 2, duration: 4000, output: 100, tps: 25 },
        { name: "a missing request masked by retries", requests: 1, duration: 4000, output: 100, tps: undefined },
        { name: "zero duration", requests: 2, duration: 0, output: 100, tps: undefined },
        { name: "unrelated output", requests: 2, duration: 4000, output: 120, tps: undefined },
    ])("uses only matching measured main-task output: $name", async ({ requests, duration, output, tps }) => {
        state.clineMessages = [
            plan,
            send(7000, { tokensIn: 10, tokensOut: 30 }),
            { ts: 8500, type: "say", say: "subagent_usage", text: '{"tokensOut":20}' },
            send(39000, { tokensIn: 20, tokensOut: 70 }),
            done,
        ]
        const response = GetTaskRateMetricsResponse.create({
            ...state.taskViewState,
            points: [{ ...measurement(duration, output), requestCount: requests, providerRoundCount: 3 }],
        })
        const pending = Promise.withResolvers<GetTaskRateMetricsResponse>()
        rpc.getTaskRateMetrics.mockReturnValueOnce(pending.promise)
        const { result } = renderHook(() => useResultStats(done))
        expect(result.current?.outputTokens).toBe(120)
        await act(async () => pending.resolve(response))
        expect(result.current?.tps).toBe(tps)
        expect(result.current?.outputTokens).toBe(120)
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
