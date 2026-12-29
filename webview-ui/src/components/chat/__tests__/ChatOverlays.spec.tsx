import { type FocusChainTiming, withChecklistTiming } from "@shared/focus-chain-utils"
import { VcsType } from "@shared/multi-root/types"
import { GetTodoPageResponse } from "@shared/proto/dline/task"
import { CommandDirectoryResponse, MergeWorktreeResult, Worktree, WorktreeList } from "@shared/proto/dline/worktree"
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react"
import userEvent from "@testing-library/user-event"
import { expect, it, vi } from "vitest"
import { TOOLTIP_OPEN_DELAY_MS } from "@/components/ui/tooltip"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { TaskServiceClient, WorktreeServiceClient } from "@/services/grpc-client"
import AutoApproveBar from "../auto-approve-menu/AutoApproveBar"
import { InputQueuePanel } from "../input/InputQueuePanel"
import { WorkspaceIndicator } from "../input/WorkspaceIndicator"
import { FocusChain } from "../task-header/FocusChain"
import { TaskRateMetrics } from "../task-header/rate-metrics/TaskRateMetrics"

const state = vi.hoisted(() => ({
    focusChainHistory: "",
    focusChainTiming: undefined as FocusChainTiming | undefined,
    taskViewState: undefined as { taskInstanceId: string } | undefined,
    primaryRootIndex: 0,
    workspaceRoots: [] as { path: string }[],
}))
vi.mock("@/hooks/useAutoApproveActions", () => ({ useAutoApproveActions: () => ({ isChecked: () => false }) }))
vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => state }))

function worktreeList(entries: Array<Record<string, unknown>>, overrides: Record<string, unknown> = {}) {
    return WorktreeList.create({
        worktrees: entries.map((entry) => Worktree.create(entry)),
        isGitRepo: true,
        ...overrides,
    })
}

vi.mock("@/components/chat/UserInputMarkdownBody", () => ({
    UserInputMarkdownBody: ({ markdown }: { markdown: string }) => <span>{markdown}</span>,
}))
vi.mock("@/config/platform.config", () => ({ PLATFORM_CONFIG: { type: 0 }, PlatformType: { VSCODE: 0 } }))
// FAST toolkit elements throw in jsdom when connected; render plain controls instead.
vi.mock("@vscode/webview-ui-toolkit/react", async (importOriginal) => {
    const original = await importOriginal<typeof import("@vscode/webview-ui-toolkit/react")>()
    return {
        ...original,
        VSCodeButton: (props: Record<string, unknown>) => <button type="button" {...props} />,
        VSCodeCheckbox: (props: Record<string, unknown>) => <input type="checkbox" {...props} />,
    }
})

it.each(["en", "zh-CN"] as const)("scales only token counts in the %s rate tooltip", async (language) => {
    const user = userEvent.setup()
    render(
        <UiLanguageProvider language={language}>
            <TaskRateMetrics
                cacheHitRate={98.2}
                cacheReads={2_730_742_895}
                cacheWrites={0}
                isCostAvailable={false}
                requestsPerMinute={2}
                tokensOut={6_373_255}
                tokensPerMinute={1_000}
                totalCost={0}
                totalInputTokens={2_781_616_503}
            />
        </UiLanguageProvider>,
    )
    const button = screen.getByRole("button", { name: /2\.782B.*6\.373M.*RPM: 2.*TPM: 1\.000k.*2\.731B.*98\.2%/ })
    await user.tab()
    expect(button).toHaveFocus()
    const tooltip = await screen.findByRole("tooltip")
    expect(
        tooltip.textContent
            ?.split("\n")
            .slice(1)
            .map((line) => line.split(/[:：]/).at(-1)?.trim()),
    ).toEqual(["2.782B", "6.373M", "2", "1.000k", "2.731B", "0", "98.2%"])
})

it("keeps the location menu within an inset approval bar after resizing", async () => {
    const user = userEvent.setup()
    state.workspaceRoots = [{ path: "/one" }, { path: "/two" }]
    const bar = { current: null as HTMLDivElement | null }
    try {
        render(<AutoApproveBar ref={bar} />)
        const rect = vi.spyOn(bar.current!, "getBoundingClientRect")
        await user.click(screen.getByTestId("workspace-picker"))
        for (const width of [276, 512]) {
            rect.mockReturnValue(new DOMRect(48, 600, width, 36))
            fireEvent.resize(window)
            expect(screen.getByRole("dialog").style.maxWidth).toBe(`calc(100vw - ${window.innerWidth - width}px)`)
        }
    } finally {
        state.workspaceRoots = []
    }
})

it("offers only multiple roots and tracks an explicit choice by path, not name or position", async () => {
    const user = userEvent.setup()
    const a = { path: "/one/app", name: "app", vcs: VcsType.None }
    const b = { ...a, path: "/two/app" }
    const { rerender } = render(<WorkspaceIndicator primary={0} roots={[a]} />)
    expect(screen.queryByTestId("workspace-picker")).toBeNull()
    rerender(<WorkspaceIndicator primary={1} roots={[a, b]} />)
    const picker = screen.getByTestId("workspace-picker")
    expect(picker).toHaveTextContent(b.path)
    await user.click(picker)
    await user.click(screen.getByRole("button", { name: /one\/app/, pressed: false }))
    expect(picker).toHaveTextContent(a.path)
    rerender(<WorkspaceIndicator primary={0} roots={[b, a]} />)
    expect(picker).toHaveTextContent(a.path)
    rerender(<WorkspaceIndicator primary={0} roots={[b, { ...a, path: "/three/app" }]} />)
    expect(picker).toHaveTextContent(b.path)
    rerender(<WorkspaceIndicator primary={0} roots={[]} />)
    expect(screen.queryByTestId("workspace-indicator")).toBeNull()
})

it("shows only the selected worktree and updates detached HEAD without implying a branch", async () => {
    const user = userEvent.setup()
    const repo = { path: "/site/ui", vcs: VcsType.Git, worktree: { path: "/site", branch: "dev" } }
    const docs = { path: "/notes", vcs: VcsType.None }
    const enabled = { featureFlag: true, user: true }
    const linked = { path: "/review", branch: "review" }
    let entries: Array<Record<string, unknown>> = [{ path: repo.worktree.path, branch: "dev", isCurrent: true }, linked]
    const listRpc = vi.spyOn(WorktreeServiceClient, "listWorktrees").mockImplementation(async () => worktreeList(entries))
    try {
        const { rerender } = render(<WorkspaceIndicator primary={0} roots={[repo]} />)
        for (const settings of [
            { ...enabled, featureFlag: false },
            { ...enabled, user: false },
        ]) {
            rerender(<WorkspaceIndicator primary={0} roots={[repo]} worktreesEnabled={settings} />)
            expect(screen.queryByTestId("workspace-indicator")).toBeNull()
        }
        rerender(<WorkspaceIndicator primary={0} roots={[repo]} worktreesEnabled={enabled} />)
        expect(screen.queryByTestId("workspace-picker")).toBeNull()
        await user.click(screen.getByRole("button", { name: /dev/ }))
        expect(screen.getByRole("dialog")).toHaveTextContent(repo.worktree.path)
        await user.keyboard("{Escape}")
        const candidates = [repo, docs]
        rerender(<WorkspaceIndicator primary={0} roots={candidates} worktreesEnabled={enabled} />)
        await user.click(screen.getByTestId("worktree-indicator"))
        await user.click(await screen.findByRole("button", { name: /review/ }))
        const tree = screen.getByTestId("worktree-indicator")
        expect(tree).not.toHaveAttribute("title")
        expect(tree).toHaveTextContent(linked.branch)
        await user.click(tree)
        expect(screen.getByRole("button", { pressed: true })).toHaveTextContent(linked.path)
        expect(screen.queryByRole("tooltip")).toBeNull()
        await user.keyboard("{Escape}")
        const picker = screen.getByTestId("workspace-picker")
        expect(picker).not.toHaveAttribute("title")
        await user.click(picker)
        expect(screen.getByRole("button", { pressed: true })).toHaveTextContent(repo.path)
        await user.click(screen.getByRole("button", { name: /notes/, pressed: false }))
        expect(screen.queryByTestId("worktree-indicator")).toBeNull()
        const detached = { path: "/site", commit: "1234567890abcdef" }
        entries = [{ path: repo.worktree.path, commitHash: detached.commit, isDetached: true, isCurrent: true }, linked]
        rerender(<WorkspaceIndicator primary={0} roots={[{ ...repo, worktree: detached }, docs]} worktreesEnabled={enabled} />)
        await user.click(picker)
        await user.click(screen.getByRole("button", { name: /site\/ui/, pressed: false }))
        expect(screen.getByTestId("worktree-indicator")).toHaveTextContent("12345678")
        expect(screen.queryByRole("button", { name: /dev/ })).toBeNull()
    } finally {
        listRpc.mockRestore()
    }
})

it("prefetches the worktree list for the opening and keeps the confirmed directory after a failed selection", async () => {
    const user = userEvent.setup()
    const repo = { path: "/repo", vcs: VcsType.Git, worktree: { path: "/repo", branch: "dev" } }
    const directory = { taskId: "task", taskInstanceId: "opening", rootPath: repo.path }
    const tree = { path: "/linked", branch: "feature" }
    const listRpc = vi
        .spyOn(WorktreeServiceClient, "listWorktrees")
        .mockResolvedValue(worktreeList([{ path: repo.path, branch: "dev", isCurrent: true }, tree]))
    const rpc = vi
        .spyOn(WorktreeServiceClient, "commandDirectory")
        .mockResolvedValueOnce(CommandDirectoryResponse.create({ error: "unavailable" }))
        .mockResolvedValueOnce(CommandDirectoryResponse.create({}))
    const props = { roots: [repo], primary: 0, worktreesEnabled: { user: true, featureFlag: true } }
    try {
        const { rerender } = render(<WorkspaceIndicator {...props} directory={directory} />)
        const trigger = screen.getByTestId("worktree-indicator")
        await waitFor(() => expect(listRpc).toHaveBeenCalledTimes(1))
        expect(listRpc).toHaveBeenLastCalledWith(expect.objectContaining({ rootPath: repo.path }))
        expect(rpc).not.toHaveBeenCalled()
        await user.click(trigger)
        const option = await screen.findByRole("button", { name: /feature/ })
        await waitFor(() => expect(listRpc).toHaveBeenCalledTimes(2))
        await user.click(option)
        expect(await screen.findByRole("alert")).toBeVisible()
        expect(trigger).toHaveTextContent("dev")
        expect(rpc).toHaveBeenLastCalledWith(
            expect.objectContaining({ ...directory, rootPath: repo.path, selectPath: tree.path }),
        )
        await user.click(option)
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
        expect(trigger).toHaveTextContent("dev")
        rerender(<WorkspaceIndicator {...props} directory={{ ...directory, worktree: tree }} />)
        expect(trigger).toHaveTextContent("feature")
        rerender(<WorkspaceIndicator {...props} directory={{ ...directory, taskInstanceId: "new" }} />)
        expect(trigger).toHaveTextContent("dev")
    } finally {
        listRpc.mockRestore()
        rpc.mockRestore()
    }
})

it("offers worktree merge actions without a standalone commit hash", async () => {
    const user = userEvent.setup()
    const repo = {
        path: "/repo",
        vcs: VcsType.Git,
        worktree: { path: "/repo", branch: "dev", commit: "8a005238835114350b29403c079f1eb659cce361" },
    }
    const feature = {
        path: "/repo/.worktrees/ws-106",
        branch: "feature/ws-106",
        commit: "5d326c2bf9d75ac06fc71343c77593a305e8a1c7",
    }
    const merge = vi.spyOn(WorktreeServiceClient, "mergeWorktree").mockResolvedValue(
        MergeWorktreeResult.create({
            success: true,
            message: "merged into dev",
            sourceBranch: feature.branch,
            targetBranch: "dev",
        }),
    )
    const listRpc = vi.spyOn(WorktreeServiceClient, "listWorktrees").mockResolvedValue(
        worktreeList([
            { path: repo.worktree.path, branch: "dev", commitHash: repo.worktree.commit, isCurrent: true },
            { path: feature.path, branch: feature.branch, commitHash: feature.commit },
        ]),
    )
    try {
        render(<WorkspaceIndicator primary={0} roots={[repo]} worktreesEnabled={{ user: true, featureFlag: true }} />)
        await user.click(screen.getByTestId("worktree-indicator"))
        const menu = screen.getByRole("dialog")
        await within(menu).findByRole("button", { name: "Merge into dev" })
        expect(within(menu).queryByText(/8a005238/)).toBeNull()
        expect(within(menu).queryByText(/5d326c2b/)).toBeNull()
        await user.click(within(menu).getByRole("button", { name: "Merge into dev" }))
        expect(await screen.findByRole("heading", { name: "Merge Worktree" })).toBeVisible()
        fireEvent.click(screen.getByText("Merge"))
        await waitFor(() =>
            expect(merge).toHaveBeenCalledWith(
                expect.objectContaining({
                    worktreePath: feature.path,
                    targetBranch: "dev",
                    deleteAfterMerge: true,
                }),
            ),
        )
        expect(await screen.findByText("merged into dev")).toBeVisible()
    } finally {
        listRpc.mockRestore()
        merge.mockRestore()
    }
})

it("opens the worktrees view from the worktree menu", async () => {
    const user = userEvent.setup()
    const onManageWorktrees = vi.fn()
    const listRpc = vi
        .spyOn(WorktreeServiceClient, "listWorktrees")
        .mockResolvedValue(worktreeList([{ path: "/repo", branch: "dev", isCurrent: true }]))
    try {
        render(
            <WorkspaceIndicator
                onManageWorktrees={onManageWorktrees}
                primary={0}
                roots={[{ path: "/repo", vcs: VcsType.Git, worktree: { path: "/repo", branch: "dev" } }]}
                worktreesEnabled={{ user: true, featureFlag: true }}
            />,
        )
        await user.click(screen.getByTestId("worktree-indicator"))
        await user.click(screen.getByRole("button", { name: "Manage worktrees…" }))
        expect(onManageWorktrees).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull())
    } finally {
        listRpc.mockRestore()
    }
})

it("opens the queue without a tooltip and keeps deliberate focus and hover hints", async () => {
    const user = userEvent.setup()
    const pause = vi.fn()
    render(
        <InputQueuePanel
            entries={[{ id: "one", mode: "queued", text: "Review", images: [], files: [] }]}
            onCancelEdit={vi.fn()}
            onEdit={vi.fn()}
            onRemove={vi.fn()}
            onReorder={vi.fn()}
            onSetPaused={pause}
            onToggleMode={vi.fn()}
        />,
    )
    const trigger = screen.getByTestId("input-queue-toggle")
    await user.click(trigger)
    expect(screen.getByRole("listbox")).toHaveFocus()
    expect(screen.queryByRole("tooltip")).toBeNull()
    const action = screen.getByTestId("input-queue-pause-one")
    await user.tab()
    expect(action).toHaveFocus()
    expect(await screen.findByRole("tooltip")).toHaveTextContent(action.getAttribute("aria-label")!)
    await user.keyboard("{Escape}")
    await waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull())
    await user.click(trigger)
    await waitFor(() => expect(trigger).toHaveFocus())
    await user.keyboard("{Enter}")
    expect(screen.getByRole("listbox")).toHaveFocus()
    expect(screen.queryByRole("tooltip")).toBeNull()
    const reopened = screen.getByTestId("input-queue-pause-one")
    await user.hover(reopened)
    const tooltip = await screen.findByRole("tooltip", {}, { timeout: TOOLTIP_OPEN_DELAY_MS + 1000 })
    expect(tooltip).toHaveTextContent(reopened.getAttribute("aria-label")!)
    expect(pause).not.toHaveBeenCalled()
    await user.click(reopened)
    expect(pause).toHaveBeenCalledWith("one", true)
})

it("ticks the selected item, then freezes the total when the checklist finishes", () => {
    vi.useFakeTimers()
    try {
        const run = { elapsedMs: 60000, lastCompletionMs: 0, current: 1, itemMs: [50000, 10000] }
        state.focusChainTiming = { run: { ...run, activeSince: Date.now() } }
        const view = render(<FocusChain lastProgressMessageText={"- [ ] First\n- [ ] Second"} />)
        expect(screen.getByRole("button")).toHaveTextContent("Second")
        act(() => vi.advanceTimersByTime(2000))
        expect(screen.getByLabelText("Item runtime 12s")).toBeVisible()
        state.focusChainTiming = { run: { ...run, current: null, elapsedMs: 62000, itemMs: [50000, 12000] } }
        view.rerender(<FocusChain lastProgressMessageText={"- [x] First\n- [x] Second"} />)
        act(() => vi.advanceTimersByTime(10000))
        expect(screen.getByLabelText("Checklist runtime 1m 2s")).toBeVisible()
        view.unmount()
    } finally {
        state.focusChainTiming = undefined
        vi.useRealTimers()
    }
})

it.each([
    "en",
    "zh-CN",
] as const)("shows item details and bounded history without refreshing read times on repaint: %s", async (language) => {
    const user = userEvent.setup()
    const at = Date.parse("2026-12-18T08:02:00Z")
    state.focusChainTiming = { revision: 41, listId: "active" }
    state.taskViewState = { taskInstanceId: "opening" }
    const rpc = vi.spyOn(TaskServiceClient, "getTodoPage").mockImplementation(async (request) =>
        GetTodoPageResponse.create({
            taskId: request.taskId,
            taskInstanceId: request.taskInstanceId,
            readId: request.readId,
            readAt: at,
            current: {
                listId: "active",
                revision: 41,
                markdown: "- [ ] Check",
                items: [{ id: "c", text: "Check", lastReadAt: at }],
            },
            history: [
                {
                    listId: request.before ? "older" : "old",
                    markdown: request.before ? "# Older\n- [x] Check" : "# Previous\n## Validation\n- [x] Check",
                    items: [
                        { id: "old-c", text: "Check", checked: true, completedAt: at, elapsedMs: request.before ? 12000 : 5000 },
                    ],
                },
            ],
            next: request.before ? undefined : 21,
        }),
    )
    try {
        const view = render(
            <UiLanguageProvider language={language}>
                <FocusChain currentTaskItemId="task" lastProgressMessageText="- [ ] Check" />
            </UiLanguageProvider>,
        )
        expect(rpc).not.toHaveBeenCalled()
        await user.click(screen.getByRole("button"))
        const archived = within(await screen.findByTestId("todo-archive"))
        expect(archived.getByText("Previous")).toBeVisible()
        expect(archived.getByText("Validation")).toBeVisible()
        expect(archived.getByRole("button")).toHaveTextContent("5s")
        await user.click(archived.getByRole("button"))
        const detail = screen.getByRole("dialog", { name: /Timing details: Check|计时详情：Check/ })
        expect(detail).toHaveTextContent(language === "en" ? "Started Not recorded" : "开始 未记录")
        const local = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium", hourCycle: "h23" }).format(at)
        expect(detail).toHaveTextContent(`${language === "en" ? "Completed" : "完成"} ${local}`)
        await user.keyboard("{Escape}")
        expect(rpc).toHaveBeenCalledTimes(1)
        await user.click(screen.getByRole("button", { name: /Load earlier|加载更早/ }))
        await waitFor(() => expect(screen.getAllByTestId("todo-archive")).toHaveLength(2))
        const older = screen.getAllByTestId("todo-archive")[1]
        expect(within(older).getByText("Older")).toBeVisible()
        expect(older).toHaveTextContent("12s")
        expect(rpc).toHaveBeenLastCalledWith(
            expect.objectContaining({ active: true, revision: 41, before: 21, taskInstanceId: "opening" }),
        )
        view.unmount()
    } finally {
        rpc.mockRestore()
        state.taskViewState = undefined
        state.focusChainTiming = undefined
    }
})

it("distinguishes pending placeholders from recorded times in a revised checklist", async () => {
    const user = userEvent.setup()
    const markdown = "# Revised\n- [x] Done\n- [ ] Later\n- [ ] Working\n- [ ] New\n- [ ] Paused"
    const items = [
        { id: "a", text: "Done", checked: true, elapsedMs: 5000 },
        { id: "c", text: "Later", elapsedMs: 0, lastReadAt: 11000 },
        // The page predates a start and pause; clock samples do not advance the revision.
        { id: "b", text: "Working", elapsedMs: 0 },
        { id: "d", text: "New", createdAt: 10000 },
        { id: "e", text: "Paused", startedAt: 9000, sampledAt: 9000, elapsedMs: 0 },
    ]
    const run = { elapsedMs: 9000, lastCompletionMs: 5000, current: 2, itemMs: [5000, 0, 4000, 0, 0] }
    state.focusChainTiming = { revision: 2, listId: "active", run: { ...run, itemIds: items.map((item) => item.id) } }
    state.taskViewState = { taskInstanceId: "opening" }
    const rpc = vi.spyOn(TaskServiceClient, "getTodoPage").mockImplementation(async (request) =>
        GetTodoPageResponse.create({
            taskId: request.taskId,
            taskInstanceId: request.taskInstanceId,
            readId: request.readId,
            current: { listId: "active", revision: 2, current: 2, markdown, items },
        }),
    )
    try {
        const view = render(<FocusChain currentTaskItemId="task" lastProgressMessageText={markdown} />)
        await user.click(screen.getByRole("button"))
        const later = await screen.findByRole("button", { name: "Timing details: Later" })
        expect(later).toHaveTextContent("—")
        expect(screen.getByRole("button", { name: "Timing details: New" })).toHaveTextContent("—")
        expect(screen.getByRole("button", { name: "Timing details: Done" })).toHaveTextContent("5s")
        expect(screen.getByRole("button", { name: "Timing details: Working" })).toHaveTextContent("4s")
        expect(screen.getByRole("button", { name: "Timing details: Paused" })).toHaveTextContent("0s")
        await user.click(later)
        expect(screen.getByRole("dialog", { name: "Timing details: Later" })).toHaveTextContent("Started Not recorded")
        view.unmount()
    } finally {
        rpc.mockRestore()
        state.taskViewState = undefined
        state.focusChainTiming = undefined
    }
})

it("omits idle zeros from the selected item and unfinished legacy history without hiding prior work", async () => {
    const user = userEvent.setup()
    state.focusChainTiming = { run: { current: 0, elapsedMs: 0, lastCompletionMs: 0, itemMs: [0] } }
    state.focusChainHistory = withChecklistTiming("## Completed — previous\n- [ ] Paused\n- [ ] Later", {
        run: { current: null, elapsedMs: 6000, lastCompletionMs: 0, itemMs: [6000, 0] },
    })
    try {
        render(<FocusChain lastProgressMessageText="- [ ] Selected" />)
        await user.click(screen.getByRole("button"))
        expect(screen.getByLabelText("Checklist runtime 0s")).toBeVisible()
        expect(screen.getByLabelText("Item runtime 6s")).toBeVisible()
        expect(screen.queryAllByLabelText("Item runtime 0s")).toHaveLength(0)
    } finally {
        state.focusChainTiming = undefined
        state.focusChainHistory = ""
    }
})

it("discards the previous opening's late checklist response and retries a failed read", async () => {
    const user = userEvent.setup()
    let release!: () => void
    const wait = new Promise<void>((resolve) => {
        release = resolve
    })
    const rpc = vi.spyOn(TaskServiceClient, "getTodoPage").mockImplementation(async (request) => {
        if (request.taskInstanceId === "first") await wait
        else if (rpc.mock.calls.length === 2) throw new Error("offline")
        return GetTodoPageResponse.create({
            taskId: "task",
            taskInstanceId: request.taskInstanceId,
            readId: request.readId,
            current: { revision: 3, items: [{ id: "one", text: request.taskInstanceId, elapsedMs: 3000 }] },
        })
    })
    state.taskViewState = { taskInstanceId: "first" }
    state.focusChainTiming = { revision: 3 }
    try {
        const view = render(<FocusChain currentTaskItemId="task" lastProgressMessageText="- [ ] first" />)
        await user.click(screen.getByRole("button"))
        state.taskViewState = { taskInstanceId: "second" }
        view.rerender(<FocusChain currentTaskItemId="task" lastProgressMessageText="- [ ] second" />)
        await user.click(await screen.findByRole("button", { name: /Retry/ }))
        await act(async () => {
            release()
            await wait
        })
        expect(await screen.findByRole("button", { name: "Timing details: second" })).toHaveTextContent("3s")
        expect(screen.queryByRole("button", { name: "Timing details: first" })).toBeNull()
        view.unmount()
    } finally {
        rpc.mockRestore()
        state.taskViewState = undefined
        state.focusChainTiming = undefined
    }
})

it(`shows archived checklist times in ${Intl.DateTimeFormat().resolvedOptions().timeZone}`, async () => {
    const user = userEvent.setup()
    const startedAt = Date.parse("2026-12-18T07:59:00Z")
    const endedAt = Date.parse("2026-12-18T08:02:00Z")
    const invalid = "2026-02-30 12:00:00 UTC+8"
    state.focusChainHistory = [
        "## Completed — 2026-12-17 15:37:39 UTC+8",
        "## Completed — 2026-06-30 23:45:00 UTC-3.5",
        "## Completed — 2026-01-01 00:15:00 UTC+5.75",
        withChecklistTiming("## Completed — 2026-12-18 00:00:00 UTC+0", { startedAt, endedAt }),
        `## Completed — ${invalid}`,
        "## Completed — unknown",
    ].join("\n- [x] Archived step\n")
    render(<FocusChain lastProgressMessageText="- [ ] In progress" />)
    await user.click(screen.getByRole("button"))
    const history = within(screen.getByTestId("focus-chain-history"))
    const times = history.getAllByTestId("checklist-times")
    const clock = new Intl.DateTimeFormat("sv-SE", { dateStyle: "short", timeStyle: "medium", hourCycle: "h23" })
    expect(times).toHaveLength(6)
    expect(times[0]).toHaveTextContent(clock.format(Date.parse("2026-12-17T07:37:39Z")))
    expect(times[1]).toHaveTextContent(clock.format(Date.parse("2026-07-01T03:15:00Z")))
    expect(times[2]).toHaveTextContent(clock.format(Date.parse("2025-12-31T18:30:00Z")))
    expect(times[3]).toHaveTextContent(clock.format(startedAt))
    expect(times[3]).toHaveTextContent(clock.format(endedAt))
    for (const time of times.slice(0, 4)) expect(time).not.toHaveTextContent("UTC")
    expect(times[4]).toHaveTextContent(invalid)
    expect(times[5]).toHaveTextContent("unknown")
})
