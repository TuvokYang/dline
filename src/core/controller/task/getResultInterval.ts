import { isResultCard, resultInterval, resultStartIndex, summarizeResult } from "@shared/chat/resultInterval"
import type { UiMessage } from "@shared/ExtensionMessage"
import type { GetResultIntervalRequest, GetResultIntervalResponse } from "@shared/proto/dline/task"
import { convertClineMessageToProto, toResultSummary } from "@shared/proto-conversions/cline-message"
import type { Controller } from ".."
import { currentOpening, type TaskOpening } from "./opened-task"

const PAGE_SIZE = 200

/** Attach the settled totals only to the outgoing row, never to storage or a streaming preview. */
export function liveMessage(controller: Controller, opening: TaskOpening, row: UiMessage) {
    if (isResultCard(row) && controller.task && currentOpening(controller, opening) === controller.task) {
        const interval = resultInterval(controller.task.owners.messages.clineMessages, row.ts)
        if (interval) return convertClineMessageToProto({ ...row, resultInterval: interval })
    }
    return convertClineMessageToProto(row)
}

/** A history display has no full in-memory transcript. Walk its local pages, not the remote UI bridge. */
async function historyInterval(controller: Controller, opening: TaskOpening, ts: number) {
    const anchor = await controller.fetchCurrentTaskMessages(0, 1, ts)
    const result = anchor.messages[0]
    if (!anchor.anchorFound || result?.ts !== ts || !isResultCard(result)) return undefined
    const pages: UiMessage[][] = []
    let before = anchor.startIndex
    while (before > 0 && controller.currentOpening() === opening) {
        const start = Math.max(0, before - PAGE_SIZE)
        const count = before - start
        const page = await controller.fetchCurrentTaskMessages(start, count)
        if (page.startIndex !== start || page.messages.length !== count || page.totalCount !== anchor.totalCount) return undefined
        const boundary = resultStartIndex(page.messages, count, ts)
        pages.push(page.messages.slice(boundary + 1))
        if (boundary >= 0) return summarizeResult(page.messages[boundary].ts, result, pages.reverse().flat())
        before = start
    }
    return undefined
}

/** Read one result in the current opening. A reopened task must never inherit a pending answer. */
export async function getResultInterval(
    controller: Controller,
    request: GetResultIntervalRequest,
): Promise<GetResultIntervalResponse> {
    const opening = currentOpening(controller, request)
    if (!opening) throw new Error("Result query requires the matching opened Task instance")
    const interval =
        controller.task === opening
            ? resultInterval(controller.task.owners.messages.clineMessages, request.resultTs)
            : await historyInterval(controller, opening, request.resultTs)
    if (controller.currentOpening() !== opening) throw new Error("Result query Task instance was closed")
    return {
        taskId: opening.taskId,
        taskInstanceId: opening.taskInstanceId,
        interval: interval && toResultSummary(interval),
    }
}
