import { parseMcpToolRequest } from "@shared/chat/mcpResponseRows"
import { COMPACTION_TOOL_NAME, messageToolKey } from "@shared/chat/messageTool"
import type { UiApiReqInfo, UiMessage, UiSayTool } from "@shared/ExtensionMessage"
import { type TaskRateMetricPoint, TaskRateUsageQuality } from "@shared/proto/dline/task"
import { isSettledTurnEnd } from "./turnEndRows"

interface UsageTotals {
    inputTokens?: number
    outputTokens?: number
    cacheReads?: number
    cacheWrites?: number
}

export interface ResultInterval {
    readonly startedAt: number
    readonly endedAt: number
    readonly workMs?: number
    readonly rounds: number
    readonly toolCalls: number
    readonly toolUsage: readonly { tool: string; count: number }[]
    readonly compactions: number
    readonly requests: UsageTotals
    readonly additional: UsageTotals
    readonly incomplete: boolean
}

export interface ResultMetrics extends UsageTotals {
    readonly tps: number
    readonly estimated: boolean
}

export function isResultCard(row: UiMessage): boolean {
    if (row.partial === true || !row.text?.trim()) return false
    return row.type === "ask"
        ? row.ask === "make_plan" || row.ask === "generate_report" || row.ask === "completion_result"
        : row.say === "completion_result"
}

export function isResultStart(row: UiMessage): boolean {
    return isResultCard(row) || (row.type === "say" && row.say === "task")
}

/** The same result can move from a say to an ask without changing identity. */
export function resultIndex(rows: readonly UiMessage[], ts: number): number {
    for (let index = rows.length - 1; index >= 0; index--) {
        if (rows[index].ts === ts && isResultCard(rows[index])) return index
    }
    return -1
}

/** Return the nearest boundary before the specified row or the end of a page. */
export function resultStartIndex(rows: readonly UiMessage[], end: number): number {
    for (let index = end - 1; index >= 0; index--) {
        if (rows[index].ts !== rows[end]?.ts && isResultStart(rows[index])) return index
    }
    return -1
}

/** Attribute all rows after the opening boundary, including the closing tool, to this interval. */
export function summarizeResult(startedAt: number, result: UiMessage, rows: readonly UiMessage[]): ResultInterval {
    const tools = new Map<number, string>()
    const compactions = new Set<string | number>()
    const requests: UsageTotals = {}
    const additional: UsageTotals = {}
    let rounds = 0
    let workMs = 0
    let runningSince: number | undefined
    let request: UiApiReqInfo | undefined
    let incomplete = false

    const flushRequest = (finish?: UiApiReqInfo) => {
        if (!request) return
        const usage = finish ? { ...request, ...finish } : request
        if (!isTokenCount(usage.tokensIn) || !isTokenCount(usage.tokensOut)) incomplete = true
        addUsage(requests, usage)
        request = undefined
    }

    // A steering message does not stop work. A settled interaction does, until the next send.
    const stopWork = (end: number) => {
        if (runningSince === undefined) return
        workMs += Math.max(0, end - runningSince)
        runningSince = undefined
    }

    for (const row of rows) {
        if (row.partial === true || row.ts === result.ts) continue
        if (row.type === "say" && row.say === "api_req_started") {
            flushRequest()
            rounds++
            runningSince ??= row.ts
            request = readPayload<UiApiReqInfo>(row.text) ?? {}
        } else if (row.type === "say" && row.say === "api_req_finished") {
            flushRequest(readPayload<UiApiReqInfo>(row.text))
        } else if (row.type === "say" && (row.say === "subagent_usage" || row.say === "deleted_api_reqs")) {
            addUsage(additional, readPayload<UiApiReqInfo>(row.text))
        }
        if (isSettledTurnEnd(row)) stopWork(row.ts)
        const compaction = compactionKey(row)
        if (compaction !== undefined) compactions.add(compaction)
        const name = resultToolName(row)
        if (name) tools.set(row.ts, name)
    }
    tools.set(result.ts, messageToolKey(result) ?? "attempt_completion")
    const counts = new Map<string, number>()
    for (const name of tools.values()) counts.set(name, (counts.get(name) ?? 0) + 1)
    const toolUsage = Array.from(counts, ([tool, count]) => ({ tool, count })).sort((a, b) => b.count - a.count)
    flushRequest()
    stopWork(result.ts)
    return {
        startedAt,
        endedAt: result.ts,
        workMs: rounds > 0 && workMs <= result.ts - startedAt ? workMs : undefined,
        rounds,
        toolCalls: tools.size,
        toolUsage,
        compactions: compactions.size,
        requests,
        additional,
        incomplete,
    }
}

/** Range buckets are filtered by completion time before aggregation, unlike the recent-round feed. */
export function providerMetrics(points: readonly TaskRateMetricPoint[], rounds: number): ResultMetrics | undefined {
    const totals: UsageTotals = {}
    let duration = 0
    let count = 0
    let estimated = false
    for (const point of points) {
        if (!point.providerRoundCount) continue
        if (!point.usageAvailable || !isTokenCount(point.inputTokens) || !isTokenCount(point.outputTokens)) return undefined
        if (!isTokenCount(point.providerDurationMs) || point.providerDurationMs === 0) return undefined
        count += point.providerRoundCount
        duration += point.providerDurationMs
        estimated ||= point.provisional || point.usageQuality !== TaskRateUsageQuality.TASK_RATE_USAGE_QUALITY_EXACT
        addUsage(totals, {
            tokensIn: point.inputTokens,
            tokensOut: point.outputTokens,
            cacheReads: point.cacheUsageAvailable ? point.cacheReadTokens : undefined,
            cacheWrites: point.cacheWriteTokens,
        })
    }
    // Retries can contribute several measured attempts to one logical request.
    if (count < rounds || duration <= 0 || totals.outputTokens === undefined) return undefined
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

function sum(left?: number, right?: number): number | undefined {
    if (left === undefined) return right
    return left + (right ?? 0)
}

function resultToolName(row: UiMessage): string | undefined {
    const name = messageToolKey(row)
    if (name === "loadCapability") {
        const payload = readPayload<UiSayTool>(row.text)
        const kind = payload?.loadCapability?.kind ?? readPayload<{ kind?: string }>(row.text)?.kind
        if (kind === "skill" || kind === "workflow" || kind === "mcp") return `load_${kind}`
    }
    if (name === "use_mcp_tool") {
        const request = parseMcpToolRequest(row)
        if (request) return `${request.serverName}:${request.toolName}`
        if (readPayload<{ type?: string }>(row.text)?.type === "access_mcp_resource") return "access_mcp_resource"
    }
    if (name === "filesystemOperation") return "filesystem_operation"
    if (name === "focusChainChanged") return "change_todo_list"
    if (name) return name
    if (row.say === "subagent") {
        return readPayload<{ kind?: string }>(row.text)?.kind === "single" ? "use_subagent" : "use_subagents"
    }
    if (row.type === "ask") {
        if (row.ask === "act_mode_respond") return "working_respond"
        if (row.ask === "qna_respond" || row.ask === "report_bug") return row.ask
    } else if (row.say === "qna_respond" || row.say === "browser_action") return row.say
    return undefined
}

function compactionKey(row: UiMessage): string | number | undefined {
    if (row.type !== "say" || row.say !== "tool") return undefined
    const card = readPayload<UiSayTool>(row.text)
    if (card?.tool !== COMPACTION_TOOL_NAME) return undefined
    if (card.compactionStatus === "completed" && card.compactionDurable !== false) {
        return card.compactionOperationId || row.ts
    }
    // Older cards carried only a completed summary in their content.
    if (card.compactionStatus === undefined && typeof card.content === "string" && card.content.trim()) return row.ts
    return undefined
}

function addUsage(totals: UsageTotals, usage?: UiApiReqInfo): void {
    const inParts = [usage?.tokensIn, usage?.cacheWrites, usage?.cacheReads].filter(isTokenCount)
    if (inParts.length > 0) totals.inputTokens = (totals.inputTokens ?? 0) + inParts.reduce((sum, value) => sum + value, 0)
    if (isTokenCount(usage?.tokensOut)) totals.outputTokens = sum(totals.outputTokens, usage.tokensOut)
    if (isTokenCount(usage?.cacheReads)) totals.cacheReads = sum(totals.cacheReads, usage.cacheReads)
    if (isTokenCount(usage?.cacheWrites)) totals.cacheWrites = sum(totals.cacheWrites, usage.cacheWrites)
}

function isTokenCount(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value) && value >= 0
}

function readPayload<T extends object>(text: string | undefined): T | undefined {
    if (!text) return undefined
    try {
        const value: unknown = JSON.parse(text)
        return value !== null && typeof value === "object" ? (value as T) : undefined
    } catch {
        return undefined
    }
}
