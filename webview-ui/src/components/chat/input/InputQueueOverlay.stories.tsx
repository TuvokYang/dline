import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { userEvent, within } from "storybook/test"
import { sunset } from "@/components/preview/previewSamples"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { layoutWorkspaces } from "@/config/storybook/layoutWorkspaces"
import AutoApproveBar from "../auto-approve-menu/AutoApproveBar"
import { InputQueuePanel, type InputQueuePanelEntry } from "./InputQueuePanel"

/*
 * The bottom of the chat as ChatView stacks it: the auto-approve bar, the queue
 * toggle, then the composer. Opening the queue lays its list over the
 * auto-approve bar and the chat above it; nothing beneath may show through.
 */

const ENTRIES: InputQueuePanelEntry[] = [
    { id: "a", text: "Check whether the otel collector kept the crash exit logs", images: [], files: [], mode: "queued" },
    { id: "b", text: "Check the colors in this screenshot", images: [sunset.content], files: [], mode: "steering" },
    { id: "c", text: "Keep the existing dashboards untouched", images: [], files: [], mode: "queued" },
]

const CHAT_LINES = Array.from(
    { length: 12 },
    (_, index) => `Chat line ${index + 1}: text that must stay hidden under the open queue list.`,
)

const noop = () => undefined

function ChatBottom() {
    const [entries, setEntries] = useState(ENTRIES)

    const toggleMode = (id: string) => {
        setEntries((current) =>
            current.map((entry) =>
                entry.id === id ? { ...entry, mode: entry.mode === "steering" ? "queued" : "steering" } : entry,
            ),
        )
    }

    return (
        <div className="flex h-[560px] w-[420px] flex-col bg-(--vscode-sideBar-background) text-(--vscode-foreground)">
            <div className="flex-1 overflow-hidden px-4 py-3 text-sm leading-6">
                {CHAT_LINES.map((line) => (
                    <p className="m-0" key={line}>
                        {line}
                    </p>
                ))}
            </div>
            <AutoApproveBar />
            <InputQueuePanel
                entries={entries}
                onCancelEdit={noop}
                onEdit={noop}
                onRemove={noop}
                onReorder={noop}
                onSetPaused={(id, paused) =>
                    setEntries((current) => current.map((entry) => (entry.id === id ? { ...entry, paused } : entry)))
                }
                onToggleMode={toggleMode}
            />
            <div className="chat-composer mb-3 h-20" data-testid="composer-preview" />
        </div>
    )
}

const meta: Meta<typeof ChatBottom> = {
    title: "Chat/Input Queue Overlay",
    component: ChatBottom,
    parameters: { layout: "padded" },
}

export default meta
type Story = StoryObj<typeof ChatBottom>

export const Collapsed: Story = {
    decorators: [
        createStorybookDecorator({
            uiLanguage: "zh-CN",
            worktreesEnabled: layoutWorkspaces.worktreesEnabled,
            workspaceRoots: layoutWorkspaces.workspaceRoots.slice(0, 1),
            primaryRootIndex: 0,
        }),
    ],
}

export const Open: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByTestId("input-queue-toggle"))
    },
}
