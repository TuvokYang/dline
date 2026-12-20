import { messageToolKey } from "@shared/chat/messageTool"
import type { UiMessage } from "@shared/ExtensionMessage"
import { TrajectoryState, TrajectoryTurnSummary, TrajectoryUpdate } from "@shared/proto/dline/task"
import { convertClineMessageToProto } from "@shared/proto-conversions/cline-message"
import { useLayoutEffect, useMemo } from "react"
import { spyOn } from "storybook/test"
import { TaskServiceClient } from "@/services/grpc-client"

/** The layout fixture marks new instructions explicitly; unmarked feedback answers an ask. */
function layoutTurns(messages: UiMessage[]) {
    const turns: TrajectoryTurnSummary[] = []
    let attemptSeq = 0
    for (const message of messages) {
        const current = turns.at(-1)
        if (message.say === "task" || (message.say === "user_feedback" && message.userInputKind)) {
            if (current?.endsAttempt) attemptSeq++
            turns.push(
                TrajectoryTurnSummary.create({
                    seq: turns.length,
                    attemptSeq,
                    anchorIndex: message.messageIndex,
                    anchorTs: message.ts,
                    prompt: message.text,
                }),
            )
            continue
        }
        if (!current || message.partial) continue
        if (message.say === "api_req_started") current.rounds++
        if (message.say === "completion_result" && message.text) current.endsAttempt = true
        const tool = messageToolKey(message)
        if (!tool) continue
        const usage = current.toolUsage.find((entry) => entry.tool === tool)
        if (usage) usage.count++
        else current.toolUsage.push({ tool, count: 1 })
    }
    return turns
}

/** The header has source index zero but is not a row of the resident body window. */
export function useLayoutTrajectory(title: UiMessage | undefined, body: UiMessage[]) {
    const messages = useMemo(() => body.map((row, index) => ({ ...row, messageIndex: index + 1 })), [body])
    // Install before descendant passive effects subscribe, including Strict Mode remounts.
    useLayoutEffect(() => {
        const source: UiMessage[] = title ? [{ ...title, messageIndex: 0 }, ...messages] : messages
        const turns = layoutTurns(source)
        const original = TaskServiceClient.subscribeToTrajectory
        const subscribe: typeof original = (request, callbacks) => {
            const update = TrajectoryUpdate.create({
                taskId: request.taskId,
                taskInstanceId: request.taskInstanceId,
                state: TrajectoryState.TRAJECTORY_STATE_READY,
                reset: true,
                revision: 1,
                turnCount: turns.length,
                turns,
            })
            const timer = window.setTimeout(() => callbacks.onResponse(update), 0)
            return () => window.clearTimeout(timer)
        }
        TaskServiceClient.subscribeToTrajectory = subscribe
        const fetch = spyOn(TaskServiceClient, "fetchMessage").mockImplementation(async (request) => {
            const anchored = request.anchorIndex !== undefined || request.anchorTs !== undefined
            const anchor = source.find(
                (row) =>
                    (request.anchorIndex === undefined || request.anchorIndex === row.messageIndex) &&
                    (request.anchorTs === undefined || request.anchorTs === row.ts),
            )
            const page = anchored ? (anchor ? [anchor] : []) : messages
            return {
                taskId: request.taskId,
                taskInstanceId: request.taskInstanceId,
                messages: page.map(convertClineMessageToProto),
                startIndex: 0,
                totalCount: messages.length,
                anchorFound: anchored && !!anchor,
            }
        })
        return () => {
            fetch.mockRestore()
            if (TaskServiceClient.subscribeToTrajectory === subscribe) TaskServiceClient.subscribeToTrajectory = original
        }
    }, [title, messages])
    return messages
}
