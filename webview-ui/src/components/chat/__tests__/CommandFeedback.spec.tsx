import type { UiMessage } from "@shared/ExtensionMessage"
import { TaskActivity } from "@shared/proto/dline/task"
import type { UiLanguage } from "@shared/UiLanguage"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { useState } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { TaskActivityPanel } from "../activity/TaskActivityPanel"
import { CommandOutputRow } from "../CommandOutputRow"
import { buildFoldContext, rowState } from "../chat-view/utils/foldContext"

const bridge = vi.hoisted(() => ({
    showTerminal: vi.fn(),
    setMode: vi.fn(),
    cancel: vi.fn(),
    retry: vi.fn(),
    opening: { taskId: "task", taskInstanceId: "opening" } as { taskId: string; taskInstanceId: string } | undefined,
    mode: "vscodeTerminal",
    activities: [] as TaskActivity[],
}))
vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({ taskViewState: bridge.opening, vscodeTerminalExecutionMode: bridge.mode }),
}))
vi.mock("@/services/grpc-client", () => ({
    TaskServiceClient: {
        showCommandTerminal: bridge.showTerminal,
        cancelTaskActivities: bridge.cancel,
        retryTaskActivities: bridge.retry,
    },
    UiServiceClient: { setTerminalExecutionMode: bridge.setMode },
    FileServiceClient: {},
}))
vi.mock("../activity/useTaskActivities", () => ({
    useTaskActivities: () => ({
        activities: bridge.activities,
        activeCount: 0,
        getById: (id: string) => bridge.activities.find((activity) => activity.activityId === id),
    }),
    cancelTaskActivities: bridge.cancel,
    retryTaskActivities: bridge.retry,
    finishTaskActivities: vi.fn(),
}))

function message(overrides: Partial<UiMessage> = {}): UiMessage {
    return {
        ts: 42,
        type: "say",
        say: "command",
        command: "npm test",
        commandStatus: "completed",
        commandOutput: "retained output",
        commandWorkingDirectory: "/message-directory",
        logPath: "/task/logs/command.log",
        activityId: "command-42",
        ...overrides,
    }
}

function activity(overrides: Partial<TaskActivity> = {}): TaskActivity {
    return TaskActivity.create({
        activityId: "command-42",
        taskId: "task",
        kind: "command",
        status: "completed",
        executionMode: "foreground",
        title: "npm test",
        detail: "npm test",
        usesVscodeTerminal: true,
        createdAt: 1000,
        finishedAt: 2000,
        ...overrides,
    })
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (reason?: unknown) => void
    const promise = new Promise<T>((accept, refuse) => {
        resolve = accept
        reject = refuse
    })
    return { promise, resolve, reject }
}

function CommandCard({ row, collapsed = true }: { row: UiMessage; collapsed?: boolean }) {
    const [isCollapsed, setIsCollapsed] = useState(collapsed)
    const [expanded, setExpanded] = useState(false)
    return (
        <CommandOutputRow
            isCollapsed={isCollapsed}
            isOutputFullyExpanded={expanded}
            message={row}
            onCancelCommand={bridge.cancel}
            onToggleCollapsed={() => setIsCollapsed((value) => !value)}
            setIsOutputFullyExpanded={setExpanded}
        />
    )
}

const localizedCard = (row: UiMessage, language: UiLanguage = "en", collapsed = true) => (
    <UiLanguageProvider language={language}>
        <CommandCard collapsed={collapsed} row={row} />
    </UiLanguageProvider>
)

const localizedActivities = (language: UiLanguage = "en", messages: UiMessage[] = []) => (
    <UiLanguageProvider language={language}>
        <TaskActivityPanel
            chatState={{ expandedRows: {}, setExpandedRows: vi.fn() }}
            messages={messages}
            taskId="task"
            taskInstanceId={bridge.opening?.taskInstanceId}
        />
    </UiLanguageProvider>
)

beforeEach(() => {
    vi.clearAllMocks()
    bridge.opening = { taskId: "task", taskInstanceId: "opening" }
    bridge.mode = "vscodeTerminal"
    bridge.activities = [activity()]
    bridge.showTerminal.mockReset().mockResolvedValue({ value: true })
    bridge.setMode.mockReset().mockResolvedValue({ key: "terminalExecutionModeSet", value: "backgroundExec" })
})

describe("retained command terminal controls", () => {
    it.each([
        "foreground",
        "background",
    ])("reveals only on click in a folded %s command and preserves its history on refusal", async (executionMode) => {
        const user = userEvent.setup()
        const pending = deferred<{ value: boolean }>()
        bridge.activities = [activity({ executionMode })]
        bridge.showTerminal.mockReturnValueOnce(pending.promise)
        const row = message({ commandExecutionMode: executionMode as "foreground" | "background" })
        const { rerender } = render(localizedCard(row))
        expect(bridge.showTerminal).not.toHaveBeenCalled()
        const reveal = screen.getByRole("button", { name: "Show terminal" })
        expect(screen.getByTestId("command-card")).toContainElement(reveal)
        expect(screen.queryByTestId("command-output")).not.toBeInTheDocument()
        await user.click(reveal)
        expect(bridge.showTerminal).toHaveBeenCalledExactlyOnceWith({
            taskId: "task",
            taskInstanceId: "opening",
            activityId: "command-42",
        })
        expect(reveal).toBeDisabled()
        fireEvent.click(reveal)
        expect(bridge.showTerminal).toHaveBeenCalledTimes(1)
        expect(screen.queryByTestId("command-output")).not.toBeInTheDocument()
        await act(async () => pending.resolve({ value: false }))
        expect(screen.getByRole("status")).toHaveTextContent("This terminal is no longer available.")
        expect(reveal).toBeDisabled()
        await user.click(screen.getByRole("button", { name: "npm test" }))
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent("retained output")
        expect(screen.getByRole("button", { name: /command\.log/ })).toBeVisible()
        rerender(localizedCard(row, "zh-CN"))
        expect(screen.getByRole("button", { name: "查看终端" })).toBeDisabled()
        expect(screen.getByRole("status")).toHaveTextContent("此终端已不可用")
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent("retained output")
        rerender(localizedCard(row))
        expect(screen.getByRole("button", { name: "Show terminal" })).toBeDisabled()
        expect(screen.getByRole("status")).toHaveTextContent("Existing command history and logs are preserved.")
        expect(bridge.showTerminal).toHaveBeenCalledTimes(1)
        expect(bridge.setMode).not.toHaveBeenCalled()
        expect(bridge.retry).not.toHaveBeenCalled()
    })

    it("supports keyboard terminal reveal without expanding or executing the command", async () => {
        const user = userEvent.setup()
        render(localizedCard(message()))
        act(() => screen.getByRole("button", { name: "Show terminal" }).focus())
        await user.keyboard("{Enter}")
        expect(bridge.showTerminal).toHaveBeenCalledTimes(1)
        expect(screen.queryByTestId("command-output")).not.toBeInTheDocument()
        expect(bridge.setMode).not.toHaveBeenCalled()
        expect(bridge.retry).not.toHaveBeenCalled()
    })

    it("reports a rejected reveal in place without replacing the terminal or the command output", async () => {
        bridge.showTerminal.mockRejectedValueOnce(new Error("terminal disposed"))
        render(localizedCard(message(), "en", false))
        await userEvent.click(screen.getByRole("button", { name: "Show terminal" }))
        expect(screen.getByTestId("command-terminal-unavailable")).toHaveTextContent("no longer available")
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent("retained output")
        expect(screen.getByRole("button", { name: /command\.log/ })).toBeVisible()
        expect(bridge.showTerminal).toHaveBeenCalledTimes(1)
        expect(bridge.setMode).not.toHaveBeenCalled()
    })

    it.each([
        { usesVscodeTerminal: false },
        { usesVscodeTerminal: undefined },
        { taskId: "another-task" },
        { kind: "subagent" },
    ])("does not infer terminal ownership from settings or execution mode: %j", (overrides) => {
        bridge.activities = [activity(overrides)]
        render(localizedCard(message()))
        expect(screen.queryByRole("button", { name: "Show terminal" })).not.toBeInTheDocument()
        expect(bridge.showTerminal).not.toHaveBeenCalled()
    })

    it("does not offer a terminal control without the current opening or a matching activity", () => {
        const row = message()
        bridge.opening = undefined
        const { rerender } = render(localizedCard(row))
        expect(screen.queryByRole("button", { name: "Show terminal" })).not.toBeInTheDocument()
        bridge.opening = { taskId: "task", taskInstanceId: "opening" }
        bridge.activities = []
        rerender(localizedCard({ ...row }))
        expect(screen.queryByRole("button", { name: "Show terminal" })).not.toBeInTheDocument()
        expect(bridge.showTerminal).not.toHaveBeenCalled()
    })

    it("ignores a previous opening's late refusal and targets the new opening on the next explicit click", async () => {
        const first = deferred<{ value: boolean }>()
        const second = deferred<{ value: boolean }>()
        bridge.showTerminal.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
        const row = message()
        const { rerender } = render(localizedCard(row))
        await userEvent.click(screen.getByRole("button", { name: "Show terminal" }))
        bridge.opening = { taskId: "task", taskInstanceId: "reopened" }
        rerender(localizedCard({ ...row }))
        const reveal = screen.getByRole("button", { name: "Show terminal" })
        expect(reveal).toBeEnabled()
        await userEvent.click(reveal)
        expect(bridge.showTerminal).toHaveBeenLastCalledWith({
            taskId: "task",
            taskInstanceId: "reopened",
            activityId: "command-42",
        })
        await act(async () => first.resolve({ value: false }))
        expect(screen.queryByTestId("command-terminal-unavailable")).not.toBeInTheDocument()
        expect(reveal).toBeDisabled()
        await act(async () => second.resolve({ value: true }))
        expect(reveal).toBeEnabled()
        expect(screen.queryByTestId("command-terminal-unavailable")).not.toBeInTheDocument()
    })
})

describe("command lifecycle and output facts", () => {
    it.each([
        ["not_started", undefined, "not_started", "Not started"],
        ["unverified", undefined, "unverified", "Unverified"],
        ["unverified", 7, "unverified", "Unverified"],
        ["timeout", undefined, "timeout", "Timed out"],
        ["completed", undefined, "completed", "Completed"],
        ["completed", 0, "success", "Success"],
        ["completed", -7, "failed", "Failed"],
    ] as const)("keeps %s with exit code %s distinct from a guessed failure", (status, code, outcome, label) => {
        render(localizedCard(message({ commandStatus: status, exitCode: code, commandOutput: "" }), "en", false))
        expect(screen.getByTestId("command-card")).toHaveAttribute("data-status", outcome)
        expect(screen.getByTestId("tool-status-label")).toHaveTextContent(label)
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent(/^No output$/)
        expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument()
        expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()
        if (code !== undefined) expect(screen.getByTestId("command-exit-code")).toHaveTextContent(`Exit code: ${code}`)
        else expect(screen.queryByTestId("command-exit-code")).not.toBeInTheDocument()
        if (status === "unverified") {
            expect(screen.getByTestId("command-execution-feedback")).toHaveTextContent("Check its effects before retrying.")
            expect(screen.queryByRole("button", { name: /Use Background Exec/ })).not.toBeInTheDocument()
            expect(screen.queryByTestId("command-output-incomplete")).not.toBeInTheDocument()
        }
        expect(bridge.showTerminal).not.toHaveBeenCalled()
        expect(bridge.setMode).not.toHaveBeenCalled()
    })

    it("does not describe an active empty command as having finished without output", () => {
        const row = message({ commandStatus: "running", commandOutput: "  \n" })
        const { rerender } = render(localizedCard(row, "en", false))
        expect(screen.getByTestId("command-output-scroll")).toBeEmptyDOMElement()
        expect(screen.getByRole("button", { name: "Cancel" })).toBeVisible()
        rerender(localizedCard({ ...row, commandStatus: "completed" }, "en", false))
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent(/^No output$/)
        expect(screen.getByRole("button", { name: /command\.log/ })).toBeVisible()
    })

    it("shows independent incomplete-output facts even when a successful command is folded", () => {
        const row = message({ exitCode: 0, commandOutputIncomplete: true })
        const { rerender } = render(localizedCard(row))
        expect(screen.getByTestId("command-card")).toHaveAttribute("data-status", "success")
        expect(screen.getByTestId("command-output-incomplete")).toHaveTextContent("Output incomplete")
        rerender(localizedCard(row, "zh-CN"))
        expect(screen.getByTestId("command-output-incomplete")).toHaveTextContent("输出不完整")
        expect(screen.queryByTestId("command-output")).not.toBeInTheDocument()
        rerender(localizedCard({ ...row, commandOutputIncomplete: false }))
        expect(screen.queryByTestId("command-output-incomplete")).not.toBeInTheDocument()
    })

    it("keeps not-started feedback compact and only switches future commands after a manual, retryable action", async () => {
        const user = userEvent.setup()
        const pending = deferred<{ value: string; key: string }>()
        bridge.setMode.mockReturnValueOnce(pending.promise)
        const row = message({ commandStatus: "not_started", commandOutput: "" })
        const { rerender } = render(localizedCard(row))
        expect(screen.getByTestId("command-execution-feedback")).toHaveTextContent("this command was not run")
        expect(screen.queryByText("Shell Integration Unavailable")).not.toBeInTheDocument()
        expect(bridge.setMode).not.toHaveBeenCalled()
        const changeMode = screen.getByRole("button", { name: "Use Background Exec for future commands" })
        await user.click(changeMode)
        expect(bridge.setMode).toHaveBeenCalledExactlyOnceWith({ value: true })
        expect(changeMode).toBeDisabled()
        fireEvent.click(changeMode)
        expect(bridge.setMode).toHaveBeenCalledTimes(1)
        await act(async () => pending.reject(new Error("write failed")))
        expect(screen.getByRole("status")).toHaveTextContent("Could not switch future commands to Background Exec")
        rerender(localizedCard(row, "zh-CN"))
        expect(screen.getByRole("status")).toHaveTextContent("无法将后续命令切换到 Background Exec")
        const retryMode = screen.getByRole("button", { name: "后续命令使用 Background Exec" })
        expect(retryMode).toBeEnabled()
        await user.click(retryMode)
        bridge.mode = "backgroundExec"
        rerender(localizedCard({ ...row }, "zh-CN"))
        expect(screen.getByRole("button", { name: "后续命令使用 Background Exec；此命令未重新执行。" })).toBeDisabled()
        expect(screen.queryByRole("status")).not.toBeInTheDocument()
        expect(bridge.setMode).toHaveBeenCalledTimes(2)
        expect(bridge.showTerminal).not.toHaveBeenCalled()
        expect(bridge.retry).not.toHaveBeenCalled()
    })

    it.each([
        "not_started",
        "unverified",
        "timeout",
    ] as const)("settles %s in chat folds without calling an unknown outcome failed", (status) => {
        const row = message({ commandStatus: status })
        expect(rowState(row, buildFoldContext([row], new Map()))).toBe(status === "timeout" ? "failed" : "settled")
    })
})

describe("command activity details", () => {
    it("uses recorded terminal/output/directory facts without a loaded chat row and retains details across language switches", async () => {
        const user = userEvent.setup()
        bridge.activities = [
            activity({
                output: "",
                outputIncomplete: true,
                exitCode: 0,
                logPath: "/logs/activity.log",
                workingDirectory: "/activity-directory",
            }),
        ]
        bridge.showTerminal.mockResolvedValueOnce({ value: false })
        const { rerender } = render(localizedActivities())
        await user.click(within(screen.getByTestId("activity-status-filters")).getByRole("button", { name: "All", exact: true }))
        expect(bridge.showTerminal).not.toHaveBeenCalled()
        expect(screen.getByRole("button", { name: "Show terminal" })).toBeVisible()
        expect(screen.getByTestId("command-output-incomplete")).toBeVisible()
        expect(screen.getByTestId("tool-status-label")).toHaveTextContent("Success")
        await user.click(screen.getByTestId("activity-toggle"))
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent(/^No output$/)
        expect(screen.getByTestId("command-workdirectory")).toHaveTextContent("/activity-directory")
        expect(screen.getByTestId("command-exit-code")).toHaveTextContent("Exit code: 0")
        await user.click(screen.getByRole("button", { name: "Show terminal" }))
        expect(bridge.showTerminal).toHaveBeenCalledExactlyOnceWith({
            taskId: "task",
            taskInstanceId: "opening",
            activityId: "command-42",
        })
        expect(screen.getByTestId("command-terminal-unavailable")).toBeVisible()
        expect(screen.getByRole("button", { name: /activity\.log/ })).toBeVisible()
        rerender(localizedActivities("zh-CN"))
        expect(screen.getByTestId("activity-toggle")).toHaveAttribute("aria-expanded", "true")
        expect(screen.getByTestId("command-output-scroll")).toHaveTextContent(/^无输出$/)
        expect(screen.getByTestId("command-output-incomplete")).toHaveTextContent("输出不完整")
        expect(screen.getByTestId("command-exit-code")).toHaveTextContent("退出码：0")
        expect(screen.getByTestId("command-terminal-unavailable")).toHaveTextContent("此终端已不可用")
        rerender(localizedActivities())
        expect(screen.getByTestId("activity-toggle")).toHaveAttribute("aria-expanded", "true")
        expect(screen.getByRole("button", { name: "Show terminal" })).toBeDisabled()
        expect(bridge.showTerminal).toHaveBeenCalledTimes(1)
    })

    it("uses message metadata only when an activity does not record it, including explicit false completeness", async () => {
        const user = userEvent.setup()
        bridge.activities = [activity({ outputIncomplete: undefined, exitCode: undefined })]
        const row = message({ commandOutputIncomplete: true, exitCode: -9 })
        const { rerender } = render(localizedActivities("en", [row]))
        await user.click(screen.getByRole("button", { name: "Completed", exact: true }))
        expect(screen.getByTestId("tool-status-label")).toHaveTextContent("Failed")
        expect(screen.getByTestId("command-exit-code")).toHaveTextContent("Exit code: -9")
        expect(screen.getByTestId("command-output-incomplete")).toBeVisible()
        bridge.activities = [activity({ outputIncomplete: false, exitCode: 0 })]
        rerender(localizedActivities("en", [row]))
        expect(screen.getByTestId("tool-status-label")).toHaveTextContent("Success")
        expect(screen.getByTestId("command-exit-code")).toHaveTextContent("Exit code: 0")
        expect(screen.queryByTestId("command-output-incomplete")).not.toBeInTheDocument()
    })

    it("keeps new settled states out of Active without offering cancel or retry, and includes command timeouts under Completed", async () => {
        const user = userEvent.setup()
        bridge.activities = [
            activity({ activityId: "not-started", status: "not_started", usesVscodeTerminal: false, cancellable: true }),
            activity({ activityId: "unverified", status: "unverified", usesVscodeTerminal: false, retryable: true }),
            activity({ activityId: "timeout", status: "timeout", usesVscodeTerminal: false }),
        ]
        render(localizedActivities())
        expect(screen.queryByTestId("activity-item")).not.toBeInTheDocument()
        await user.click(screen.getByRole("button", { name: "Completed", exact: true }))
        expect(screen.getAllByTestId("activity-item")).toHaveLength(1)
        expect(screen.getByTestId("tool-status-label")).toHaveTextContent("Timed out")
        await user.click(within(screen.getByTestId("activity-status-filters")).getByRole("button", { name: "All", exact: true }))
        const items = screen.getAllByTestId("activity-item")
        const unverified = items.find((item) => item.dataset.activityStatus === "unverified")
        const notStarted = items.find((item) => item.dataset.activityStatus === "not_started")
        if (!unverified || !notStarted) throw new Error("Both settled command activities must remain in All")
        expect(within(unverified).getByTestId("tool-status-label")).toHaveTextContent("Unverified")
        expect(within(notStarted).getByTestId("tool-status-label")).toHaveTextContent("Not started")
        expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument()
        expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument()
        expect(bridge.cancel).not.toHaveBeenCalled()
        expect(bridge.retry).not.toHaveBeenCalled()
    })
})
