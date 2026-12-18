import { BUILTIN_INPUT_SEMANTICS } from "@shared/input-semantics/catalog"
import { act, fireEvent, render, screen, within } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { useChatState } from "../chat-view/hooks/useChatState"
import { InputQueuePanel, type InputQueuePanelEntry } from "../input/InputQueuePanel"
import { captureComposerSend } from "../input/semantic-composer/send-draft"
import type { InputQueueDraft, InputQueueMutationOutcome } from "../input/useInputQueue"
import { useQueueSubmission } from "../input/useQueueSubmission"

vi.mock("@/components/chat/UserInputMarkdownBody", () => ({
    UserInputMarkdownBody: ({ markdown }: { markdown: string }) => <span>{markdown}</span>,
}))
vi.mock("@/config/platform.config", () => ({ PLATFORM_CONFIG: { type: 0 }, PlatformType: { VSCODE: 0 } }))

const catalog = { revision: 1, descriptors: BUILTIN_INPUT_SEMANTICS }
const noop = () => {}

function fixture() {
    const calls: { draft: InputQueueDraft; resolve: (outcome: InputQueueMutationOutcome) => void }[] = []
    const enqueue = (draft: InputQueueDraft) =>
        new Promise<InputQueueMutationOutcome>((resolve) => calls.push({ draft, resolve }))
    function Surface({ owner, entries }: { owner: string; entries: InputQueuePanelEntry[] }) {
        const chat = useChatState([], owner)
        const { composer } = chat
        const queue = useQueueSubmission({ owner, chat, entries, enqueue, catalog, follow: noop })
        const send = (mode: "queued" | "steering") => {
            const capture = captureComposerSend(composer.state.segments, { catalog, documentId: composer.documentId })
            if (!capture.ok) throw new Error("Cannot capture test input")
            void queue.submit(capture.draft, mode)
        }
        return (
            <UiLanguageProvider language="zh-CN">
                <input onChange={(event) => composer.setText(event.target.value)} value={composer.flatText} />
                <button onClick={() => send("steering")} type="button">
                    Steer
                </button>
                <button onClick={() => send("queued")} type="button">
                    Queue
                </button>
                <button onClick={() => composer.engine.undo()} type="button">
                    Undo
                </button>
                <output>{composer.sendRefusal}</output>
                <InputQueuePanel
                    entries={queue.rows}
                    onCancelEdit={noop}
                    onEdit={noop}
                    onRemove={noop}
                    onReorder={noop}
                    onSetPaused={noop}
                    onToggleMode={noop}
                />
            </UiLanguageProvider>
        )
    }
    const { rerender } = render(<Surface entries={[]} owner="one" />)
    const input = screen.getByRole("textbox")
    const change = (value: string) => fireEvent.change(input, { target: { value } })
    const send = (value: string, action = "Steer") => {
        change(value)
        fireEvent.click(screen.getByRole("button", { name: action }))
        expect(input).toHaveValue("")
    }
    return {
        input,
        send,
        change,
        calls,
        patch: (entries: InputQueuePanelEntry[], owner = "one") => rerender(<Surface entries={entries} owner={owner} />),
        settle: (index: number, accepted: boolean, result: string) => act(async () => calls[index].resolve({ accepted, result })),
    }
}

it("shows each identical submission once and locks only the unconfirmed entries even after a state patch", async () => {
    const { send, calls, patch, settle } = fixture()
    send("Review")
    const toggle = screen.getByTestId("input-queue-toggle")
    expect(toggle).toHaveTextContent("同步中")
    send("Review", "Queue")
    fireEvent.click(toggle)
    const [first, second] = screen.getAllByRole("option")
    expect(first).toHaveAttribute("aria-selected", "true")
    expect(second).toHaveAttribute("aria-selected", "false")
    expect(first).toHaveAttribute("draggable", "false")
    expect(within(first).queryAllByRole("button")).toHaveLength(0)
    expect(calls[0].draft.semanticInput?.documentId).not.toBe(calls[1].draft.semanticInput?.documentId)
    patch([{ ...calls[0].draft, mode: "steering", id: "saved" }])
    expect(screen.getAllByRole("option")).toHaveLength(2)
    expect(screen.getByTestId("input-queue-pause-saved")).toBeDisabled()
    await settle(0, true, "saved")
    expect(screen.getByTestId("input-queue-pause-saved")).toBeEnabled()
    expect(toggle).toHaveTextContent("同步中")
    await settle(1, false, "queue_full")
    expect(screen.getAllByRole("option")).toHaveLength(1)
    expect(toggle).not.toHaveTextContent("同步中")
    expect(screen.getByRole("textbox")).toHaveValue("Review")
    expect(screen.getByText("queue_full")).toBeVisible()
})

it("does not restore a confirmed input when the RPC reply is lost", async () => {
    const { send, patch, calls, settle, input } = fixture()
    send("Already stored")
    patch([{ ...calls[0].draft, mode: "steering", id: "stored" }])
    await settle(0, false, "transport_error")
    expect(input).toHaveValue("")
    fireEvent.click(screen.getByTestId("input-queue-toggle"))
    expect(screen.getByRole("option")).toHaveTextContent("Already stored")
    expect(screen.getByTestId("input-queue-edit-stored")).toBeEnabled()
})

it("recovers a refused draft only after the newer input leaves the composer", async () => {
    const { send, change, settle, input } = fixture()
    send("First")
    change("Second")
    await settle(0, false, "persist_failed")
    expect(screen.queryByTestId("input-queue-toggle")).toBeNull()
    expect(input).toHaveValue("Second")
    change("")
    expect(input).toHaveValue("First")
})

it("keeps successful sends undoable and never restores a late refusal into a different opening", async () => {
    const { send, settle, patch, input } = fixture()
    send("Undo this")
    await settle(0, true, "consumed")
    fireEvent.click(screen.getByRole("button", { name: "Undo" }))
    expect(input).toHaveValue("Undo this")
    send("Late")
    patch([], "two")
    await settle(1, false, "queue_full")
    expect(input).toHaveValue("")
    expect(screen.queryByTestId("input-queue-toggle")).toBeNull()
})
