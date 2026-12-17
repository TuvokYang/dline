import type { UiMessage } from "@shared/ExtensionMessage"
import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import { describe, expect, it } from "vitest"
import { completion, finishedRequest, userFeedback } from "./components/messages/activityFoldStoryFixtures"
import { describeActivityFoldParts, summarizeActivityFold } from "./utils/activityFoldSummary"
import { isActivityFold } from "./utils/chatRowKinds"
import { groupChatRows, resolveMessageRowExpanded, toggleMessageRowExpansion } from "./utils/messageUtils"

function operation(
    ts: number,
    action: FilesystemOperationPresentation["operation"],
    status: FilesystemOperationPresentation["status"],
): UiMessage {
    const filesystemOperation: FilesystemOperationPresentation = {
        operation: action,
        source: `tmp/${ts}`,
        scope: "workspace",
        destructive: true,
        recursive: true,
        overwrite: false,
        status,
        counts: status === "partial" ? { removed: 17, created: 0, modified: 0, failed: 2, pending: 1 } : undefined,
    }
    const text = JSON.stringify({ tool: "filesystemOperation", filesystemOperation })
    return status === "pending" ? { ts, type: "ask", ask: "tool", text } : { ts, type: "say", say: "tool", text }
}

describe("filesystem activity in the chat timeline", () => {
    it.each(["round", "message_segment", "user_turn"] as const)("accounts for each call once at %s level", (level) => {
        const messages = [
            userFeedback(1, "Clean up"),
            finishedRequest(2),
            operation(3, "delete", "partial"),
            operation(4, "delete", "completed"),
            operation(5, "rename", "failed"),
            operation(6, "move", "cancelled"),
            operation(7, "copy", "completed"),
            operation(8, "create", "completed"),
            completion(9, "Done"),
        ]
        const folds = groupChatRows(messages, undefined, { level }).filter(isActivityFold)
        expect(folds).toHaveLength(1)
        expect(folds[0]._failedMemberTs).toEqual(new Set([3, 5]))
        const summary = summarizeActivityFold(folds[0], new Map())
        expect(summary.work.has("other")).toBe(false)
        expect(summary.filesystem).toEqual({
            operations: new Map([
                ["delete", 2],
                ["rename", 1],
                ["move", 1],
                ["copy", 1],
                ["create", 1],
            ]),
            failed: 2,
            cancelled: 1,
        })
        expect(
            describeActivityFoldParts(summary)
                .filter((part) => part.isFailure)
                .map((part) => part.kind),
        ).toEqual(["filesystem"])
    })

    it("keeps pending approval visible and collapses the result at the same timestamp", () => {
        const pending = operation(3, "delete", "pending")
        const running = operation(3, "delete", "running")
        const result = operation(3, "delete", "completed")
        const rows = (call: UiMessage) =>
            groupChatRows([finishedRequest(2), call, completion(4, "Done")], undefined, { level: "message_segment" })
        expect(rows(pending)).toContain(pending)
        expect(resolveMessageRowExpanded(pending, {})).toBe(true)
        expect(resolveMessageRowExpanded(pending, toggleMessageRowExpansion(pending, {}))).toBe(false)
        expect(rows(running)).toContain(running)
        expect(resolveMessageRowExpanded(running, {})).toBe(true)
        expect(resolveMessageRowExpanded(running, toggleMessageRowExpansion(running, {}))).toBe(false)
        expect(resolveMessageRowExpanded(result, {})).toBe(false)
        expect(resolveMessageRowExpanded(result, toggleMessageRowExpansion(result, {}))).toBe(true)
        for (const status of ["cancelled", "failed", "partial", "skipped", "interrupted"] as const) {
            expect(resolveMessageRowExpanded(operation(3, "delete", status), {})).toBe(false)
        }
        const [fold] = rows(result).filter(isActivityFold)
        expect(fold._children).toEqual([result])
        const summary = summarizeActivityFold(fold, new Map())
        expect(summary.filesystem?.failed).toBe(0)
        expect(describeActivityFoldParts(summary).some((part) => part.isFailure)).toBe(false)
    })
})
