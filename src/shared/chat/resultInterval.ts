import { parseMcpToolRequest } from "@shared/chat/mcpResponseRows"
import { COMPACTION_TOOL_NAME, messageToolKey } from "@shared/chat/messageTool"
import type { UiApiReqInfo, UiMessage, UiSayTool } from "@shared/ExtensionMessage"
import { isSettledTurnEnd } from "./turnEndRows"

export interface UsageTotals {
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

export function isResultCard(row: UiMessage): boolean {
    const kind = row.type === "ask" ? row.ask : row.say
    if (kind !== "completion_result" && !(row.type === "ask" && (kind === "make_plan" || kind === "generate_report")))
        return false
    return row.partial !== true && Boolean(row.text?.trim())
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
export function resultStartIndex(rows: readonly UiMessage[], end: number, resultTs = rows[end]?.ts): number {
    for (let index = end - 1; index >= 0; index--) {
        if (rows[index].ts !== resultTs && isResultStart(rows[index])) return index
    }
    return -1
}

/** Resolve by presentation identity, not an ordinal that may change when a window moves. */
export function resultInterval(rows: readonly UiMessage[], ts: number, taskStart?: number): ResultInterval | undefined {
    const end = resultIndex(rows, ts)
    if (end < 0) return undefined
    const start = resultStartIndex(rows, end)
    const startedAt = start < 0 ? taskStart : rows[start].ts
    if (startedAt === undefined) return undefined
    return summarizeResult(startedAt, rows[end], rows.slice(start + 1, end))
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

export function sum(left?: number, right?: number): number | undefined {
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

export function addUsage(totals: UsageTotals, usage?: UiApiReqInfo): void {
    const inParts = [usage?.tokensIn, usage?.cacheWrites, usage?.cacheReads].filter(isTokenCount)
    if (inParts.length > 0) totals.inputTokens = (totals.inputTokens ?? 0) + inParts.reduce((sum, value) => sum + value, 0)
    if (isTokenCount(usage?.tokensOut)) totals.outputTokens = sum(totals.outputTokens, usage.tokensOut)
    if (isTokenCount(usage?.cacheReads)) totals.cacheReads = sum(totals.cacheReads, usage.cacheReads)
    if (isTokenCount(usage?.cacheWrites)) totals.cacheWrites = sum(totals.cacheWrites, usage.cacheWrites)
}

export function isTokenCount(value: unknown): value is number {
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
