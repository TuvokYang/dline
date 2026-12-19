import { type ResultInterval, resultInterval } from "@shared/chat/resultInterval"
import type { UiMessage } from "@shared/ExtensionMessage"
import { GetResultIntervalRequest, GetTaskRateMetricsRequest, TaskRateMetricsResolution } from "@shared/proto/dline/task"
import { fromResultSummary } from "@shared/proto-conversions/cline-message"
import { useEffect, useMemo, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { TaskServiceClient } from "@/services/grpc-client"
import { providerMetrics, type ResultMetrics, resultFigures } from "../utils/resultCardStats"

export function useResultStats(result: UiMessage) {
    const { clineMessages, firstItemIndex, messageIndexSpace, taskViewState, taskTitleMessage } = useExtensionState()
    const { ts, resultInterval: pushed } = result
    const { taskId, taskInstanceId } = taskViewState ?? {}
    const taskStart = firstItemIndex === 0 ? taskTitleMessage?.ts : undefined
    const local = useMemo(() => pushed ?? resultInterval(clineMessages, ts, taskStart), [clineMessages, pushed, taskStart, ts])
    // Moving the visible page or publishing a checkpoint does not change a settled result's identity.
    const key = JSON.stringify([taskId, taskInstanceId, messageIndexSpace, ts])
    const [loaded, setLoaded] = useState<{ key: string; interval: ResultInterval }>()
    const cached = loaded?.key === key ? loaded.interval : undefined
    const needsSummary = !cached && !local && firstItemIndex > 0
    useEffect(() => {
        if (!needsSummary || !taskId || !taskInstanceId) return
        let current = true
        void TaskServiceClient.getResultInterval(GetResultIntervalRequest.create({ taskId, taskInstanceId, resultTs: ts }))
            .then((data) => {
                if (!current || data.taskId !== taskId || data.taskInstanceId !== taskInstanceId) return
                const interval = fromResultSummary(data.interval)
                if (interval?.endedAt === ts) setLoaded({ key, interval })
            })
            .catch(() => {
                // The opening may have closed. Never display a partial page as the whole interval.
            })
        return () => {
            current = false
        }
    }, [key, needsSummary, taskId, taskInstanceId, ts])

    const interval = local ?? cached
    const startedAt = interval?.startedAt
    const rounds = interval?.rounds
    const rangeKey = JSON.stringify([taskId, taskInstanceId, messageIndexSpace, startedAt, ts, rounds])
    const [measurement, setMeasurement] = useState<{ key: string; metrics: ResultMetrics }>()
    useEffect(() => {
        if (!taskId || !taskInstanceId || !rounds || startedAt === undefined || startedAt >= ts) return
        let current = true
        // The final send can finish after the preview took its timestamp. Attribute by send start.
        void TaskServiceClient.getTaskRateMetrics(
            GetTaskRateMetricsRequest.create({
                taskId,
                taskInstanceId,
                resolution: TaskRateMetricsResolution.TASK_RATE_METRICS_RESOLUTION_RESULT,
                startMs: startedAt + 1,
                endMs: ts + 1,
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
