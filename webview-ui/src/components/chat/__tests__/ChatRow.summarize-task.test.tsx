import { act, fireEvent, render, screen } from "@testing-library/react"
import { describe, expect, it, vi } from "vitest"
import { CheckpointsServiceClient } from "../../../services/grpc-client"
import { ChatRowContent } from "../ChatRow"

vi.mock("../../../context/ExtensionStateContext", () => ({
    useExtensionState: () => ({
        backgroundEditEnabled: true,
        mcpServers: [],
        mcpMarketplaceCatalog: [],
        onRelinquishControl: () => () => undefined,
        vscodeTerminalExecutionMode: "backgroundExec",
        clineMessages: [],
        showFeatureTips: false,
        taskViewState: undefined,
        currentTaskItem: { id: "task-1" },
    }),
}))

vi.mock("../../../services/grpc-client", () => ({
    CheckpointsServiceClient: {
        checkpointDiff: vi.fn(async () => ({})),
        checkpointRestore: vi.fn(async () => ({})),
    },
}))

const baseProps = {
    isLast: true,
    onSetQuote: vi.fn(),
    onToggleExpand: vi.fn(),
}

describe("ChatRow summarizeTask rendering", () => {
    it("renders the streamed summary content while expanded", () => {
        const content = "The user asked to fix the web tools auth issue and the work is in progress."
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 1,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content }),
                }}
            />,
        )

        expect(screen.getByText("Summary:")).toBeInTheDocument()
        expect(screen.getByText(content)).toBeInTheDocument()
    })

    it("bounds the complete expanded compaction card to sixty percent of the viewport", () => {
        const content = Array.from({ length: 100 }, (_, index) => `Long summary line ${index + 1}`).join("\n")
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 2,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content, compactionStatus: "completed" }),
                }}
            />,
        )

        const surface = screen.getByTestId("compaction-card-surface")
        expect(surface.style.maxHeight).toBe("60vh")
        const scroller = screen.getByTestId("summary-scroll-container")
        expect(scroller.style.maxHeight).toBe("60vh")
        expect(scroller.style.overflowY).toBe("auto")
    })

    it("renders a retrying compaction without presenting the partial text as a completed summary", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 10,
                    type: "say",
                    say: "tool",
                    partial: true,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "partial summary that must not be applied",
                        compactionStatus: "retrying",
                        retryAttempt: 2,
                        maxRetryAttempts: 3,
                        compactionOperationId: "operation-1",
                        compactionPassIndex: 4,
                        compactionAttemptIndex: 2,
                        compactionAttemptId: "attempt-2",
                    }),
                }}
            />,
        )

        expect(screen.getByText(/Compaction was interrupted.*retrying/i)).toBeInTheDocument()
        expect(screen.getByText(/attempt 2 of 3/i)).toBeInTheDocument()
        expect(screen.getByText("Partial summary (not applied):")).toBeInTheDocument()
        expect(screen.queryByText("Summary:")).not.toBeInTheDocument()
        expect(screen.getByTestId("compaction-pass")).toHaveAttribute("data-compaction-operation-id", "operation-1")
        expect(screen.getByTestId("compaction-pass")).toHaveAttribute("data-compaction-pass-index", "4")
        expect(screen.getByTestId("compaction-pass")).toHaveAttribute("data-compaction-attempt-index", "2")
        expect(screen.getByTestId("compaction-pass")).toHaveAttribute("data-compaction-attempt-id", "attempt-2")
    })

    it.each([
        ["preparing", "Preparing a context-safe summary:"],
        ["waiting", "Waiting for the model to begin compaction:"],
        ["receiving", "Dline is condensing the conversation:"],
        ["completed", "Dline condensed the conversation:"],
    ] as const)("renders an explicit %s lifecycle card before summary content", (compactionStatus, expectedTitle) => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 11,
                    type: "say",
                    say: "tool",
                    partial: true,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "",
                        compactionStatus,
                        compactionOperationId: "operation-lifecycle",
                        compactionUnitKind: "pass",
                        compactionUnitIndex: 2,
                        compactionDurable: false,
                    }),
                }}
            />,
        )

        const card = screen.getByTestId("compaction-pass")
        expect(card).toHaveAttribute("data-compaction-status", compactionStatus)
        expect(card).toHaveAttribute("data-compaction-unit-kind", "pass")
        expect(card).toHaveAttribute("data-compaction-unit-index", "2")
        expect(card).toHaveAttribute("data-compaction-durable", "false")
        expect(screen.queryByText("Live")).not.toBeInTheDocument()
        expect(screen.getByText(expectedTitle)).toBeInTheDocument()
    })

    it("renders summary refit as an independent execution-unit card", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 12,
                    type: "say",
                    say: "tool",
                    partial: true,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "strictly smaller cumulative summary",
                        compactionStatus: "receiving",
                        compactionOperationId: "operation-refit",
                        compactionUnitKind: "summary_refit",
                        compactionUnitIndex: 0,
                    }),
                }}
            />,
        )

        const card = screen.getByTestId("compaction-pass")
        expect(card).toHaveAttribute("data-compaction-unit-kind", "summary_refit")
        expect(card).toHaveAttribute("data-compaction-unit-index", "0")
        expect(screen.getByText("Dline is refitting the cumulative summary:")).toBeInTheDocument()
        expect(screen.getByText("strictly smaller cumulative summary")).toBeInTheDocument()
    })

    it("renders explicit durable state and a single visual card surface", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 15,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "durably committed summary",
                        compactionStatus: "completed",
                        compactionOperationId: "operation-durable",
                        compactionUnitKind: "pass",
                        compactionUnitIndex: 1,
                        compactionDurable: true,
                    }),
                }}
            />,
        )

        const card = screen.getByTestId("compaction-pass")
        expect(card).toHaveAttribute("data-compaction-durable", "true")
        // The card root carries identity only; exactly one nested element draws the surface,
        // which keeps the checkpoint control outside the clipping box.
        const surfaces = card.querySelectorAll(".bg-code.border.border-editor-group-border")
        expect(surfaces).toHaveLength(1)
        // Durability is diagnostic metadata only; it must not reach the card header.
        expect(screen.queryByTestId("compaction-durability")).not.toBeInTheDocument()
        expect(screen.queryByText("Durable")).not.toBeInTheDocument()
        const summaryContent = screen.getByTestId("compaction-summary-content")
    })

    it("does not render a historical empty running compaction payload", () => {
        const { container } = render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 12,
                    type: "say",
                    say: "tool",
                    partial: true,
                    text: JSON.stringify({ tool: "summarizeTask", content: "", compactionStatus: "running" }),
                }}
            />,
        )

        expect(container).toBeEmptyDOMElement()
        expect(screen.queryByText(/Preparing a context-safe summary/i)).not.toBeInTheDocument()
    })

    it("keeps a legacy compaction summary visible without rendering its deprecated Restore control", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 13,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "legacy summary remains readable",
                        compactionStatus: "completed",
                        compactionOperationId: "legacy-operation",
                        compactionPrePassCheckpointId: "sha256:pre-pass",
                        compactionExpectedHeadCheckpointId: "sha256:post-pass",
                        compactionExpectedChainRevision: 2,
                    }),
                }}
            />,
        )

        expect(screen.getByText("legacy summary remains readable")).toBeInTheDocument()
        expect(screen.queryByText("Restore")).not.toBeInTheDocument()
        expect(screen.queryByText("Compaction checkpoint")).not.toBeInTheDocument()
    })

    it("uses ordinary chat-only Restore for a new completed compaction card", async () => {
        vi.mocked(CheckpointsServiceClient.checkpointRestore).mockClear()
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 14,
                    type: "say",
                    say: "tool",
                    partial: false,
                    conversationHistoryIndex: 3,
                    compactionConversationRange: {
                        logicalTurnRange: [0, 1],
                        apiConversationRange: [0, 3],
                        preCompactionApiEndIndex: 3,
                    },
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "new durable summary",
                        compactionStatus: "completed",
                    }),
                }}
            />,
        )

        expect(screen.queryByRole("button", { name: "Compare", exact: true, hidden: true })).not.toBeInTheDocument()
        fireEvent.click(screen.getByRole("button", { name: "Restore", exact: true, hidden: true }))
        expect(screen.getByRole("button", { name: "Restore Task Only", exact: true })).toBeVisible()
        expect(screen.queryByRole("button", { name: "Restore Files & Task", exact: true })).not.toBeInTheDocument()
        expect(screen.queryByRole("button", { name: "Restore Files Only", exact: true })).not.toBeInTheDocument()

        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: "Restore Task Only", exact: true }))
        })
        const request = vi.mocked(CheckpointsServiceClient.checkpointRestore).mock.calls[0]?.[0]
        expect(request).toMatchObject({ number: 14, restoreType: "task" })
        expect(request?.compactionOperationId).toBeUndefined()
        expect(request?.compactionCheckpointId).toBeUndefined()
        expect(request?.compactionExpectedHeadCheckpointId).toBeUndefined()
        expect(request?.compactionExpectedChainRevision).toBeUndefined()
    })

    it("keeps the checkpoint control outside the compaction card clipping box", () => {
        render(
            <ChatRowContent
                {...baseProps}
                message={{
                    ts: 14,
                    type: "say",
                    say: "tool",
                    partial: false,
                    compactionConversationRange: {
                        logicalTurnRange: [0, 1],
                        apiConversationRange: [0, 3],
                        preCompactionApiEndIndex: 3,
                    },
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "durable summary",
                        compactionStatus: "completed",
                    }),
                }}
            />,
        )

        const card = screen.getByTestId("compaction-pass")
        const restore = screen.getByRole("button", { name: "Restore", exact: true, hidden: true })
        // The control must stay in the card, but never inside the overflow-hidden surface
        // that clips the summary, otherwise its menu and hover target are occluded.
        expect(card).toContainElement(restore)
        const clippingBox = card.querySelector(".overflow-hidden")
        expect(clippingBox).not.toBeNull()
        expect(clippingBox?.contains(restore)).toBe(false)
    })

    it("renders a terminal failure as a standalone error card without compaction card chrome", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 11,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "E2E_MANUAL_INCOMPLETE_PARTIAL_MUST_NOT_RENDER",
                        compactionStatus: "failed",
                        error: "The summary exceeded the request output limit.",
                    }),
                }}
            />,
        )

        // A failure carries no summary, so it must not borrow the summary card surface.
        expect(screen.queryByTestId("compaction-pass")).not.toBeInTheDocument()
        expect(screen.getByTestId("compaction-failure")).toBeInTheDocument()
        expect(screen.getByTestId("compaction-error-box")).toBeInTheDocument()
        expect(screen.queryByText("Conversation compaction failed:")).not.toBeInTheDocument()
        expect(screen.queryByText("E2E_MANUAL_INCOMPLETE_PARTIAL_MUST_NOT_RENDER")).not.toBeInTheDocument()
        expect(screen.getByText("The summary exceeded the request output limit.")).toBeInTheDocument()
        expect(screen.queryByText("Dline is condensing the conversation:")).not.toBeInTheDocument()
    })

    it("names the rejected reply shape while a compaction retries", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 12,
                    type: "say",
                    say: "tool",
                    partial: true,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "",
                        compactionStatus: "retrying",
                        retryAttempt: 1,
                        maxRetryAttempts: 3,
                        compactionFailureKind: "unclosed_block",
                    }),
                }}
            />,
        )

        expect(screen.getByTestId("compaction-pass")).toHaveAttribute("data-compaction-failure-kind", "unclosed_block")
    })

    it("prefixes a terminal failure with its classified reason", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 13,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "",
                        compactionStatus: "failed",
                        compactionFailureKind: "output_limit",
                        error: "Retry budget exhausted after 3 attempts.",
                    }),
                }}
            />,
        )

        expect(screen.getByTestId("compaction-failure")).toHaveAttribute("data-compaction-failure-kind", "output_limit")
        const errorBox = screen.getByTestId("compaction-error-box")
    })

    it("caps the expanded automatic summary at 60% of the viewport with internal scrolling", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 1,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content: "long summary content" }),
                }}
            />,
        )

        const scrollContainer = screen.getByTestId("summary-scroll-container")
        expect(scrollContainer.style.maxHeight).toBe("60vh")
        expect(scrollContainer.style.overflowY).toBe("auto")
    })

    it("caps the manual condense summary at 60% of the viewport with internal scrolling", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 5,
                    type: "ask",
                    ask: "condense",
                    partial: false,
                    text: "manual long summary content",
                }}
            />,
        )

        const scrollContainer = screen.getByTestId("summary-scroll-container")
        expect(scrollContainer.style.maxHeight).toBe("60vh")
        expect(scrollContainer.style.overflowY).toBe("auto")
    })

    it("requests one collapse when an expanded summary stops being the latest message", () => {
        const onToggleExpand = vi.fn()
        const message = {
            ts: 2,
            type: "say" as const,
            say: "tool" as const,
            partial: false,
            text: JSON.stringify({ tool: "summarizeTask", content: "summary" }),
        }
        const rendered = render(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={true} message={message} onToggleExpand={onToggleExpand} />,
        )

        rendered.rerender(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={false} message={message} onToggleExpand={onToggleExpand} />,
        )

        expect(onToggleExpand).toHaveBeenCalledOnce()
    })

    it("does not auto-collapse a summary again after the user manually reopens it", () => {
        const onToggleExpand = vi.fn()
        const message = {
            ts: 3,
            type: "say" as const,
            say: "tool" as const,
            partial: false,
            text: JSON.stringify({ tool: "summarizeTask", content: "summary" }),
        }
        const rendered = render(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={true} message={message} onToggleExpand={onToggleExpand} />,
        )

        rendered.rerender(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={false} message={message} onToggleExpand={onToggleExpand} />,
        )
        expect(onToggleExpand).toHaveBeenCalledOnce()

        rendered.rerender(
            <ChatRowContent {...baseProps} isExpanded={false} isLast={false} message={message} onToggleExpand={onToggleExpand} />,
        )
        fireEvent.click(screen.getByLabelText("Expand summary"))
        expect(onToggleExpand).toHaveBeenCalledTimes(2)

        rendered.rerender(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={true} message={message} onToggleExpand={onToggleExpand} />,
        )
        rendered.rerender(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={false} message={message} onToggleExpand={onToggleExpand} />,
        )

        expect(onToggleExpand).toHaveBeenCalledTimes(2)
    })

    it("requests one collapse when an expanded focus change stops being the latest message", () => {
        const onToggleExpand = vi.fn()
        const message = {
            ts: 4,
            type: "ask" as const,
            ask: "change_todo_list" as const,
            text: JSON.stringify({ plan: "- [ ] Keep the API boundary", reason: "Changed focus" }),
        }
        const rendered = render(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={true} message={message} onToggleExpand={onToggleExpand} />,
        )

        rendered.rerender(
            <ChatRowContent {...baseProps} isExpanded={true} isLast={false} message={message} onToggleExpand={onToggleExpand} />,
        )

        expect(onToggleExpand).toHaveBeenCalledOnce()
    })

    it("keeps the collapsed summary as a scrollable Markdown window instead of a single ellipsized line", () => {
        const content = [
            "Summary **header**",
            "",
            ...Array.from({ length: 20 }, (_, index) => `- Collapsed line ${index + 1}`),
            "",
            "<task_progress>",
            "- Verify scroll window",
            "</task_progress>",
        ].join("\n")
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={false}
                message={{
                    ts: 20,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content }),
                }}
            />,
        )

        const window = screen.getByTestId("compaction-summary-collapsed-window")
        // The window must cap its height and scroll, not truncate to one line.
        expect(window).toHaveClass("max-h-[150px]")
        expect(window).toHaveClass("overflow-y-auto")
        // The scrollbar stays hidden, exactly like the reasoning viewport.
        expect(window).toHaveClass("[scrollbar-width:none]")
        expect(window).toHaveClass("[-ms-overflow-style:none]")
        expect(window).toHaveClass("[&::-webkit-scrollbar]:hidden")
        expect(window).not.toHaveClass("whitespace-nowrap")
        expect(window).not.toHaveClass("text-ellipsis")
        // Reasoning typography: the window carries the reasoning viewport classes and renders
        // Markdown through ThinkingContent (with line-clamp-none so paragraphs are never clipped).
        expect(window).toHaveClass("text-description")
        const markdown = window.querySelector(".text-sm")
        expect(markdown).toHaveClass("[&_p]:line-clamp-none")
        expect(markdown?.querySelector("strong")?.textContent).toBe("header")
        expect(window.querySelectorAll("li")).toHaveLength(20)
        expect(screen.getByTestId("compaction-task-progress")).toHaveTextContent("- Verify scroll window")
        // The window is its own focusable region with a summary-specific label and must not sit
        // inside the disclosure button: a scroll container nested in a button cannot take wheel input.
        expect(window).toHaveAttribute("role", "region")
        expect(window).toHaveAttribute("aria-label", "Summary content")
        expect(window).toHaveAttribute("tabindex", "0")
        const toggle = screen.getByLabelText("Expand summary")
        expect(toggle).not.toContainElement(window)
        // The disclosure affordance stays reachable next to the window.
        fireEvent.click(toggle)
        expect(baseProps.onToggleExpand).toHaveBeenCalled()
        expect(window.textContent).toContain("Collapsed line 20")
    })

    it("follows the tail while streaming, starts completed collapsed summaries at the top, and blends edge masks into the card surface", () => {
        let height = 600
        const viewportHeight = 150
        const positions = new WeakMap<Element, number>()
        const scrollHeightSpy = vi.spyOn(Element.prototype, "scrollHeight", "get").mockImplementation(() => height)
        const clientHeightSpy = vi.spyOn(Element.prototype, "clientHeight", "get").mockImplementation(() => viewportHeight)
        const scrollTopGetSpy = vi.spyOn(Element.prototype, "scrollTop", "get").mockImplementation(function (this: Element) {
            return positions.get(this) ?? 0
        })
        const scrollTopSetSpy = vi.spyOn(Element.prototype, "scrollTop", "set").mockImplementation(function (
            this: Element,
            value: number,
        ) {
            positions.set(this, Math.max(0, Math.min(value, height - viewportHeight)))
        })
        try {
            const streaming = render(
                <ChatRowContent
                    {...baseProps}
                    isExpanded={false}
                    message={{
                        ts: 201,
                        type: "say",
                        say: "tool",
                        partial: true,
                        text: JSON.stringify({
                            tool: "summarizeTask",
                            compactionStatus: "receiving",
                            content: "**Streaming** line 1",
                        }),
                    }}
                />,
            )
            const streamingWindow = screen.getByTestId("compaction-summary-collapsed-window")
            expect(streamingWindow.scrollTop).toBe(450)
            // Top fade mask must match the bg-code card surface rather than bg-background.
            const topMask = streamingWindow.parentElement?.querySelector(".bg-gradient-to-b")
            expect(topMask).toHaveClass("from-code")
            expect(topMask).not.toHaveClass("from-background")

            height = 900
            streaming.rerender(
                <ChatRowContent
                    {...baseProps}
                    isExpanded={false}
                    message={{
                        ts: 201,
                        type: "say",
                        say: "tool",
                        partial: true,
                        text: JSON.stringify({
                            tool: "summarizeTask",
                            compactionStatus: "receiving",
                            content: "**Streaming** line 1\n\nline 2",
                        }),
                    }}
                />,
            )
            expect(streamingWindow.scrollTop).toBe(750)
            streaming.unmount()

            height = 600
            const completed = render(
                <ChatRowContent
                    {...baseProps}
                    isExpanded={false}
                    message={{
                        ts: 202,
                        type: "say",
                        say: "tool",
                        partial: false,
                        text: JSON.stringify({
                            tool: "summarizeTask",
                            compactionStatus: "completed",
                            content: "**Completed** historical summary",
                        }),
                    }}
                />,
            )
            const completedWindow = screen.getByTestId("compaction-summary-collapsed-window")
            expect(completedWindow.scrollTop).toBe(0)
            const bottomMask = completedWindow.parentElement?.querySelector(".bg-gradient-to-t")
            expect(bottomMask).toHaveClass("from-code")
            expect(bottomMask).not.toHaveClass("from-background")

            completedWindow.scrollTop = 120
            fireEvent.scroll(completedWindow)
            completed.rerender(
                <ChatRowContent
                    {...baseProps}
                    isExpanded={false}
                    message={{
                        ts: 202,
                        type: "say",
                        say: "tool",
                        partial: false,
                        text: JSON.stringify({
                            tool: "summarizeTask",
                            compactionStatus: "completed",
                            content: "**Completed** historical summary updated",
                        }),
                    }}
                />,
            )
            expect(completedWindow.scrollTop).toBe(120)
        } finally {
            scrollHeightSpy.mockRestore()
            clientHeightSpy.mockRestore()
            scrollTopGetSpy.mockRestore()
            scrollTopSetSpy.mockRestore()
        }
    })

    it("keeps a complete flex-col shrinking chain around the expanded scroll container", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 203,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content: "Expanded summary content" }),
                }}
            />,
        )

        const contentContainer = screen.getByTestId("compaction-summary-content")
        expect(contentContainer).toHaveClass("flex", "flex-col", "min-h-0", "flex-1", "overflow-hidden")
        const innerColumn = contentContainer.firstElementChild
        expect(innerColumn).toHaveClass("flex", "flex-col", "min-h-0", "flex-1")
    })

    it("renders the expanded summary as Markdown", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 21,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content: "Compaction finished with **bold emphasis**." }),
                }}
            />,
        )

        const scroller = screen.getByTestId("summary-scroll-container")
        const strong = scroller.querySelector("strong")
        expect(strong).not.toBeNull()
        expect(strong?.textContent).toBe("bold emphasis")
        // Markdown replaced the raw pre-wrapped text, so the source markers are gone.
        expect(scroller.textContent).not.toContain("**")
        expect(scroller.querySelector(".whitespace-pre-wrap")).toBeNull()
    })

    it("renders a trailing task_progress block as its own element after the Markdown body", () => {
        const content = [
            "The pass committed **cleanly**.",
            "",
            "<task_progress>",
            "- Keep the API boundary",
            "</task_progress>",
        ].join("\n")
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 22,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({ tool: "summarizeTask", content }),
                }}
            />,
        )

        const progress = screen.getByTestId("compaction-task-progress")
        expect(progress).toHaveTextContent("<task_progress>")
        expect(progress).toHaveTextContent("- Keep the API boundary")

        // The block is a sibling after the Markdown body, not text inside it.
        const markdownBody = progress.previousElementSibling
        expect(markdownBody).not.toBeNull()
        expect(markdownBody?.querySelector("strong")?.textContent).toBe("cleanly")
        expect(markdownBody?.textContent).not.toContain("Keep the API boundary")
        expect(markdownBody?.textContent).not.toContain("<task_progress>")
    })

    it("renders no progress element when the summary carries no trailing task_progress block", () => {
        render(
            <ChatRowContent
                {...baseProps}
                isExpanded={true}
                message={{
                    ts: 23,
                    type: "say",
                    say: "tool",
                    partial: false,
                    text: JSON.stringify({
                        tool: "summarizeTask",
                        content: "A summary that mentions <task_progress> inline only.",
                    }),
                }}
            />,
        )

        expect(screen.queryByTestId("compaction-task-progress")).not.toBeInTheDocument()
        expect(screen.getByTestId("summary-scroll-container")).toBeInTheDocument()
    })
})
