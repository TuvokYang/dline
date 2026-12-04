import { COMPACTION_TOOL_NAME, messageToolKey } from "@shared/chat/messageTool"
import type { UiApiReqInfo, UiMessage, UiSayTool } from "@shared/ExtensionMessage"

export interface ResultStats {
    readonly startedAt: number
    readonly endedAt: number
    readonly inputTokens?: number
    readonly outputTokens?: number
    readonly toolCalls: number
    readonly compactions: number
}

interface UsageTotals {
    inputTokens?: number
    outputTokens?: number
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
export function summarizeResult(startedAt: number, result: UiMessage, rows: readonly UiMessage[]): ResultStats {
    const tools = new Set<number>([result.ts])
    const compactions = new Set<string | number>()
    const usage: UsageTotals = {}
    let request: UiApiReqInfo | undefined

    for (const row of rows) {
        if (row.partial === true || row.ts === result.ts) continue
        if (row.type === "say" && row.say === "api_req_started") {
            addUsage(usage, request)
            request = readPayload<UiApiReqInfo>(row.text) ?? {}
        } else if (row.type === "say" && row.say === "api_req_finished" && request) {
            // Legacy requests put usage in a separate finish row.
            addUsage(usage, { ...request, ...readPayload<UiApiReqInfo>(row.text) })
            request = undefined
        } else if (row.type === "say" && row.say === "subagent_usage") {
            addUsage(usage, readPayload<UiApiReqInfo>(row.text))
        }
        const compaction = compactionKey(row)
        if (compaction !== undefined) compactions.add(compaction)
        if (messageToolKey(row) || isDedicatedTool(row)) tools.add(row.ts)
    }
    addUsage(usage, request)

    return { startedAt, endedAt: result.ts, ...usage, toolCalls: tools.size, compactions: compactions.size }
}

function isDedicatedTool(row: UiMessage): boolean {
    return row.type === "ask"
        ? row.ask === "qna_respond" || row.ask === "report_bug" || row.ask === "act_mode_respond"
        : row.say === "qna_respond" || row.say === "browser_action"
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
    if (isTokenCount(usage?.tokensOut)) totals.outputTokens = (totals.outputTokens ?? 0) + usage.tokensOut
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
