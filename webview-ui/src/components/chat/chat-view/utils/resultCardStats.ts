import { addUsage, isTokenCount, type ResultInterval, sum, type UsageTotals } from "@shared/chat/resultInterval"
import { type TaskRateMetricPoint, TaskRateUsageQuality } from "@shared/proto/dline/task"

export interface ResultMetrics extends UsageTotals {
    readonly tps: number
    readonly estimated: boolean
}

export function providerMetrics(points: readonly TaskRateMetricPoint[], rounds: number): ResultMetrics | undefined {
    const totals: UsageTotals = {}
    let duration = 0
    let count = 0
    let estimated = false
    for (const point of points) {
        if (!point.requestCount || point.providerRoundCount < point.requestCount) return undefined
        if (!point.usageAvailable || !isTokenCount(point.inputTokens) || !isTokenCount(point.outputTokens)) return undefined
        if (!isTokenCount(point.providerDurationMs) || point.providerDurationMs === 0) return undefined
        count += point.requestCount
        duration += point.providerDurationMs
        estimated ||= point.provisional || point.usageQuality !== TaskRateUsageQuality.TASK_RATE_USAGE_QUALITY_EXACT
        addUsage(totals, {
            tokensIn: point.inputTokens,
            tokensOut: point.outputTokens,
            cacheReads: point.cacheUsageAvailable ? point.cacheReadTokens : undefined,
            cacheWrites: point.cacheWriteTokens,
        })
    }
    // Retries add generation time, but cannot make up for a missing logical request.
    if (count !== rounds || duration <= 0 || totals.outputTokens === undefined) return undefined
    return { ...totals, tps: (totals.outputTokens * 1000) / duration, estimated }
}

/** Never add the provider's copy of the same requests to their transcript usage. */
export function resultFigures(interval: ResultInterval, metrics?: ResultMetrics) {
    const main = interval.incomplete && metrics ? metrics : interval.requests
    const extra = interval.additional
    const inputTokens = sum(main.inputTokens, extra.inputTokens)
    const cacheReads = sum(main.cacheReads, extra.cacheReads)
    const matches = main.outputTokens === metrics?.outputTokens
    return {
        startedAt: interval.startedAt,
        endedAt: interval.endedAt,
        workMs: interval.workMs,
        rounds: interval.rounds,
        toolCalls: interval.toolCalls,
        toolUsage: interval.toolUsage,
        compactions: interval.compactions,
        inputTokens,
        outputTokens: sum(main.outputTokens, extra.outputTokens),
        cacheReads,
        cacheWrites: sum(main.cacheWrites, extra.cacheWrites),
        cacheHitRate: inputTokens && cacheReads !== undefined ? cacheReads / inputTokens : undefined,
        tps: matches ? metrics?.tps : undefined,
        estimated: interval.incomplete && (metrics?.estimated ?? true),
        estimatedRate: metrics?.estimated,
    }
}
