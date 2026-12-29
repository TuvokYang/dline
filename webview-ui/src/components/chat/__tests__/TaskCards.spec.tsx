import type { TaskViewState, UiMessage } from "@shared/ExtensionMessage"
import { ModelInfo } from "@shared/proto/dline/models"
import { ApiProfile } from "@shared/proto/dline/profile"
import { DispatchInteractionRequest } from "@shared/proto/dline/task"
import { convertClineMessageToProto, convertProtoToClineMessage } from "@shared/proto-conversions/cline-message"
import type { UiLanguage } from "@shared/UiLanguage"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useState } from "react"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { InteractionHost } from "@/task-interaction/InteractionHost"
import type { DispatchInteraction } from "@/task-interaction/types"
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

const save = vi.hoisted(() => vi.fn())
vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({
        clineMessages: [],
        onRelinquishControl: () => () => {},
        mode: "act",
        taskViewState: { taskId: "parent" },
        apiConfiguration: { actModeProfileId: "act-only", planModeProfileId: "default" },
    }),
}))
vi.mock("@/components/settings/utils/settingsHandlers", () => ({ updateTaskSettings: save }))
vi.mock("@/components/settings/providers/useApiProfiles", () => ({
    useApiProfiles: () => ({ loaded: true, profiles }),
}))
vi.mock("@/components/settings/providers/useProviderModelOptions", () => ({
    useProviderModelOptions: () => ({
        models: { alternate, budget },
        options: [alternate, budget],
        defaultModelId: "base",
        modelRefresh: { refreshing: false, onRefresh: vi.fn() },
    }),
}))
vi.mock("@/hooks/useWorkspaceDisplayPath", () => ({ useWorkspaceDisplayPath: () => (path: string) => path }))

const alternate = ModelInfo.create({
    id: "alternate",
    capabilities: { supportsReasoning: true, thinking: { supported: true, mode: "effort", effortLevels: ["low", "high"] } },
})
const budget = ModelInfo.create({
    id: "budget",
    capabilities: { supportsReasoning: true, thinking: { supported: true, mode: "budget", maxBudget: 8192, canDisable: true } },
})
const profiles = [
    ApiProfile.create({ id: "default", name: "Plan default", provider: "openai", enabled: true, usedFor: ["plan"] }),
    ApiProfile.create({ id: "act-only", name: "Act only", enabled: true, usedFor: ["act"] }),
    ApiProfile.create({ id: "disabled", name: "Disabled", enabled: false, usedFor: ["plan"] }),
    ApiProfile.create({
        id: "child",
        name: "Review",
        enabled: true,
        usedFor: ["plan"],
        modelId: "base",
        provider: "openai",
        openai: { serviceTierEnabled: true },
    }),
    ApiProfile.create({
        id: "limited",
        name: "Limited",
        provider: "gemini",
        enabled: true,
        usedFor: ["plan"],
        modelId: budget.id,
        modelInfo: budget,
        gemini: { reasoning: { enableThinking: true, thinkingBudget: 4096 } },
    }),
]

beforeAll(() => {
    HTMLElement.prototype.scrollIntoView ??= vi.fn()
    HTMLElement.prototype.hasPointerCapture ??= () => false
})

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

function approval(dispatch: DispatchInteraction, language: UiLanguage = "en", opening = "opening", messages = [peer]) {
    const state: TaskViewState = {
        ...view,
        taskInstanceId: opening,
        activeInteraction: view.activeInteraction && {
            ...view.activeInteraction,
            anchorVerified: true,
            presentationText: peer.text,
        },
        footer: {
            actions: (["approve", "reject"] as const).map((type) => ({
                type,
                label: type,
                enabled: true,
                appearance: type === "approve" ? "primary" : "danger",
                dispatchTarget: "interaction",
                payloadPolicy: "draft",
            })),
        },
    }
    return (
        <UiLanguageProvider language={language}>
            <InteractionHost
                dispatch={dispatch}
                draft={{ text: "User note", images: [], files: [] }}
                messages={messages}
                renderApprovalCard={(row) => <Transcript pending row={row} />}
                showTimeline={false}
                view={state}
            />
        </UiLanguageProvider>
    )
}

async function selectOption(control: string, option: RegExp) {
    const trigger = screen.getByRole("combobox", { name: control })
    fireEvent.click(trigger)
    const item = await screen.findByRole("option", { name: option })
    expect(screen.queryByRole("option", { name: /Act only|Disabled/ })).toBeNull()
    expect(item).toBeInTheDocument()
    if (control === "Task model") fireEvent.click(item)
    else fireEvent.keyDown(item, { key: "Enter" })
    await waitFor(() => expect(item).not.toBeInTheDocument())
}

describe("independent tasks in the parent transcript", () => {
    it("submits a mode-scoped choice separately from feedback and retains it after refusal and language changes", async () => {
        const dispatch = vi.fn<DispatchInteraction>().mockResolvedValue({ accepted: false, result: "invalid_spawn_choice" })
        const mounted = render(approval(dispatch))
        expect(screen.getByRole("combobox", { name: "Independent task Profile" })).toHaveTextContent("Plan default")
        await selectOption("Independent task Profile", /Review/)
        await selectOption("Task model", /^alternate$/)
        await waitFor(() => expect(screen.getByRole("combobox", { name: "Task model" })).toHaveTextContent("alternate"))
        await selectOption("Task thinking override", /^High$/)
        const tier = screen.getByRole("button", { name: "Task service tier" })
        fireEvent.click(tier)
        fireEvent.click(await screen.findByRole("option", { name: "Priority" }))
        await waitFor(() => expect(tier).toHaveAttribute("data-service-tier-label", "Priority"))
        mounted.rerender(approval(dispatch, "zh-CN"))
        const profile = screen.getByRole("combobox", { name: "独立任务 Profile" })
        expect(profile).toHaveTextContent("Review")
        expect(screen.getByRole("combobox", { name: "任务模型" })).toHaveTextContent("alternate")
        expect(screen.getByRole("button", { name: "任务服务等级" })).toHaveAttribute("data-service-tier-label", "优先")
        expect(
            screen.getByTestId("new-task-mode").compareDocumentPosition(profile) & Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy()
        expect(profile.compareDocumentPosition(screen.getByText(task)) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        fireEvent.click(screen.getByRole("button", { name: "批准" }))
        expect(await screen.findByRole("alert")).toBeVisible()
        expect(dispatch.mock.calls[0][0].spawnChoice).toMatchObject({ modelId: "alternate", serviceTier: "priority" })
        const wire = DispatchInteractionRequest.encode(dispatch.mock.calls[0][0]).finish()
        const sent = DispatchInteractionRequest.decode(wire)
        expect(sent.spawnChoice).toEqual({ profileId: "child", modelId: "alternate", effort: "high", serviceTier: "priority" })
        expect(sent.draft).toMatchObject({ text: "User note", files: [], images: [] })
        expect(sent.selection).toBeUndefined()
        mounted.rerender(approval(dispatch))
        expect(screen.getByRole("combobox", { name: "Task thinking override" })).toHaveTextContent("High")
        expect(save).not.toHaveBeenCalled()
        fireEvent.click(screen.getByRole("button", { name: "Reject" }))
        await waitFor(() => expect(dispatch).toHaveBeenCalledTimes(2))
        expect(dispatch.mock.calls[1][0].spawnChoice).toBeUndefined()
        mounted.rerender(approval(dispatch, "en", "next-opening"))
        expect(screen.getByRole("combobox", { name: "Independent task Profile" })).toHaveTextContent("Plan default")
    })

    it("clears incompatible options on Profile change, blocks invalid budgets and submits zero", async () => {
        const dispatch = vi.fn<DispatchInteraction>().mockResolvedValue({ accepted: true, result: "accepted" })
        render(approval(dispatch))
        await selectOption("Independent task Profile", /Review/)
        const model = screen.getByRole("combobox", { name: "Task model" })
        fireEvent.keyDown(model, { key: "Enter" })
        const search = await screen.findByRole("combobox", { name: "Model ID" })
        fireEvent.change(search, { target: { value: "alternate" } })
        fireEvent.keyDown(search, { key: "Enter" })
        await waitFor(() => expect(search).not.toBeInTheDocument())
        expect(model).toHaveTextContent("alternate")
        await selectOption("Task thinking override", /^Low$/)
        await selectOption("Independent task Profile", /Limited/)
        expect(screen.queryByRole("button", { name: "Task service tier" })).toBeNull()
        const input = await screen.findByRole("spinbutton")
        const approve = screen.getByRole("button", { name: "Approve" })
        fireEvent.change(input, { target: { value: "8200" } })
        expect(approve).toHaveAttribute("aria-disabled", "true")
        expect(screen.getByRole("button", { name: "Reject" })).toHaveAttribute("aria-disabled", "false")
        fireEvent.change(input, { target: { value: "0" } })
        fireEvent.click(approve)
        await waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
        expect(dispatch.mock.calls[0][0].spawnChoice).toEqual({ profileId: "limited", budgetTokens: 0 })
    })

    it("keeps an off-page verified approval editable and commits a selected zero budget even without a blur", async () => {
        const dispatch = vi.fn<DispatchInteraction>().mockResolvedValue({ accepted: true, result: "accepted" })
        const mounted = render(approval(dispatch, "en", "opening", []))
        await selectOption("Independent task Profile", /Review/)
        await selectOption("Task model", /^budget$/)
        await selectOption("Task thinking override", /^Budget$/)
        expect(screen.getByRole("spinbutton")).toHaveValue(0)
        mounted.rerender(approval(dispatch))
        fireEvent.click(screen.getByRole("button", { name: "Approve" }))
        await waitFor(() => expect(dispatch).toHaveBeenCalledOnce())
        expect(dispatch.mock.calls[0][0].spawnChoice).toEqual({ profileId: "child", modelId: "budget", budgetTokens: 0 })
    })

    it("reopens the approved selection read-only without consulting the current binding", () => {
        const approved = { name: "Old name", model: "old-model", level: "xhigh", tier: "priority" }
        const text = JSON.stringify({ task, context, mode: "plan", approved })
        const restored = convertProtoToClineMessage(convertClineMessageToProto({ ...peer, text }))
        render(<Transcript row={restored} />)
        const toggle = screen.getByRole("button", { name: /Old name/ })
        expect(toggle).toHaveAttribute("aria-expanded", "false")
        fireEvent.click(toggle)
        expect(screen.getByText("old-model")).toBeVisible()
        expect(screen.getByText("Xhigh")).toBeVisible()
        expect(screen.getByText("Priority")).toBeVisible()
        expect(screen.queryByRole("combobox")).toBeNull()
    })

    it("does not present a malformed stored approval as an accepted configuration", () => {
        const text = JSON.stringify({ task, context, mode: "plan", approved: "false" })
        const restored = convertProtoToClineMessage(convertClineMessageToProto({ ...peer, text }))
        render(<Transcript row={restored} />)
        expect(screen.queryByText("Approved")).toBeNull()
        expect(screen.getByRole("button", { name: new RegExp(task) })).toBeVisible()
    })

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
