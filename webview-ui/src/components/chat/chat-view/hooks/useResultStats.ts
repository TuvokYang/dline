import type { TaskViewState, UiMessage } from "@shared/ExtensionMessage"
import { GetTaskRateMetricsRequest, TaskRateMetricsResolution } from "@shared/proto/dline/task"
import { convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import { useEffect, useMemo, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"
import { fetchTaskMessages } from "@/services/task-messages"
import {
    isResultStart,
    providerMetrics,
    type ResultMetrics,
    resultFigures,
    resultIndex,
    resultStartIndex,
    summarizeResult,
} from "../utils/resultCardStats"

const PAGE_SIZE = 200

type Opening = Pick<TaskViewState, "taskId" | "taskInstanceId">

async function loadPrecedingRows(opening: Opening, before: number, isCurrent: () => boolean): Promise<UiMessage[] | undefined> {
    const pages: UiMessage[][] = []
    while (before > 0 && isCurrent()) {
        const start = Math.max(0, before - PAGE_SIZE)
        const count = before - start
        const page = await fetchTaskMessages(opening, start, count)
        if (!isCurrent() || Number(page.startIndex) !== start || page.messages.length !== count) return undefined
        const rows = page.messages.map(convertProtoToClineMessage)
        const anchor = resultStartIndex(rows, rows.length)
        pages.push(anchor === -1 ? rows : rows.slice(anchor))
        if (anchor !== -1) break
        before = start
    }
    return isCurrent() ? pages.reverse().flat() : undefined
}

export function useResultStats(result: UiMessage) {
    const { clineMessages, firstItemIndex, messageIndexSpace, messageWindowRevision, taskViewState, taskTitleMessage } =
        useExtensionState()
    const { ts } = result
    const window = useMemo(() => {
        const end = resultIndex(clineMessages, ts)
        return { start: resultStartIndex(clineMessages, end), end }
    }, [clineMessages, ts])
    const { taskId, taskInstanceId } = taskViewState ?? {}
    const needsPrefix = window.start === -1 && window.end >= 0 && firstItemIndex > 0
    const key = JSON.stringify([taskId, taskInstanceId, ts, firstItemIndex, messageIndexSpace, messageWindowRevision])
    const [prefix, setPrefix] = useState<{ key: string; rows: UiMessage[] }>()

    useEffect(() => {
        if (!needsPrefix || !taskId || !taskInstanceId) return
        let current = true
        void loadPrecedingRows({ taskId, taskInstanceId }, firstItemIndex, () => current)
            .then((rows) => {
                if (current && rows) setPrefix({ key, rows })
            })
            .catch(() => {
                // A closed opening or failed history read leaves the interval unavailable.
            })
        return () => {
            current = false
        }
    }, [firstItemIndex, key, needsPrefix, taskId, taskInstanceId])

    const interval = useMemo(() => {
        if (window.end < 0) return undefined
        if (window.start >= 0) {
            return summarizeResult(clineMessages[window.start].ts, result, clineMessages.slice(window.start + 1, window.end))
        }
        const earlier = needsPrefix ? (prefix?.key === key ? prefix.rows : undefined) : []
        if (!earlier) return undefined
        const first = earlier[0]
        const anchor = first && isResultStart(first) ? first : taskTitleMessage
        if (!anchor) return undefined
        return summarizeResult(anchor.ts, result, [
            ...earlier.slice(first === anchor ? 1 : 0),
            ...clineMessages.slice(0, window.end),
        ])
    }, [clineMessages, key, needsPrefix, prefix, result, taskTitleMessage, window])

    const startedAt = interval?.startedAt
    const rounds = interval?.rounds
    const rangeKey = JSON.stringify([taskId, taskInstanceId, messageIndexSpace, startedAt, ts, rounds])
    const [measurement, setMeasurement] = useState<{ key: string; metrics: ResultMetrics }>()
    useEffect(() => {
        if (!taskId || !taskInstanceId || !rounds || startedAt === undefined || startedAt >= ts) return
        let current = true
        // The RPC filters the exact half-open interval before bucketing. Adjacent cards never share a send.
        void TaskServiceClient.getTaskRateMetrics(
            GetTaskRateMetricsRequest.create({
                taskId,
                taskInstanceId,
                resolution: TaskRateMetricsResolution.TASK_RATE_METRICS_RESOLUTION_DAY,
                startMs: startedAt + 1,
                endMs: ts + 1,
                maxPoints: 512,
            }),
        )
            .then((data) => {
                if (!current || data.taskId !== taskId || data.taskInstanceId !== taskInstanceId || data.truncated) return
                const metrics = providerMetrics(data.points, rounds)
                if (metrics && !data.degraded) setMeasurement({ key: rangeKey, metrics })
            })
            .catch(() => {
                // Historical messages still carry usage, but never a provider duration.
            })
        return () => {
            current = false
        }
    }, [taskId, taskInstanceId, startedAt, ts, rounds, rangeKey])

    return interval && resultFigures(interval, measurement?.key === rangeKey ? measurement.metrics : undefined)
}
