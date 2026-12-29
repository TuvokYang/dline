import type { TaskViewState, UiMessage } from "@shared/ExtensionMessage"
import { convertClineMessageToProto, convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import { fireEvent, render, screen } from "@testing-library/react"
import { useState } from "react"
import { describe, expect, it, vi } from "vitest"
import ChatRow from "../ChatRow"
import {
    completion,
    finishedRequest,
    readFile,
    subagentBatch,
    userFeedback,
} from "../chat-view/components/messages/activityFoldStoryFixtures"
import { PendingApprovalCard } from "../chat-view/components/messages/PendingApprovalCard"
import { isActivityFold } from "../chat-view/utils/chatRowKinds"
import { withoutFooterOwnedApproval } from "../chat-view/utils/footerOwnedApproval"
import {
    filterVisibleMessages,
    groupChatRows,
    resolveMessageRowExpanded,
    toggleMessageRowExpansion,
} from "../chat-view/utils/messageUtils"

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({ clineMessages: [], onRelinquishControl: () => () => {}, mode: "act" }),
}))
vi.mock("@/hooks/useWorkspaceDisplayPath", () => ({ useWorkspaceDisplayPath: () => (path: string) => path }))

const task = "Check the invoice totals"
const context = "Use offline fixtures"
const peer: UiMessage = {
    type: "ask",
    ask: "spawn_task",
    ts: 4,
    interactionId: "approval:peer",
    text: JSON.stringify({ task, mode: "plan", context }),
    partial: false,
}
const view: TaskViewState = {
    taskId: "parent",
    phase: "awaiting_approval",
    stateRevision: 2,
    input: { enabled: true, acceptsText: true, acceptsFiles: false, acceptsImages: false },
    footer: { actions: [] },
    activeInteraction: {
        taskId: "parent",
        turnId: "first",
        interactionId: "approval:peer",
        taskAsk: "spawn_task",
        askMessageTs: 4,
        kind: "tool_approval",
        presentationKind: "tool_approval",
        stateRevision: 2,
        status: "awaiting",
    },
}

function Transcript({ row, pending = false }: { row: UiMessage; pending?: boolean }) {
    const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({})
    const messages = [row]
    const visible = withoutFooterOwnedApproval(filterVisibleMessages(messages), messages, pending ? view : undefined)
    return (
        <>
            {pending && (
                <PendingApprovalCard
                    chatState={{ expandedRows, setExpandedRows, setActiveQuote: vi.fn() }}
                    lastModifiedMessage={row}
                    message={row}
                />
            )}
            {visible.map((message) => (
                <ChatRow
                    isExpanded={resolveMessageRowExpanded(message, expandedRows, messages)}
                    isLast={false}
                    key={message.ts}
                    message={message}
                    onSetQuote={vi.fn()}
                    onToggleExpand={() => setExpandedRows((rows) => toggleMessageRowExpansion(message, rows, messages))}
                />
            ))}
        </>
    )
}

describe("independent tasks in the parent transcript", () => {
    it.each(["none", "round", "message_segment", "user_turn"] as const)("keeps peers separate at %s level", (level) => {
        const before = [userFeedback(1, "Review"), finishedRequest(2), readFile(3, "input.ts"), peer]
        const after = [...before, finishedRequest(5), readFile(6, "output.ts"), completion(7, "Done")]
        const rows = groupChatRows(after, undefined, { level })
        expect(rows).toContain(peer)
        expect(rows.some(isActivityFold)).toBe(level !== "none")
        const subagents: UiMessage = { ts: 8, type: "ask", ask: "use_subagents", text: "{}" }
        const batch = subagentBatch(9, "completed")
        const later = groupChatRows([...after, subagents, batch], undefined, { level })
        expect(later).toContain(peer)
        expect(later.flat()).not.toContain(subagents)
        expect(later.flat()).toContain(batch)
    })

    it("moves a pending approval to compact history and restores its task, mode and context on expansion", () => {
        const { rerender, unmount } = render(<Transcript pending row={peer} />)
        expect(screen.getByTestId("pending-approval-card")).toHaveTextContent(task)
        expect(screen.getAllByTestId("new-task-mode")).toHaveLength(1)
        expect(screen.getByTestId("new-task-mode")).toBeVisible()
        rerender(<Transcript row={peer} />)
        const header = screen.getByRole("button", { name: /Check the invoice totals/ })
        expect(header).toHaveAttribute("aria-expanded", "false")
        expect(header).not.toHaveTextContent(/wants to|\{|offline fixtures/)
        expect(screen.getByTestId("new-task-mode")).not.toBeVisible()
        fireEvent.click(header)
        rerender(<Transcript row={{ ...peer }} />)
        expect(screen.getByTestId("new-task-mode")).toBeVisible()
        expect(screen.getByTestId("new-task-mode")).toHaveTextContent("PLAN")
        expect(screen.getByText(task)).toBeVisible()
        expect(screen.getByRole("button", { name: context })).toBeVisible()
        fireEvent.click(header)
        expect(header).toHaveAttribute("aria-expanded", "false")
        unmount()
        const restored = convertProtoToClineMessage(convertClineMessageToProto(peer))
        render(<Transcript row={restored} />)
        const reopened = screen.getByRole("button", { name: /Check the invoice totals/ })
        expect(reopened).toHaveAttribute("aria-expanded", "false")
        fireEvent.click(reopened)
        expect(screen.getByRole("button", { name: context })).toBeVisible()
        expect(screen.queryByTestId("pending-approval-card")).toBeNull()
    })
})
