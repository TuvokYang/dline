import type { UiMessage } from "@shared/ExtensionMessage"
import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { expect, userEvent, within } from "storybook/test"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageBridge } from "@/i18n/UiLanguageBridge"
import { groupChatRows, toggleMessageRowExpansion } from "../../utils/messageUtils"
import { rowIdentity } from "../../utils/rowCoordinate"
import { completion, finishedRequest } from "./activityFoldStoryFixtures"
import { createMessageRenderer } from "./MessageRenderer"

type Operation = FilesystemOperationPresentation
const noChanges = { created: 0, removed: 0, modified: 0, failed: 0, pending: 0 }
const deletion: Operation = {
    operation: "delete",
    entryKind: "file",
    source: ".worktrees\\ws-106\\tmp\\poll-e2e.js",
    scope: "workspace",
    recursive: false,
    overwrite: false,
    destructive: true,
    status: "completed",
    counts: { ...noChanges, removed: 1 },
}
const directory: Operation = {
    ...deletion,
    entryKind: "directory",
    source: "tmp/build.cache",
    recursive: true,
    counts: { ...noChanges, removed: 14 },
}
const move: Operation = {
    ...deletion,
    operation: "move",
    source: "docs/guide.md",
    destination: "archive/guide.md",
    counts: { ...noChanges, created: 1, removed: 1 },
}
const mixed: Operation[] = [
    deletion,
    { ...deletion, source: ".worktrees\\ws-106\\tmp\\poll-bus.js" },
    directory,
    move,
    {
        ...move,
        source: "docs/notes.md",
        destination: "archive/notes.md",
        entryKind: undefined,
        status: "failed",
        failureCode: "target_exists",
        counts: { ...noChanges, failed: 1 },
    },
]
const results: Operation[] = [
    { ...deletion, source: "tmp/preview.log", isSafe: true },
    { ...directory, isSafe: false },
    { ...move, isSafe: false },
    { ...deletion, source: "tmp/latest", entryKind: "link" },
    { ...move, operation: "rename", destination: "docs/setup.md" },
    { ...move, operation: "copy", overwrite: true, removedDestination: "file" },
    { ...deletion, operation: "create", source: "logs/output.log", overwrite: true, counts: { ...noChanges, modified: 1 } },
    { ...deletion, source: "LICENSE", status: "cancelled", counts: noChanges },
    {
        ...directory,
        source: "tmp/reports",
        status: "partial",
        counts: { ...noChanges, removed: 3, failed: 1, pending: 2 },
        failureCode: "EBUSY",
    },
]
const approvals: Operation[] = [
    { ...directory, isSafe: false },
    { ...move, overwrite: true, isSafe: false },
    { ...deletion, source: "tmp/preview.log", isSafe: true },
    { ...directory, scope: "external" as const, source: "D:\\exports\\previous-build", isSafe: false },
    { ...directory, entryKind: undefined, source: "tmp/output" },
    { ...deletion, operation: "create" as const, source: "logs/output.log", overwrite: true },
].map((item) => ({ ...item, status: "pending", counts: undefined }))

function message(item: Operation, index: number): UiMessage {
    const text = JSON.stringify({ tool: "filesystemOperation", path: item.source, filesystemOperation: item })
    const ts = index + 2
    return item.status === "pending" ? { type: "ask", ask: "tool", ts, text } : { type: "say", say: "tool", ts, text }
}

const ignore = () => undefined

function Rows({ items, grouped = false }: { items: Operation[]; grouped?: boolean }) {
    const [expandedRows, setRows] = useState<Record<number, boolean>>({})
    const [expanded, setGroups] = useState<Record<string, boolean>>({})
    const calls = items.map(message)
    const end = completion(100, "Done")
    const transcript = [finishedRequest(1), ...calls, end]
    // A settled end closes the round; only show the filesystem rows in this gallery.
    const rows = groupChatRows(transcript, [...calls, end], { level: grouped ? "message_segment" : "none" }).filter(
        (row) => row !== end,
    )
    const render = createMessageRenderer(
        rows,
        transcript,
        expandedRows,
        (ts) => {
            const call = calls.find((item) => item.ts === ts)
            setRows((previous) => toggleMessageRowExpansion(call, previous))
        },
        ignore,
        ignore,
        ignore,
        async () => undefined,
        { handleSendMessage: async () => {}, handleTaskCloseButtonClick: async () => {}, startNewTask: async () => {} },
        false,
        { expanded, toggle: (id) => setGroups((previous) => ({ ...previous, [id]: !previous[id] })) },
    )
    return rows.map((row, index) => <div key={rowIdentity(row)}>{render(index, row)}</div>)
}

function Preview({ pending }: { pending: boolean }) {
    const base = useExtensionState()
    const [english, setEnglish] = useState(false)
    const [narrow, setNarrow] = useState(false)
    const control = "cursor-pointer rounded-xs bg-toolbar-hover px-2 py-1 text-xs text-foreground"
    return (
        <ExtensionStateContext.Provider value={{ ...base, uiLanguage: english ? "en" : "zh-CN" }}>
            <UiLanguageBridge updateDocumentLanguage={false}>
                <div className="max-w-full bg-(--vscode-sideBar-background) py-3" style={{ width: narrow ? 340 : 780 }}>
                    <div className="mb-3 flex items-center gap-2 px-4">
                        <strong className="mr-auto">{english ? "File operations" : "文件操作"}</strong>
                        <button className={control} onClick={() => setNarrow(!narrow)} type="button">
                            {narrow ? "780 px" : "340 px"}
                        </button>
                        <button className={control} onClick={() => setEnglish(!english)} type="button">
                            {english ? "中文" : "English"}
                        </button>
                    </div>
                    {pending ? (
                        <Rows items={approvals} />
                    ) : (
                        <>
                            <div className="px-4 text-xs text-description">{english ? "Activity summary" : "活动摘要"}</div>
                            <Rows grouped items={mixed} />
                            <div className="mt-4 px-4 text-xs text-description">
                                {english ? "Individual results" : "单条结果"}
                            </div>
                            <Rows items={results} />
                        </>
                    )}
                </div>
            </UiLanguageBridge>
        </ExtensionStateContext.Provider>
    )
}

const meta = {
    title: "Chat/Filesystem Operations",
    component: Preview,
    parameters: { options: { showPanel: false } },
    args: { pending: false },
} satisfies Meta<typeof Preview>
export default meta
type Story = StoryObj<typeof meta>

export const Results: Story = {
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const group = canvas.getByRole("button", { name: /3 个删除，2 个移动（1 个失败）/, expanded: false })
        await userEvent.click(group)
        const children = within(canvas.getByTestId("activity-fold-children"))
        const row = children.getByRole("button", { name: /删除目录.*build.cache/, expanded: false })
        await userEvent.click(row)
        await expect(children.getByText("删除 14")).toBeVisible()
        await userEvent.click(canvas.getByRole("button", { name: "English" }))
        await expect(canvas.getByRole("button", { name: /3 deletions, 2 moves \(1 failed\)/, expanded: true })).toBeVisible()
        await expect(children.getByRole("button", { name: /Delete directory/, expanded: true })).toBeVisible()
        await userEvent.click(canvas.getByRole("button", { name: "中文" }))
        await userEvent.click(row)
        await userEvent.click(group)
        await expect(canvas.queryByTestId("activity-fold-children")).not.toBeInTheDocument()
    },
}

export const Approvals: Story = {
    args: { pending: true },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const row = canvas.getByRole("button", { name: /删除目录.*previous-build/, expanded: true })
        await expect(canvas.getByText(/检查点无法恢复/)).toBeVisible()
        await userEvent.click(row)
        await expect(canvas.queryByText(/检查点无法恢复/)).not.toBeInTheDocument()
        await userEvent.keyboard("{Enter}")
        await expect(canvas.getByText(/检查点无法恢复/)).toBeVisible()
    },
}
