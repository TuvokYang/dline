import { AGGRESSIVE_RENDERING_LABELS, type AggressiveRenderingLevel } from "@shared/AggressiveRendering"
import type { UiMessage } from "@shared/ExtensionMessage"
import type { LoadCapabilityKind, LoadCapabilityStatus } from "@shared/load-capabilities"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useEffect, useMemo, useState } from "react"
import { expect, userEvent, within } from "storybook/test"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import type { MessageHandlers } from "../../types/chatTypes"
import { isActivityFold } from "../../utils/chatRowKinds"
import { groupChatRows } from "../../utils/messageUtils"
import { rowIdentity } from "../../utils/rowCoordinate"
import { completion, finishedRequest, liveTwoTurnSteps, userFeedback, userTask } from "./activityFoldStoryFixtures"
import { createMessageRenderer } from "./MessageRenderer"

const messageHandlers: MessageHandlers = {
    handleSendMessage: async () => undefined,
    handleTaskCloseButtonClick: async () => undefined,
    startNewTask: async () => undefined,
}

const ignore = () => undefined

const STEP_INTERVAL_MS = 1_200

/**
 * Draws one conversation at a folding level, owning row and fold expansion the
 * way the chat list does: rows by message timestamp, folds by fold id.
 */
function ConversationRows({ level, messages }: { level: AggressiveRenderingLevel; messages: readonly UiMessage[] }) {
    const [expandedRows, setExpandedRows] = useState<Record<number, boolean>>({})
    const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({})
    const transcript = messages as UiMessage[]
    // The production pipeline: the same call the chat makes, so the story cannot drift from it.
    const rows = useMemo(() => groupChatRows(transcript, undefined, { level }), [transcript, level])
    const folded = rows
    const renderRow = createMessageRenderer(
        rows,
        transcript,
        expandedRows,
        (ts) => setExpandedRows((current) => ({ ...current, [ts]: !current[ts] })),
        ignore,
        ignore,
        ignore,
        async () => undefined,
        messageHandlers,
        false,
        {
            expanded: expandedFolds,
            toggle: (foldId) => setExpandedFolds((current) => ({ ...current, [foldId]: !current[foldId] })),
        },
    )
    return (
        <div>
            {level !== "none" && (
                <div className="flex gap-3 px-4 py-1">
                    <button
                        className={controlButton}
                        onClick={() =>
                            setExpandedFolds(
                                Object.fromEntries(folded.filter(isActivityFold).map((fold) => [fold._activityFoldId, true])),
                            )
                        }
                        type="button">
                        Expand all activity
                    </button>
                    <button className={controlButton} onClick={() => setExpandedFolds({})} type="button">
                        Collapse all activity
                    </button>
                </div>
            )}
            {rows.map((row, index) => (
                <div key={rowIdentity(row)}>{renderRow(index, row)}</div>
            ))}
        </div>
    )
}

const controlButton =
    "rounded-xs border border-(--vscode-button-border,transparent) bg-(--vscode-button-secondaryBackground) px-2 py-0.5 text-xs text-(--vscode-button-secondaryForeground) cursor-pointer disabled:cursor-default disabled:opacity-50"

/**
 * Replays two turns one extension event at a time, so folding can be watched as
 * each round ends. Playback starts on its own; the controls pause, step and replay.
 */
function LiveFoldingFixture({ level }: { level: AggressiveRenderingLevel }) {
    const lastStep = liveTwoTurnSteps.length - 1
    const [step, setStep] = useState(0)
    const [playing, setPlaying] = useState(true)

    useEffect(() => {
        if (!playing) return
        if (step >= lastStep) {
            setPlaying(false)
            return
        }
        const timer = setTimeout(() => setStep((current) => Math.min(current + 1, lastStep)), STEP_INTERVAL_MS)
        return () => clearTimeout(timer)
    }, [playing, step, lastStep])

    const { caption, messages } = liveTwoTurnSteps[step]
    return (
        <div style={{ width: "100%", maxWidth: 560, paddingTop: 12 }}>
            <div className="sticky top-0 z-10 mb-2 flex flex-wrap items-center gap-1.5 bg-(--vscode-sideBar-background) px-4 py-2 text-xs">
                <span className="font-medium">{AGGRESSIVE_RENDERING_LABELS[level]}</span>
                <span className="text-description" data-testid="live-step-caption">
                    · Step {step + 1}/{lastStep + 1}: {caption}
                </span>
                <div className="flex w-full gap-1.5 pt-1">
                    <button className={controlButton} onClick={() => setPlaying((current) => !current)} type="button">
                        {playing ? "Pause" : "Play"}
                    </button>
                    <button
                        className={controlButton}
                        disabled={step === 0}
                        onClick={() => {
                            setPlaying(false)
                            setStep((current) => Math.max(current - 1, 0))
                        }}
                        type="button">
                        Back
                    </button>
                    <button
                        className={controlButton}
                        disabled={step === lastStep}
                        onClick={() => {
                            setPlaying(false)
                            setStep((current) => Math.min(current + 1, lastStep))
                        }}
                        type="button">
                        Next
                    </button>
                    <button
                        className={controlButton}
                        onClick={() => {
                            setStep(0)
                            setPlaying(true)
                        }}
                        type="button">
                        Replay
                    </button>
                    <button
                        className={controlButton}
                        disabled={step === lastStep}
                        onClick={() => {
                            setPlaying(false)
                            setStep(lastStep)
                        }}
                        type="button">
                        End
                    </button>
                </div>
            </div>
            <ConversationRows level={level} messages={messages} />
        </div>
    )
}

const meta = {
    title: "Chat/Activity Folding",
    component: LiveFoldingFixture,
    parameters: { layout: "fullscreen" },
    argTypes: { level: { table: { disable: true } } },
    args: { level: "none" },
} satisfies Meta<typeof LiveFoldingFixture>

export default meta
type Story = StoryObj<typeof meta>

/** The same production pipeline at three independent, fixed levels. */
export const Standard: Story = { name: "1 · Standard (no folding)", args: { level: "none" } }
export const RequestRounds: Story = { name: "2 · Fold activity within each request round", args: { level: "round" } }
export const MessageSegments: Story = { name: "3 · Fold activity between messages", args: { level: "message_segment" } }
export const WholeTurn: Story = { name: "4 · Fold the whole turn into one block", args: { level: "user_turn" } }

function capability(ts: number, kind: LoadCapabilityKind, name: string, status: LoadCapabilityStatus = "completed"): UiMessage {
    return {
        ts,
        type: "say",
        say: "tool",
        partial: status === "loading",
        text: JSON.stringify({
            tool: "loadCapability",
            kind,
            name,
            status,
            error: status === "failed" ? "Skill unavailable" : undefined,
        }),
    }
}

const capabilityTranscript: UiMessage[] = [
    userTask(1, "Load skills and workflows, then check the page."),
    finishedRequest(2),
    capability(3, "skill", "review"),
    capability(4, "skill", "review", "failed"),
    capability(5, "skill", "audit"),
    capability(6, "skill", "review"),
    capability(7, "workflow", "publish"),
    capability(8, "workflow", "publish"),
    capability(9, "workflow", "triage"),
    finishedRequest(10),
    { ts: 11, type: "say", say: "browser_action_launch", text: "https://example.test/" },
    { ts: 12, type: "say", say: "browser_action_result", text: JSON.stringify({ currentUrl: "https://example.test/" }) },
    { ts: 13, type: "say", say: "browser_action", text: JSON.stringify({ action: "close" }) },
    completion(14, "Page checked."),
    userFeedback(15, "Load only the review skill."),
    finishedRequest(16),
    capability(17, "skill", "review"),
    completion(18, "Review instructions loaded."),
]

function CapabilitySummaryFixture() {
    const [language, setLanguage] = useState<"en" | "zh-CN">("zh-CN")
    return (
        <UiLanguageProvider language={language}>
            <button onClick={() => setLanguage((current) => (current === "zh-CN" ? "en" : "zh-CN"))} type="button">
                Switch language
            </button>
            <ConversationRows level="user_turn" messages={capabilityTranscript} />
        </UiLanguageProvider>
    )
}

export const CapabilitySummary: Story = {
    render: () => <CapabilitySummaryFixture />,
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const failed = canvas.getByRole("button", { name: /2 个技能（4 次调用，1 次失败）/ })
        await expect(failed).toHaveTextContent("2 个工作流")
        await expect(failed).toHaveTextContent("2 次浏览器操作")
        await expect(failed).not.toHaveTextContent("其他操作")
        await expect(canvas.getByRole("button", { name: /1 个技能（1 次调用）/ })).toBeVisible()
        await userEvent.click(failed)
        await expect(canvas.getByText("Skill unavailable", { exact: true })).toBeVisible()
        await userEvent.click(canvas.getByRole("button", { name: "Switch language" }))
        const english = canvas.getByRole("button", { name: /2 skills \(4 calls, 1 failed\)/ })
        await expect(english).toHaveAttribute("aria-expanded", "true")
        await expect(english).toHaveTextContent("2 workflows")
        await expect(english).toHaveTextContent("2 browser actions")
        await expect(canvas.getByRole("button", { name: /1 skill \(1 call\)/ })).toBeVisible()
        await userEvent.click(canvas.getByRole("button", { name: "Switch language" }))
        await expect(failed).toHaveAttribute("aria-expanded", "true")
        await userEvent.click(failed)
        await expect(canvas.getByText("Skill unavailable", { exact: true })).not.toBeInTheDocument()
    },
}

const todoTranscript: UiMessage[] = [
    userTask(1, "Revise the checklist."),
    finishedRequest(2),
    {
        ts: 3,
        type: "say",
        say: "tool",
        text: JSON.stringify({ tool: "focusChainChanged", path: "# Review\n- [ ] Inspect files", content: "Add inspection" }),
    },
    completion(4, "Inspection added."),
    userFeedback(5, "Include testing."),
    finishedRequest(6),
    {
        ts: 7,
        type: "ask",
        ask: "change_todo_list",
        text: JSON.stringify({ plan: "# Review\n[+] - [ ] Run checks\n[-] - [ ] Publish", reason: "Add checks" }),
    },
    completion(8, "Checks added."),
    userFeedback(9, "Review one more change."),
    finishedRequest(10),
    {
        ts: 11,
        type: "ask",
        ask: "change_todo_list",
        text: JSON.stringify({ plan: "# Review\n- [ ] Review results", reason: "Review checks" }),
    },
]

export const TodoChanges: Story = {
    render: () => (
        <UiLanguageProvider language="zh-CN">
            <ConversationRows level="user_turn" messages={todoTranscript} />
        </UiLanguageProvider>
    ),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const summaries = canvas.getAllByRole("button", { name: /1 次待办变更/ })
        await expect(summaries).toHaveLength(2)
        for (const summary of summaries) {
            await expect(summary).not.toHaveTextContent("其他操作")
            await userEvent.click(summary)
        }
        await expect(canvas.getByText("已自动批准")).toBeVisible()
        await userEvent.click(canvas.getByText("Add inspection"))
        await expect(canvas.getByText("Inspect files")).toBeVisible()
        await userEvent.click(canvas.getByText("Add checks"))
        await expect(canvas.getByText("Run checks")).toBeVisible()
        await expect(canvas.getByText("Publish")).toBeVisible()
        await expect(canvas.getByText("Review checks")).toBeVisible()
    },
}
