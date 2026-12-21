import { HeroUIProvider } from "@heroui/react"
import { indexPreEditCheckpointAttachments } from "@shared/chat/drawnMessages"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useMemo, useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"
import { createChatStoryState } from "@/config/storybook/chatStoryFixtures"
import { approvals, compactionCategory, sampleImage, samples } from "@/config/storybook/toolCardSamples"
import { mockActivities, previewCommand } from "@/config/storybook/toolPreview"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { FileServiceClient, StateServiceClient, TaskServiceClient, UiServiceClient } from "@/services/grpc-client"
import { ApprovalRenderer, CommandRenderer } from "@/task-interaction/renderers/PresentationRenderers"
import { type TaskActivityFilters, TaskActivityPanel } from "./activity/TaskActivityPanel"
import { TaskActivityTabs, type TaskContentTab } from "./activity/TaskActivityTabs"
import { useTaskActivities } from "./activity/useTaskActivities"
import { PendingApprovalCard } from "./chat-view/components/messages/PendingApprovalCard"
import { RowContent } from "./chat-view/components/messages/RowContent"
import { groupChatRows, processMessages, toggleMessageRowExpansion } from "./chat-view/utils/messageUtils"

const sections = Object.entries(samples).map(([title, transcript]) => {
    const messages = processMessages(transcript)
    return { title, messages, rows: groupChatRows(messages), checkpoints: indexPreEditCheckpointAttachments(messages) }
})
// The start marker belongs at the live tail of the combined gallery transcript.
const messages = sections.flatMap((section) => section.messages).sort((a, b) => a.ts - b.ts)
const taskInstanceId = "tool-cards"

function ToolCards({ initialTab, initialCategory = "" }: { initialTab: TaskContentTab; initialCategory?: string }) {
    const base = useExtensionState()
    const [tab, setTab] = useState(initialTab)
    const [filters, setFilters] = useState<TaskActivityFilters>({ kind: "all", status: "all" })
    const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({})
    const [selection, setSelection] = useState<string[]>([])
    const [, setActiveQuote] = useState<string | null>(null)
    const [category, setCategory] = useState(initialCategory)
    const visible = sections.filter(({ title }) => !category || category === title)
    const state = useMemo(() => {
        const view = createChatStoryState(base, {
            clineMessages: messages,
            backgroundEditEnabled: true,
            taskTitleMessage: { type: "say", say: "task", text: "工具卡", ts: Math.min(...messages.map((row) => row.ts)) - 1000 },
        })
        return { ...view, taskViewState: { ...view.taskViewState!, taskInstanceId } }
    }, [base])
    const { taskId } = state.taskViewState
    const { activeCount, activities } = useTaskActivities(taskId, taskInstanceId)
    const toggle = (ts: number) => {
        const message = messages.find((item) => item.ts === ts)
        setExpandedRows((current) => toggleMessageRowExpansion(message, current, messages))
    }
    return (
        <ExtensionStateContext.Provider value={state}>
            <UiLanguageProvider language="zh-CN">
                <HeroUIProvider>
                    <div className="flex h-screen w-full flex-col overflow-hidden bg-background text-foreground">
                        <TaskActivityTabs activeCount={activeCount} onChange={setTab} value={tab} />
                        {tab === "activity" ? (
                            <TaskActivityPanel
                                chatState={{ expandedRows, setExpandedRows }}
                                filters={filters}
                                messages={messages}
                                onFiltersChange={setFilters}
                                taskId={taskId}
                                taskInstanceId={taskInstanceId}
                            />
                        ) : (
                            <>
                                <select
                                    aria-label="工具分类"
                                    className="mx-3.5 my-2 min-w-0 shrink-0 bg-menu p-1 text-foreground text-xs"
                                    onChange={(event) => setCategory(event.currentTarget.value)}
                                    value={category}>
                                    <option value="">全部工具卡</option>
                                    {[...Object.keys(samples), "待批准"].map((title) => (
                                        <option key={title}>{title}</option>
                                    ))}
                                </select>
                                <div
                                    className="min-h-0 flex-1 overflow-y-auto pb-4 [container-type:size]"
                                    data-testid="chat-cards"
                                    key={category}>
                                    {visible.map((section) => (
                                        <section data-sample={section.title} key={section.title}>
                                            <h2 className="mx-3.5 border-t py-2 text-xs text-description wrap-anywhere">
                                                {section.title}
                                            </h2>
                                            {section.rows.map((row, index) => (
                                                <RowContent
                                                    checkpointAttachments={section.checkpoints}
                                                    expandedRows={expandedRows}
                                                    footerActive={false}
                                                    isLastRow={index === section.rows.length - 1}
                                                    isLastToolActivity={index === section.rows.length - 1}
                                                    key={Array.isArray(row) ? row[0].ts : row.ts}
                                                    modifiedMessages={section.messages}
                                                    onAddToInput={() => {}}
                                                    onFollowupOptionSelect={async (_, option) => setSelection([option])}
                                                    onHeightChange={() => {}}
                                                    onSetQuote={() => {}}
                                                    onToggleExpand={toggle}
                                                    row={Array.isArray(row) ? row : previewCommand(row, activities)}
                                                />
                                            ))}
                                        </section>
                                    ))}
                                    {(!category || category === "待批准") && (
                                        <section data-sample="待批准">
                                            <h2 className="mx-3.5 border-t py-2 text-xs text-description">待批准</h2>
                                            {approvals.map((message) => {
                                                const Renderer = message.ask === "command" ? CommandRenderer : ApprovalRenderer
                                                return (
                                                    <Renderer
                                                        key={message.ts}
                                                        message={message}
                                                        onSelectionChange={setSelection}
                                                        selection={selection}
                                                    />
                                                )
                                            })}
                                            <h2 className="mx-3.5 border-t py-2 text-xs text-description">聊天底部待批准卡</h2>
                                            {approvals.map((message) => (
                                                <PendingApprovalCard
                                                    chatState={{ expandedRows, setExpandedRows, setActiveQuote }}
                                                    key={message.ts}
                                                    lastModifiedMessage={message}
                                                    message={message}
                                                />
                                            ))}
                                        </section>
                                    )}
                                </div>
                            </>
                        )}
                    </div>
                </HeroUIProvider>
            </UiLanguageProvider>
        </ExtensionStateContext.Provider>
    )
}

const meta = {
    title: "Views/Chat/Tool Cards",
    component: ToolCards,
    parameters: { layout: "fullscreen" },
    beforeEach: () => {
        const restore = mockActivities({ stream: true })
        const log = spyOn(FileServiceClient, "openFile").mockResolvedValue({})
        const url = spyOn(UiServiceClient, "openUrl").mockResolvedValue({})
        const viewer = spyOn(UiServiceClient, "openImageArtifact").mockResolvedValue({})
        const copy = spyOn(FileServiceClient, "copyToClipboard").mockResolvedValue({})
        const settings = spyOn(StateServiceClient, "updateSettings").mockResolvedValue({})
        const exists = spyOn(FileServiceClient, "ifFileExistsRelativePath").mockResolvedValue({ value: true })
        const file = spyOn(FileServiceClient, "openFileRelativePath").mockResolvedValue({})
        const image = spyOn(UiServiceClient, "getImageArtifact").mockResolvedValue(sampleImage)
        const preview = spyOn(UiServiceClient, "getImagePreview").mockResolvedValue(sampleImage)
        const editor = spyOn(TaskServiceClient, "openUiPreview").mockResolvedValue({})
        return () => {
            restore()
            log.mockRestore()
            url.mockRestore()
            viewer.mockRestore()
            copy.mockRestore()
            settings.mockRestore()
            exists.mockRestore()
            file.mockRestore()
            image.mockRestore()
            preview.mockRestore()
            editor.mockRestore()
        }
    },
} satisfies Meta<typeof ToolCards>
export default meta
type Story = StoryObj<typeof meta>

async function checkSkill(container: HTMLElement) {
    const skill = container.querySelector<HTMLElement>('[data-kind="skill"][data-status="completed"]')!
    const toggle = within(skill).getByRole("button")
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(toggle).not.toHaveTextContent("检查工作区连接失败")
    await expect(toggle.clientHeight).toBeLessThanOrEqual(Number.parseFloat(getComputedStyle(toggle).lineHeight) + 1)
    await userEvent.click(toggle)
    const details = await within(skill).findByTestId("load-capability-details-scroll")
    await expect(within(details).getAllByRole("definition")).toHaveLength(5)
    await expect(details).toHaveTextContent(".agents/skills/workspace-check/SKILL.md")
    const body = details.querySelector("pre")!
    const metadata = details.querySelector("dl")!
    await expect(details.scrollHeight).toBeGreaterThan(details.clientHeight)
    await expect(details.clientHeight).toBeGreaterThan(0)
    for (const node of [skill, metadata, body]) {
        await expect(node.scrollHeight).toBeLessThanOrEqual(node.clientHeight + 1)
    }
    details.scrollTop = details.scrollHeight
    await expect(details.scrollTop + details.clientHeight).toBeGreaterThanOrEqual(details.scrollHeight - 1)
    await expect(body.getBoundingClientRect().bottom).toBeLessThanOrEqual(details.getBoundingClientRect().bottom + 1)
    await userEvent.click(toggle)
    await expect(details).not.toBeInTheDocument()
}

export const ChatArea: Story = {
    args: { initialTab: "chat" },
    play: async ({ canvasElement }) => {
        const chat = within(await within(canvasElement).findByTestId("chat-cards"))
        await expect(await chat.findByTestId("generate-report-row")).toBeVisible()
        await expect(chat.getAllByTestId("subagent-heading")).toHaveLength(2)
        const group = within(chat.getAllByTestId("subagent-group")[0])
        const toggle = group.getByRole("button", { name: /收起子代理状态/ })
        await userEvent.click(toggle)
        await expect(group.queryByTestId("subagent-group-accent")).not.toBeInTheDocument()
        await userEvent.click(toggle)
        await expect(group.getByTestId("subagent-group-accent")).toBeVisible()
        for (const approval of chat.getAllByTestId("pending-approval-card")) {
            await expect(approval.innerText.trim().length).toBeGreaterThan(0)
        }
        await checkSkill(canvasElement)
    },
}

export const CommandSplit: Story = {
    args: { initialTab: "chat", initialCategory: "命令 · execute_command / kill_command" },
    play: async ({ canvasElement }) => {
        const chat = within(await within(canvasElement).findByTestId("chat-cards"))
        const card = chat.getAllByTestId("command-card").find((node) => node.dataset.status === "running")!
        const command = within(card).queryByTestId("command-preview")
        if (command) await userEvent.click(command)
        const line = await within(card).findByTestId("command-text-scroll")
        const output = within(card).getByTestId("command-output-scroll")
        await expect(line.scrollHeight).toBeGreaterThan(line.clientHeight)
        await expect(output.scrollHeight).toBeGreaterThan(output.clientHeight)
        await expect(line.clientHeight).toBeGreaterThan(0)
        await expect(line.clientHeight).toBeLessThanOrEqual(output.clientHeight + 1)
        for (const pane of [line, output]) {
            // A scrolled line must stay separated from both the heading and the controls.
            const original = pane.scrollTop
            const lineHeight = Number.parseFloat(getComputedStyle(pane.querySelector("pre")!).lineHeight)
            pane.scrollTop = lineHeight * 2.25
            await waitFor(() => expect(pane.scrollTop).toBeCloseTo(lineHeight * 2, 0))
            await expect(pane.clientHeight % lineHeight).toBe(0)
            const frame = pane.parentElement!.getBoundingClientRect()
            const visibleTop = pane.getBoundingClientRect().top + pane.clientTop
            const bottom = pane === line ? frame.bottom : (pane.nextElementSibling?.getBoundingClientRect().top ?? frame.bottom)
            await expect(visibleTop - frame.top).toBeGreaterThan(1)
            await expect(bottom - visibleTop - pane.clientHeight).toBeGreaterThan(1)
            pane.scrollTop = original
            for (let parent = pane.parentElement; parent && parent !== card.parentElement; parent = parent.parentElement) {
                await expect(parent.scrollHeight).toBeLessThanOrEqual(parent.clientHeight + 1)
            }
        }
        const commandPane = within(card).getByTestId("command-line")
        const handle = within(commandPane).getByTestId("expand-handle")
        const preview = line.getBoundingClientRect()
        await expect(handle.getBoundingClientRect().left).toBeGreaterThanOrEqual(preview.right - 1)
        await expect(output.getBoundingClientRect().top - preview.bottom).toBeLessThanOrEqual(1)
        await expect(preview.bottom - preview.top - line.clientHeight).toBeLessThanOrEqual(2 * line.clientTop + 1)
        await userEvent.click(handle)
        await expect(handle).toHaveAttribute("aria-expanded", "true")
        await expect(line.clientHeight).toBeGreaterThanOrEqual(preview.height - 2 * line.clientTop - 1)
        await userEvent.click(handle)
        await expect(handle).toHaveAttribute("aria-expanded", "false")
        await expect(within(card).getByTestId("command-workdirectory")).toBeVisible()
    },
}

export const Compaction: Story = {
    args: { initialTab: "chat", initialCategory: compactionCategory },
    play: async ({ canvasElement }) => {
        const list = await within(canvasElement).findByTestId("chat-cards")
        const waiting = list.querySelector<HTMLElement>('[data-compaction-status="waiting"]')!
        const completed = list.querySelector<HTMLElement>('[data-compaction-status="completed"]')!
        const toggle = within(completed).getByRole("button")
        const folded = within(completed).getByTestId("compaction-summary-collapsed-window")
        await expect(folded.scrollHeight).toBeGreaterThan(folded.clientHeight)
        await userEvent.click(toggle)
        const expanded = within(completed).getByTestId("summary-scroll-container")
        await expect(toggle).not.toContainElement(expanded)
        await expect(within(expanded).getByTestId("compaction-task-progress")).toBeVisible()
        await userEvent.click(toggle)
        await expect(within(completed).getByTestId("compaction-summary-collapsed-window")).toBeVisible()
        await userEvent.click(within(waiting).getByRole("button"))
        for (const card of within(list).getAllByTestId("compaction-card-surface")) {
            await expect(getComputedStyle(card).borderWidth).toBe("0px")
        }
        list.scrollTop = 0
    },
}

export const Activities: Story = {
    args: { initialTab: "activity" },
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const list = within(await canvas.findByTestId("activity-list"))
        await expect(await list.findAllByTestId("activity-item")).toHaveLength(10)
        await checkSkill(canvasElement)
        await userEvent.click(canvas.getByTestId("activity-kind-filter-mcp"))
        await userEvent.click(canvas.getByTestId("activity-status-filter-completed"))
        const calls = list.getAllByTestId("mcp-call")
        // Three completed calls in the MCP fixtures and three in the multi-round conversation.
        await expect(calls.map((row) => row.dataset.status).sort()).toEqual([...Array(6).fill("completed"), "failed"])
        await expect(list.queryByTestId("activity-item")).not.toBeInTheDocument()
        await userEvent.click(canvas.getByTestId("activity-status-filter-active"))
        await expect(list.getByTestId("mcp-call")).toHaveAttribute("data-status", "running")
        await userEvent.click(canvas.getByTestId("activity-kind-filter-all"))
        await userEvent.click(canvas.getByTestId("activity-status-filter-all"))
    },
}
