import type { ExtensionState } from "@shared/ExtensionMessage"
import { convertClineMessageToProto } from "@shared/proto-conversions/cline-message"
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useEffect } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"

const subscriptions = vi.hoisted(() => ({
    state: undefined as undefined | { onResponse: (response: { stateJson?: string }) => void },
    partial: undefined as undefined | { onResponse: (message: ReturnType<typeof convertClineMessageToProto>) => void },
}))

vi.mock("../services/grpc-client", () => {
    const unsubscribe = () => {}
    const stream = (_request: unknown, _handlers: unknown) => unsubscribe
    return {
        StateServiceClient: {
            subscribeToState: vi.fn((_request: unknown, handlers: typeof subscriptions.state) => {
                subscriptions.state = handlers
                return unsubscribe
            }),
            getAvailableTerminalProfiles: vi.fn(async () => ({ profiles: [] })),
        },
        TaskServiceClient: {
            fetchMessage: vi.fn(async () => ({ messages: [], startIndex: 0 })),
            dispatchInteraction: vi.fn(async () => ({ accepted: true, result: "accepted" })),
        },
        UiServiceClient: {
            subscribeToMcpButtonClicked: vi.fn(stream),
            subscribeToHistoryButtonClicked: vi.fn(stream),
            subscribeToChatButtonClicked: vi.fn(stream),
            subscribeToSettingsButtonClicked: vi.fn(stream),
            subscribeToWorktreesButtonClicked: vi.fn(stream),
            subscribeToPartialMessage: vi.fn((_request: unknown, handlers: typeof subscriptions.partial) => {
                subscriptions.partial = handlers
                return unsubscribe
            }),
            subscribeToAccountButtonClicked: vi.fn(stream),
            subscribeToRelinquishControl: vi.fn(stream),
            initializeWebview: vi.fn(async () => undefined),
        },
        McpServiceClient: {
            subscribeToMcpServers: vi.fn(stream),
            subscribeToMcpMarketplaceCatalog: vi.fn(stream),
        },
        ModelsServiceClient: {
            subscribeToOpenRouterModels: vi.fn(stream),
            subscribeToLiteLlmModels: vi.fn(stream),
            refreshOpenRouterModelsRpc: vi.fn(async () => ({ models: {} })),
            refreshHicapModels: vi.fn(async () => ({ models: {} })),
            refreshLiteLlmModelsRpc: vi.fn(async () => ({ models: {} })),
            refreshVercelAiGatewayModelsRpc: vi.fn(async () => ({ models: {} })),
            refreshClineModelsRpc: vi.fn(async () => ({ models: {} })),
        },
    }
})

import { ChatRowContent } from "../components/chat/ChatRow"
import { useChatState } from "../components/chat/chat-view/hooks/useChatState"
import { ComposerActionButton } from "../components/chat/input/composer-action/ComposerActionButton"
import { TaskServiceClient } from "../services/grpc-client"
import { InteractionHost } from "../task-interaction/InteractionHost"
import { composerResumesTask } from "../task-interaction/task-actions"
import { buildInteractionRequest } from "../task-interaction/types"
import { composerShortcutLabels } from "../utils/chat-input-shortcut"
import { ExtensionStateContextProvider, useExtensionState } from "./ExtensionStateContext"

function CapabilitySetterProbe({
    observed,
}: {
    observed: Array<{
        global: ReturnType<typeof useExtensionState>["setGlobalClineRulesToggles"]
        task: ReturnType<typeof useExtensionState>["setTaskCapabilityToggles"]
    }>
}) {
    const { setGlobalClineRulesToggles, setTaskCapabilityToggles, stateRevision } = useExtensionState()
    observed.push({ global: setGlobalClineRulesToggles, task: setTaskCapabilityToggles })
    return <div data-testid="setter-state-revision">{stateRevision ?? 0}</div>
}

function MessageProbe() {
    const { clineMessages } = useExtensionState()
    return (
        <div>
            {clineMessages.map((message, index) => (
                <ChatRowContent
                    isExpanded={false}
                    isLast={index === clineMessages.length - 1}
                    key={message.ts}
                    message={message}
                    onSetQuote={vi.fn()}
                    onToggleExpand={vi.fn()}
                />
            ))}
        </div>
    )
}

function InteractionProbe({
    observedTaskIds,
    showTimeline = true,
}: {
    observedTaskIds: Array<string | undefined>
    showTimeline?: boolean
}) {
    const { clineMessages, currentTaskItem, taskViewState } = useExtensionState()
    const chatState = useChatState(clineMessages, currentTaskItem?.id)

    useEffect(() => {
        observedTaskIds.push(currentTaskItem?.id)
    }, [currentTaskItem?.id, observedTaskIds])

    return (
        <>
            <label>
                Interaction draft
                <input onChange={(event) => chatState.setInputValue(event.target.value)} value={chatState.inputValue} />
            </label>
            <div data-testid="active-task-id">{currentTaskItem?.id ?? "none"}</div>
            {taskViewState ? (
                <>
                    <InteractionHost
                        dispatch={TaskServiceClient.dispatchInteraction}
                        // Attachments are resource nodes of the composer draft now; a plain text probe has none.
                        draft={{ text: chatState.inputValue, images: [], files: [] }}
                        messages={clineMessages}
                        showTimeline={showTimeline}
                        view={taskViewState}
                    />
                    {/* Resume is the composer's action, sent with the input's Enter action as the chat view does. */}
                    <ComposerActionButton
                        onSend={() => {
                            const enterAction = taskViewState.input.enterAction
                            const request = enterAction
                                ? buildInteractionRequest(taskViewState, enterAction, {
                                      text: chatState.inputValue,
                                      images: [],
                                      files: [],
                                  })
                                : undefined
                            if (request) void TaskServiceClient.dispatchInteraction(request)
                        }}
                        shortcuts={composerShortcutLabels("enter")}
                        state={{
                            canSend: Boolean(taskViewState.input.enabled && taskViewState.input.enterAction),
                            submitKind: composerResumesTask(taskViewState) ? "resume" : "send",
                            canQueue: false,
                            canCancel: false,
                            hasContent: chatState.inputValue.length > 0,
                        }}
                    />
                </>
            ) : null}
        </>
    )
}

function outOfSyncInteractionState(revision: number, total = 1): ExtensionState {
    return {
        ...stateSnapshot({ revision, total }),
        taskViewState: {
            taskId: "task-1",
            taskInstanceId: "open-1",
            phase: "awaiting_approval",
            stateRevision: revision,
            activeInteraction: {
                taskId: "task-1",
                turnId: "turn-1",
                interactionId: "interaction-1",
                kind: "qna_response",
                status: "awaiting",
                stateRevision: revision,
                taskAsk: "qna_respond",
                presentationKind: "qna_response",
                askMessageTs: 100,
            },
            input: { enabled: true, acceptsText: true, acceptsImages: true, acceptsFiles: true, enterAction: "reply" },
            footer: { actions: [] },
        },
    } as ExtensionState
}

/**
 * Publish a newer extension state while keeping the interaction identity fixed.
 *
 * Stale states are dropped by revision, so a retry must carry a newer top-level
 * revision. The recovery fetch key is derived from the interaction identity, so
 * bumping that too would silently change the key and stop exercising the
 * hydrated/in-flight bookkeeping the test is about.
 */
function pinnedAnchorState(stateRevision: number, total = 1): ExtensionState {
    const base = outOfSyncInteractionState(stateRevision, total) as ExtensionState & {
        taskViewState: { activeInteraction: { stateRevision: number } }
    }
    return {
        ...base,
        taskViewState: {
            ...base.taskViewState,
            activeInteraction: { ...base.taskViewState.activeInteraction, stateRevision: 1 },
        },
    } as ExtensionState
}

function stateSnapshot(input: { revision: number; total: number; messageWindowRevision?: number }): ExtensionState {
    return {
        stateRevision: input.revision,
        version: "test",
        currentTaskItem: { id: "task-1", task: "Task", ts: 1 },
        taskTitleMessage: { ts: 1, type: "say", say: "task", text: "Task" },
        totalMessageCount: input.total,
        messageWindowRevision: input.messageWindowRevision,
        taskViewState: {
            taskId: "task-1",
            taskInstanceId: "open-1",
            phase: "idle",
            stateRevision: input.revision,
            input: { enabled: false, acceptsText: false, acceptsImages: false, acceptsFiles: false },
            footer: { actions: [] },
        },
        welcomeViewCompleted: true,
    } as ExtensionState
}

function resumeInteractionState(revision: number, total = 1): ExtensionState {
    return {
        ...stateSnapshot({ revision, total }),
        taskViewState: {
            taskId: "task-1",
            taskInstanceId: "open-1",
            phase: "paused",
            stateRevision: revision,
            activeInteraction: {
                taskId: "task-1",
                turnId: "turn-1",
                interactionId: "resume-1",
                kind: "resume",
                status: "awaiting",
                stateRevision: revision,
                taskAsk: "resume_task",
                presentationKind: "resume",
                askMessageTs: 100,
            },
            input: { enabled: true, acceptsText: true, acceptsImages: true, acceptsFiles: true, enterAction: "resume" },
            footer: {
                actions: [
                    {
                        type: "resume",
                        label: "Resume",
                        appearance: "primary",
                        enabled: true,
                        payloadPolicy: "draft",
                        dispatchTarget: "interaction",
                    },
                ],
            },
        },
    } as ExtensionState
}

function completionInteractionState(revision: number): ExtensionState {
    return {
        ...stateSnapshot({ revision, total: 1 }),
        taskViewState: {
            taskId: "task-1",
            taskInstanceId: "open-1",
            phase: "completed",
            stateRevision: revision,
            activeInteraction: {
                taskId: "task-1",
                turnId: "turn-1",
                interactionId: "completion-1",
                kind: "completion",
                status: "awaiting",
                stateRevision: revision,
                taskAsk: "completion_result",
                presentationKind: "completion",
                askMessageTs: 100,
            },
            input: { enabled: true, acceptsText: true, acceptsImages: true, acceptsFiles: true, enterAction: "reply" },
            footer: {
                actions: [
                    {
                        type: "start_new_task",
                        label: "Start New Task",
                        appearance: "primary",
                        enabled: true,
                        payloadPolicy: "draft",
                        dispatchTarget: "interaction",
                    },
                ],
            },
        },
    } as ExtensionState
}

describe("ExtensionStateContext persisted message reconciliation", () => {
    beforeEach(() => {
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockReset()
            .mockResolvedValue({ taskId: "task-1", taskInstanceId: "open-1", messages: [], startIndex: 0 })
        vi.mocked(TaskServiceClient.dispatchInteraction).mockReset().mockResolvedValue({ accepted: true, result: "accepted" })
        subscriptions.state = undefined
        subscriptions.partial = undefined
    })

    it("refreshes source metadata on an accepted window revision while retaining newer settled bodies", async () => {
        function SourceProjectionProbe() {
            const { clineMessages } = useExtensionState()
            return (
                <output data-testid="source-projection">
                    {JSON.stringify(clineMessages.map(({ ts, messageIndex, text }) => [ts, messageIndex, text]))}
                </output>
            )
        }
        const initial = [100, 200, 300, 400, 500].map((ts, messageIndex) =>
            convertClineMessageToProto({ ts, messageIndex, type: "say", say: "text", text: `live-${ts}` }),
        )
        const refreshed = [100, 300, 400, 500].map((ts, messageIndex) =>
            convertClineMessageToProto({ ts, messageIndex, type: "say", say: "text", text: `snapshot-${ts}` }),
        )
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: initial, startIndex: 0 })
            .mockResolvedValue({ taskId: "task-1", taskInstanceId: "open-1", messages: refreshed, startIndex: 0 })
        render(
            <ExtensionStateContextProvider>
                <SourceProjectionProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() =>
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 5, messageWindowRevision: 0 })),
            }),
        )
        await waitFor(() =>
            expect(JSON.parse(screen.getByTestId("source-projection").textContent ?? "[]")).toEqual([
                [100, 0, "live-100"],
                [200, 1, "live-200"],
                [300, 2, "live-300"],
                [400, 3, "live-400"],
                [500, 4, "live-500"],
            ]),
        )
        act(() =>
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 4, messageWindowRevision: 1 })),
            }),
        )
        await waitFor(() =>
            expect(JSON.parse(screen.getByTestId("source-projection").textContent ?? "[]")).toEqual([
                [100, 0, "live-100"],
                [300, 1, "live-300"],
                [400, 2, "live-400"],
                [500, 3, "live-500"],
            ]),
        )
    })

    it("keeps capability setter identities stable across extension state revisions", async () => {
        const observed: Array<{
            global: ReturnType<typeof useExtensionState>["setGlobalClineRulesToggles"]
            task: ReturnType<typeof useExtensionState>["setTaskCapabilityToggles"]
        }> = []
        render(
            <ExtensionStateContextProvider>
                <CapabilitySetterProbe observed={observed} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        const initialGlobal = observed.at(-1)?.global
        const initialTask = observed.at(-1)?.task

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 0 })) })
        })
        await waitFor(() => expect(screen.getByTestId("setter-state-revision")).toHaveTextContent("1"))
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 0 })) })
        })
        await waitFor(() => expect(screen.getByTestId("setter-state-revision")).toHaveTextContent("2"))

        expect(initialGlobal).toBeDefined()
        expect(initialTask).toBeDefined()
        expect(observed.every((entry) => entry.global === initialGlobal && entry.task === initialTask)).toBe(true)
    })

    it("applies a verified TaskView patch without waiting for the persisted message window", async () => {
        vi.mocked(TaskServiceClient.fetchMessage).mockReturnValue(new Promise(() => {}))
        const preparingState = {
            ...stateSnapshot({ revision: 1, total: 1 }),
            taskViewState: {
                taskId: "task-1",
                taskInstanceId: "open-1",
                phase: "paused",
                stateRevision: 1,
                input: { enabled: false, acceptsText: false, acceptsImages: false, acceptsFiles: false },
                footer: {
                    actions: [
                        {
                            type: "resume",
                            label: "Resume",
                            appearance: "primary",
                            enabled: false,
                            payloadPolicy: "draft",
                            dispatchTarget: "interaction",
                        },
                    ],
                },
            },
        } as ExtensionState
        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} showTimeline={false} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(preparingState) })
        })
        // The history task is still being prepared: both the composer and the
        // full-width footer button name Resume, and neither can take it yet.
        await waitFor(() => expect(screen.getByTestId("send-button")).toHaveAttribute("data-action", "unavailable"))
        expect(screen.getByTestId("send-button")).toHaveAccessibleName("Resume task")
        expect(screen.getByRole("button", { name: "Resume" })).toHaveAttribute("aria-disabled", "true")

        const completed = completionInteractionState(2)
        if (!completed.taskViewState?.activeInteraction) throw new Error("Expected active completion interaction")
        completed.taskViewState.activeInteraction.anchorVerified = true
        act(() => {
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify({
                    __dlineStatePatch: true,
                    stateRevision: 2,
                    taskViewState: completed.taskViewState,
                }),
            })
        })

        await waitFor(() =>
            expect(screen.getByRole("button", { name: "Start New Task" })).toHaveAttribute("aria-disabled", "false"),
        )
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledOnce()
    })

    it("dispatches anchored Resume without clearing the active task identity or draft", async () => {
        const resumeAsk = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "resume_task",
            text: "Resume task",
            interactionId: "resume-1",
        })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [resumeAsk],
            startIndex: 0,
        })
        const observedTaskIds: Array<string | undefined> = []
        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={observedTaskIds} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(resumeInteractionState(1)) })
        })
        await waitFor(() => expect(screen.getByTestId("active-task-id")).toHaveTextContent("task-1"))
        await waitFor(() => expect(screen.getByTestId("send-button")).toHaveAttribute("data-action", "resume"))
        fireEvent.change(screen.getByLabelText("Interaction draft"), { target: { value: "continue carefully" } })
        observedTaskIds.length = 0

        fireEvent.click(screen.getByTestId("send-button"))
        await waitFor(() => expect(TaskServiceClient.dispatchInteraction).toHaveBeenCalledOnce())
        await waitFor(() => expect(screen.getByTestId("active-task-id")).toHaveTextContent("task-1"))

        expect(TaskServiceClient.dispatchInteraction).toHaveBeenCalledWith(
            expect.objectContaining({
                taskId: "task-1",
                turnId: "turn-1",
                interactionId: "resume-1",
                actionId: "resume",
                stateRevision: 1,
                draft: { text: "continue carefully", images: [], files: [] },
            }),
        )
        expect(screen.getByLabelText("Interaction draft")).toHaveValue("continue carefully")
        expect(observedTaskIds).not.toContain(undefined)
    })

    it("retries an ordinary history window when the first response is empty despite a positive total", async () => {
        const persisted = convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "persisted history" })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [], startIndex: 0, totalCount: 2 })
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [persisted],
                startIndex: 1,
                totalCount: 2,
            })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })

        await waitFor(() => expect(screen.getByText("persisted history")).toBeVisible())
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2)
    })

    it("retries a Resume history window when consecutive responses are empty despite a positive total", async () => {
        const url = "http://127.0.0.1:1851/mock/web-fetch/page"
        const errorMessage = "E2E Web Fetch blocked by PreToolUse hook"
        const failedWebFetch = convertClineMessageToProto({
            ts: 90,
            type: "say",
            say: "tool",
            text: JSON.stringify({
                tool: "webFetch",
                path: url,
                content: `Web fetch failed: ${errorMessage}`,
                operationIsLocatedInWorkspace: false,
                webFetch: {
                    schemaVersion: 1,
                    status: "failed",
                    url,
                    prompt: "This fetch must be blocked before provider execution",
                    error: errorMessage,
                },
            }),
        })
        const resumeAsk = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "resume_task",
            text: "",
            interactionId: "resume-1",
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [], startIndex: 0, totalCount: 2 })
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [], startIndex: 0, totalCount: 2 })
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [failedWebFetch, resumeAsk],
                startIndex: 0,
                totalCount: 2,
            })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(resumeInteractionState(1, 2)) })
        })

        await waitFor(() => expect(screen.getByTestId("web-fetch-card")).toBeVisible())
        expect(screen.queryByTestId("web-fetch-results")).not.toBeInTheDocument()
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(3)
    })

    it("retries an ordinary history window after the first fetch throws", async () => {
        const persisted = convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "recovered history" })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockRejectedValueOnce(new Error("transient fetch failure"))
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [persisted],
                startIndex: 0,
                totalCount: 1,
            })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })

        await waitFor(() => expect(screen.getByText("recovered history")).toBeVisible())
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2)
    })

    it("automatically refetches a missing exact anchor without clearing the draft", async () => {
        const ask = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "qna_respond",
            text: "Question",
            interactionId: "interaction-1",
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [], startIndex: 0 })
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [ask], startIndex: 0 })
        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(outOfSyncInteractionState(1)) })
        })
        fireEvent.change(screen.getByLabelText("Interaction draft"), { target: { value: "keep unsent draft" } })

        await waitFor(() => expect(screen.getByText("Question")).toBeVisible())
        expect(screen.getByLabelText("Interaction draft")).toHaveValue("keep unsent draft")
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2)
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledWith({
            taskId: "task-1",
            taskInstanceId: "open-1",
            referenceIndex: -1,
            count: 200,
        })
    })

    it("still recovers a missing anchor row the backend has already verified", async () => {
        // `anchorVerified` means the backend holds the row, so the footer may
        // dispatch; it does not mean this window loaded it. Treating it as loaded
        // skipped recovery and left an answered question off screen.
        const earlier = convertClineMessageToProto({ ts: 50, type: "say", say: "text", text: "earlier row" })
        const ask = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "qna_respond",
            text: "Question",
            interactionId: "interaction-1",
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [earlier], startIndex: 0 })
            .mockResolvedValue({ taskId: "task-1", taskInstanceId: "open-1", messages: [earlier, ask], startIndex: 0 })
        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        // The window is already loaded when the verified interaction arrives,
        // so only the anchor recovery can bring its row in.
        const loaded = outOfSyncInteractionState(1)
        if (!loaded.taskViewState) throw new Error("Expected a task view")
        loaded.taskViewState.activeInteraction = undefined
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(loaded) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledOnce())
        await waitFor(() => expect(screen.getByText("earlier row")).toBeInTheDocument())

        const verified = outOfSyncInteractionState(2)
        if (!verified.taskViewState?.activeInteraction) throw new Error("Expected an active interaction")
        verified.taskViewState.activeInteraction.anchorVerified = true
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(verified) })
        })

        await waitFor(() => expect(screen.getByText("Question")).toBeVisible())
    })

    it("walks backward through persisted windows until it finds an older interaction anchor", async () => {
        const tail = Array.from({ length: 200 }, (_, index) =>
            convertClineMessageToProto({
                ts: 200 + index,
                type: "say",
                say: "text",
                text: index === 199 ? "Latest message" : `Tail message ${index + 1}`,
            }),
        )
        const ask = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "qna_respond",
            text: "Older question",
            interactionId: "interaction-1",
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: tail, startIndex: 1, totalCount: 201 })
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [ask],
                startIndex: 0,
                totalCount: 201,
            })
        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(outOfSyncInteractionState(1, 201)) })
        })

        await waitFor(() => expect(screen.getByText("Older question")).toBeVisible())
        expect(TaskServiceClient.fetchMessage).toHaveBeenNthCalledWith(1, {
            taskId: "task-1",
            taskInstanceId: "open-1",
            referenceIndex: -1,
            count: 200,
        })
        expect(TaskServiceClient.fetchMessage).toHaveBeenNthCalledWith(2, {
            taskId: "task-1",
            taskInstanceId: "open-1",
            referenceIndex: 0,
            count: 200,
        })
    })

    it("keeps the latest history rows when the interaction anchor is not in any persisted page", async () => {
        // A history opened without a runtime snapshot projects a synthetic resume
        // interaction whose anchor row is never paged. Walking back for it must
        // not cost the window the latest rows the history actually holds.
        const history = [
            convertClineMessageToProto({ ts: 1, type: "say", say: "task", text: "Task" }),
            ...Array.from({ length: 400 }, (_, index) =>
                convertClineMessageToProto({ ts: 1_000 + index, type: "say", say: "text", text: `History ${index + 1}` }),
            ),
        ]
        vi.mocked(TaskServiceClient.fetchMessage).mockImplementation(async (request) => {
            const count = Number(request.count ?? 0)
            const referenceIndex = Number(request.referenceIndex ?? -1)
            const startIndex =
                referenceIndex === -1 ? Math.max(0, history.length - count) : Math.min(referenceIndex, history.length)
            return {
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: history.slice(startIndex, startIndex + count),
                startIndex,
                totalCount: history.length,
            }
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(resumeInteractionState(1, history.length)) })
        })

        await waitFor(() => expect(screen.getByText("History 400")).toBeInTheDocument())
        // Let any bounded anchor walk-back and its retries settle.
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        expect(screen.getByText("History 400")).toBeInTheDocument()
    })

    it("loads only the latest page when the backend marks the interaction anchor synthetic", async () => {
        // Walking back for an anchor no page holds read every page of a long
        // history, several times over, before the user could browse it.
        const history = Array.from({ length: 1_001 }, (_, index) =>
            convertClineMessageToProto({ ts: 1_000 + index, type: "say", say: "text", text: `History ${index + 1}` }),
        )
        vi.mocked(TaskServiceClient.fetchMessage).mockImplementation(async (request) => {
            const count = Number(request.count ?? 0)
            const referenceIndex = Number(request.referenceIndex ?? -1)
            const startIndex =
                referenceIndex === -1 ? Math.max(0, history.length - count) : Math.min(referenceIndex, history.length)
            return {
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: history.slice(startIndex, startIndex + count),
                startIndex,
                totalCount: history.length,
            }
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        const synthetic = resumeInteractionState(1, history.length)
        if (!synthetic.taskViewState?.activeInteraction) throw new Error("Expected an active interaction")
        synthetic.taskViewState.activeInteraction.anchorVerified = true
        synthetic.taskViewState.activeInteraction.anchorSynthetic = true
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(synthetic) })
        })

        await waitFor(() => expect(screen.getByText("History 1001")).toBeInTheDocument())
        // Give a walk-back and its bounded retries time to show up if they ran.
        await new Promise((resolve) => setTimeout(resolve, 1_500))
        expect(vi.mocked(TaskServiceClient.fetchMessage).mock.calls.map(([request]) => request.referenceIndex)).toEqual([-1])
        expect(screen.queryByText("History 801")).not.toBeInTheDocument()
    })

    it("replaces the window when promotion renumbers the history it was read from", async () => {
        // A read-only display of a legacy history serves only its latest rows,
        // numbered from zero. Promotion imports the whole history, so the same
        // rows sit at other positions and the reply lands after all of them.
        // Paging forward by the old positions re-reads rows already held and
        // never reaches the reply.
        const row = (index: number) =>
            convertClineMessageToProto({ ts: 1_000 + index, type: "say", say: "text", text: `Row ${index}` })
        const imported = [
            ...Array.from({ length: 700 }, (_, index) => row(index)),
            convertClineMessageToProto({ ts: 9_000, type: "say", say: "text", text: "Continuation" }),
        ]
        const legacyWindow = imported.slice(450, 700)
        let source = legacyWindow
        vi.mocked(TaskServiceClient.fetchMessage).mockImplementation(async (request) => {
            const count = Number(request.count ?? 0)
            const referenceIndex = Number(request.referenceIndex ?? -1)
            const startIndex =
                referenceIndex === -1 ? Math.max(0, source.length - count) : Math.min(referenceIndex, source.length)
            return {
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: source.slice(startIndex, startIndex + count),
                startIndex,
                totalCount: source.length,
            }
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: legacyWindow.length })),
            })
        })
        await waitFor(() => expect(screen.getByText("Row 699")).toBeInTheDocument())

        source = imported
        act(() => {
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify({ ...stateSnapshot({ revision: 2, total: imported.length }), messageIndexSpace: 1 }),
            })
        })

        await waitFor(() => expect(screen.getByText("Continuation")).toBeInTheDocument())
        // The window is the runtime's latest page, not old rows merged by stale positions.
        expect(screen.getByText("Row 501")).toBeInTheDocument()
        expect(screen.queryByText("Row 500")).toBeNull()
    })

    it("does not let a stale completion say downgrade a realtime completion ask anchor", async () => {
        const staleSay = convertClineMessageToProto({
            ts: 100,
            type: "say",
            say: "completion_result",
            text: "Completed",
        })
        const completionAsk = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "completion_result",
            text: "Completed",
            interactionId: "completion-1",
        })
        let resolveStaleFetch:
            | ((value: { taskId: string; taskInstanceId: string; messages: [typeof staleSay]; startIndex: number }) => void)
            | undefined
        const staleFetch = new Promise<{
            taskId: string
            taskInstanceId: string
            messages: [typeof staleSay]
            startIndex: number
        }>((resolve) => {
            resolveStaleFetch = resolve
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockReturnValueOnce(staleFetch)
            .mockResolvedValue({ taskId: "task-1", taskInstanceId: "open-1", messages: [staleSay], startIndex: 0 })

        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(completionInteractionState(1)) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledOnce())

        act(() => {
            subscriptions.partial?.onResponse({ ...completionAsk, taskId: "task-1", taskInstanceId: "open-1" })
        })
        await waitFor(() => expect(screen.getByRole("button", { name: "Start New Task" })).toBeVisible())

        await act(async () => {
            resolveStaleFetch?.({ taskId: "task-1", taskInstanceId: "open-1", messages: [staleSay], startIndex: 0 })
            await staleFetch
        })

        // The stale response carries a say at the anchor timestamp, but the local
        // realtime ask wins reconciliation, so the committed window still holds
        // the anchor. Judging success there means no redundant walk-back is
        // issued; this assertion previously counted that spurious second fetch.
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(1))
        expect(screen.getByRole("button", { name: "Start New Task" })).toBeVisible()
    })

    it("renders partial user_feedback through ChatRow when the realtime event arrives normally", async () => {
        const feedback = convertClineMessageToProto({
            ts: 20,
            type: "say",
            say: "user_feedback",
            text: "streaming feedback",
            partial: true,
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledOnce())

        act(() => {
            subscriptions.partial?.onResponse({ ...feedback, taskId: "task-1", taskInstanceId: "open-1" })
        })

        await waitFor(() => expect(screen.getByText("streaming feedback")).toBeVisible())
        expect(screen.getAllByText("streaming feedback")).toHaveLength(1)
    })

    it("updates a finalized command row when its execution mode changes through the realtime stream", async () => {
        const foregroundCommand = convertClineMessageToProto({
            ts: 20,
            type: "say",
            say: "command",
            text: 'node -e "setTimeout(() => {}, 12000)"',
            partial: false,
            commandStatus: "running",
            commandExecutionMode: "foreground",
        })
        const backgroundCommand = convertClineMessageToProto({
            ts: 20,
            type: "say",
            say: "command",
            text: 'node -e "setTimeout(() => {}, 12000)"',
            partial: false,
            commandStatus: "running",
            commandExecutionMode: "background",
        })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValueOnce({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [foregroundCommand],
            startIndex: 0,
            totalCount: 1,
        })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(screen.getByTestId("command-execution-mode")).toHaveTextContent("Foreground"))

        act(() => {
            subscriptions.partial?.onResponse({
                ...backgroundCommand,
                taskId: "task-1",
                taskInstanceId: "open-1",
            })
        })

        await waitFor(() => expect(screen.getByTestId("command-execution-mode")).toHaveTextContent("Background"))
    })

    it("fetches the missing tail when persisted user_feedback increases the total but its stream event is lost", async () => {
        const initial = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        const feedback = convertClineMessageToProto({ ts: 20, type: "say", say: "user_feedback", text: "visible feedback" })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial], startIndex: 0 })
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial, feedback], startIndex: 0 })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 2 })) })
        })

        await waitFor(() => expect(screen.getByText("visible feedback")).toBeVisible())
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2)
        expect(screen.getAllByText("visible feedback")).toHaveLength(1)
        expect(subscriptions.partial).toBeDefined()
    })

    it("recovers a missed message even when a later realtime message is already present", async () => {
        const initial = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        const feedback = convertClineMessageToProto({ ts: 20, type: "say", say: "user_feedback", text: "missed feedback" })
        const later = convertClineMessageToProto({ ts: 30, type: "say", say: "text", text: "later response" })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial], startIndex: 0 })
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [initial, feedback, later],
                startIndex: 0,
            })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        act(() => {
            subscriptions.partial?.onResponse({ ...later, taskId: "task-1", taskInstanceId: "open-1" })
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 3 })) })
        })

        await waitFor(() => expect(screen.getByText("missed feedback")).toBeVisible())
        expect(screen.getAllByText("later response")).toHaveLength(1)
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2)
        expect(
            screen.getByText("missed feedback").compareDocumentPosition(screen.getByText("later response")) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy()
    })

    it("keeps catching up to the tail when the total grows while a tail fetch is still running", async () => {
        const initial = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        const toolResult = convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "tool result" })
        const finalReply = convertClineMessageToProto({ ts: 30, type: "say", say: "text", text: "final reply" })
        let releaseFirstCatchUp: (() => void) | undefined
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial], startIndex: 0 })
            .mockImplementationOnce(
                () =>
                    new Promise((resolve) => {
                        releaseFirstCatchUp = () =>
                            resolve({ taskId: "task-1", taskInstanceId: "open-1", messages: [toolResult], startIndex: 1 })
                    }),
            )
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [finalReply], startIndex: 2 })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        // The tail grows by one message whose stream event was lost, so the
        // window starts catching up.
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 2 })) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2))

        // More messages land before that catch-up answers, and then the task
        // waits for the user, so no later state change asks for them again.
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 3, total: 3 })) })
        })
        await act(async () => {
            releaseFirstCatchUp?.()
        })

        await waitFor(() => expect(screen.getByText("final reply")).toBeVisible())
        expect(screen.getAllByText("tool result")).toHaveLength(1)
        expect(
            screen.getByText("tool result").compareDocumentPosition(screen.getByText("final reply")) &
                Node.DOCUMENT_POSITION_FOLLOWING,
        ).toBeTruthy()
    })

    it("reaches the tail when the total grows while a compaction replacement is still in flight", async () => {
        const message = (ts: number, text: string) => convertClineMessageToProto({ ts, type: "say", say: "text", text })
        let backend = [message(10, "first"), message(20, "condensed away"), message(30, "also condensed")]
        let holdNextFetch = false
        let releaseHeldFetch: (() => void) | undefined
        // A fake backend that slices pages by request, answering from the
        // conversation as it was when the request arrived, like a slow response.
        vi.mocked(TaskServiceClient.fetchMessage).mockImplementation(async (request) => {
            const snapshot = backend
            const count = request.count || 200
            const startIndex = request.referenceIndex < 0 ? Math.max(0, snapshot.length - count) : request.referenceIndex
            const page = {
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: snapshot.slice(startIndex, startIndex + count),
                startIndex,
                totalCount: snapshot.length,
            }
            if (holdNextFetch) {
                holdNextFetch = false
                await new Promise<void>((resolve) => {
                    releaseHeldFetch = resolve
                })
            }
            return page
        })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 3 })) })
        })
        await waitFor(() => expect(screen.getByText("also condensed")).toBeVisible())
        const callsBeforeCompaction = vi.mocked(TaskServiceClient.fetchMessage).mock.calls.length

        // Compaction shrinks the conversation, so the window is refetched from the
        // latest page. That fetch is still in flight when the turn goes on.
        backend = [message(10, "first"), message(40, "summary")]
        holdNextFetch = true
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 2 })) })
        })
        await waitFor(() => expect(vi.mocked(TaskServiceClient.fetchMessage).mock.calls.length).toBe(callsBeforeCompaction + 1))
        backend = [message(10, "first"), message(40, "summary"), message(50, "tool result"), message(60, "final reply")]
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 3, total: 4 })) })
        })
        await act(async () => {
            releaseHeldFetch?.()
        })

        await waitFor(() => expect(screen.getByText("final reply")).toBeVisible())
        expect(screen.queryByText("condensed away")).toBeNull()
        expect(screen.getAllByText("summary")).toHaveLength(1)
    })

    it("replaces a stale realtime partial when durable state publishes a different tail at the same total", async () => {
        const initial = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        const stalePartial = convertClineMessageToProto({
            ts: 20,
            type: "say",
            say: "text",
            text: "stale partial",
            partial: true,
        })
        const durableReplacement = convertClineMessageToProto({
            ts: 30,
            type: "say",
            say: "text",
            text: "durable replacement",
            partial: false,
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial], startIndex: 0 })
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [initial, durableReplacement],
                startIndex: 0,
            })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        act(() => {
            subscriptions.partial?.onResponse({ ...stalePartial, taskId: "task-1", taskInstanceId: "open-1" })
        })
        await waitFor(() => expect(screen.getByText("stale partial")).toBeVisible())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 2 })) })
        })

        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(screen.getByText("durable replacement")).toBeVisible())
        expect(screen.queryByText("stale partial")).toBeNull()
    })

    it("reconciles a destructive same-count replacement while a durable-tail fetch is still running", async () => {
        const initial = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        const obsolete = convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "obsolete retry" })
        const recovered = convertClineMessageToProto({
            ts: 30,
            type: "say",
            say: "text",
            text: "recovered response",
            partial: true,
        })
        const activeRequest = convertClineMessageToProto({
            ts: 40,
            type: "say",
            say: "text",
            text: "active request",
        })
        type TailPage = {
            taskId: string
            taskInstanceId: string
            messages: [typeof initial, typeof obsolete, typeof recovered]
            startIndex: number
            totalCount: number
        }
        let resolveTailFetch: ((value: TailPage) => void) | undefined
        const tailFetch = new Promise<TailPage>((resolve) => {
            resolveTailFetch = resolve
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [initial, obsolete],
                startIndex: 0,
                totalCount: 2,
            })
            .mockReturnValueOnce(tailFetch as never)
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [initial, { ...recovered, partial: false }, activeRequest],
                startIndex: 0,
                totalCount: 3,
            })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByText("obsolete retry")).toBeVisible())

        act(() => {
            subscriptions.partial?.onResponse({ ...recovered, taskId: "task-1", taskInstanceId: "open-1" })
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 3 })) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2))

        act(() => {
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify(stateSnapshot({ revision: 3, total: 3, messageWindowRevision: 1 })),
            })
        })
        await act(async () => {
            resolveTailFetch?.({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [initial, obsolete, recovered],
                startIndex: 0,
                totalCount: 3,
            })
            await tailFetch
        })

        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(3))
        await waitFor(() => expect(screen.queryByText("obsolete retry")).toBeNull())
        expect(screen.getByText("recovered response")).toBeVisible()
        expect(screen.getByText("active request")).toBeVisible()
    })

    it("deduplicates a delayed partial event after the persisted tail has already been recovered", async () => {
        const initial = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        const feedback = convertClineMessageToProto({ ts: 20, type: "say", say: "user_feedback", text: "visible feedback" })
        const stalePartial = convertClineMessageToProto({
            ts: 20,
            type: "say",
            say: "user_feedback",
            text: "stale fragment",
            partial: true,
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial], startIndex: 0 })
            .mockResolvedValueOnce({ taskId: "task-1", taskInstanceId: "open-1", messages: [initial, feedback], startIndex: 0 })

        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 2, total: 2 })) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2))
        await waitFor(() => expect(screen.getByText("visible feedback")).toBeVisible())

        act(() => {
            subscriptions.partial?.onResponse({ ...stalePartial, taskId: "task-1", taskInstanceId: "open-1" })
        })

        await waitFor(() => expect(screen.getAllByText("visible feedback")).toHaveLength(1))
        expect(screen.queryByText("stale fragment")).toBeNull()
    })

    it("does not treat an anchor-bearing but disjoint response as a hydrated anchor", async () => {
        // The local window is the tail; the anchor sits far behind it, so the
        // walk-back response is dropped by the continuous-window contract even
        // though it literally contains the anchor. Judging success on the raw
        // response would record the anchor as hydrated while it is still
        // unusable, permanently suppressing later recoveries.
        const tail = convertClineMessageToProto({ ts: 900, type: "say", say: "text", text: "tail message" })
        const ask = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "qna_respond",
            text: "Question",
            interactionId: "interaction-1",
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-1",
                messages: [tail],
                startIndex: 400,
                totalCount: 401,
            })
            .mockResolvedValue({ taskId: "task-1", taskInstanceId: "open-1", messages: [ask], startIndex: 0, totalCount: 401 })

        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(1, 401)) })
        })

        // The tail arrives first, then recovery walks back and receives the
        // anchor in a window that cannot be joined to the local one.
        await waitFor(() =>
            expect(TaskServiceClient.fetchMessage).toHaveBeenNthCalledWith(2, {
                taskId: "task-1",
                taskInstanceId: "open-1",
                referenceIndex: 200,
                count: 200,
            }),
        )

        // Judging success on the raw response would stop here, because that
        // response does contain the anchor. Recovery must instead keep trying,
        // since the committed window still cannot resolve the anchor.
        await waitFor(() => expect(TaskServiceClient.fetchMessage.mock.calls.length).toBeGreaterThan(2))
        expect(screen.queryByText("Question")).toBeNull()
        expect(screen.queryByRole("alert")).toBeNull()
    })

    it("bounds disconnected anchor retries and recovers after a later state publication", async () => {
        vi.useFakeTimers()
        try {
            const tail = convertClineMessageToProto({ ts: 900, type: "say", say: "text", text: "tail message" })
            const ask = convertClineMessageToProto({
                ts: 100,
                type: "ask",
                ask: "qna_respond",
                text: "Question",
                interactionId: "interaction-1",
            })
            const page = { taskId: "task-1", taskInstanceId: "open-1" }
            vi.mocked(TaskServiceClient.fetchMessage)
                .mockResolvedValueOnce({ ...page, messages: [tail], startIndex: 400, totalCount: 401 })
                .mockResolvedValue({ ...page, messages: [ask], startIndex: 0, totalCount: 401 })

            render(
                <ExtensionStateContextProvider>
                    <InteractionProbe observedTaskIds={[]} />
                </ExtensionStateContextProvider>,
            )
            await act(async () => {
                subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(1, 401)) })
            })
            await act(async () => {
                await vi.advanceTimersByTimeAsync(1_200)
            })

            expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(5)
            expect(screen.queryByText("Question")).toBeNull()
            // A missing anchor is a window gap, not a fault the user must read about.
            expect(screen.queryByRole("alert")).toBeNull()
            await act(async () => {
                await vi.advanceTimersByTimeAsync(10_000)
            })
            expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(5)

            vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
                ...page,
                messages: [ask, tail],
                startIndex: 399,
                totalCount: 401,
            })
            await act(async () => {
                subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(2, 401)) })
            })
            expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(6)
            expect(screen.getByText("Question")).toBeVisible()
            expect(screen.queryByRole("alert")).toBeNull()
        } finally {
            vi.useRealTimers()
        }
    })

    it("retries a failed anchor recovery instead of suppressing it permanently", async () => {
        const ask = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "qna_respond",
            text: "Question",
            interactionId: "interaction-1",
        })
        // A failed attempt must not be recorded as a hydrated anchor, otherwise
        // the footer stays disabled for the rest of the task.
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockRejectedValueOnce(new Error("transient anchor fetch failure"))
            .mockResolvedValue({ taskId: "task-1", taskInstanceId: "open-1", messages: [ask], startIndex: 0, totalCount: 1 })

        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(1)) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(1))
        expect(screen.queryByText("Question")).toBeNull()

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(2)) })
        })

        await waitFor(() => expect(screen.getByText("Question")).toBeVisible())
    })

    it.each([
        "resolve",
        "reject",
    ] as const)("isolates a same-ID reopen without history metadata from a late page %s and old partial", async (settlement) => {
        const oldMessage = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "Old opening body" })
        const currentMessage = convertClineMessageToProto({ ts: 11, type: "say", say: "text", text: "Current opening body" })
        type Page = Awaited<ReturnType<typeof TaskServiceClient.fetchMessage>>
        let resolveOld!: (page: Page) => void
        let rejectOld!: (error: Error) => void
        const oldPage = new Promise<Page>((resolve, reject) => {
            resolveOld = resolve
            rejectOld = reject
        })
        vi.mocked(TaskServiceClient.fetchMessage)
            .mockReturnValueOnce(oldPage)
            .mockResolvedValueOnce({
                taskId: "task-1",
                taskInstanceId: "open-2",
                messages: [currentMessage],
                startIndex: 0,
                totalCount: 1,
            })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await act(async () => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 1 })) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(1))
        const reopened = stateSnapshot({ revision: 2, total: 1 })
        await act(async () => {
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify({
                    ...reopened,
                    currentTaskItem: undefined,
                    taskViewState: { ...reopened.taskViewState, taskInstanceId: "open-2" },
                }),
            })
        })
        await waitFor(() => expect(screen.getByText("Current opening body")).toBeVisible())
        await act(async () => {
            if (settlement === "resolve")
                resolveOld({
                    taskId: "task-1",
                    taskInstanceId: "open-1",
                    messages: [oldMessage],
                    startIndex: 0,
                    totalCount: 1,
                })
            else rejectOld(new Error("late page failure"))
            subscriptions.partial?.onResponse({ ...oldMessage, taskId: "task-1", taskInstanceId: "open-1" })
        })
        expect(screen.getByText("Current opening body")).toBeVisible()
        expect(screen.queryByText("Old opening body")).toBeNull()
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(2)
    })

    it("does not start a second recovery for an anchor whose fetch is still running", async () => {
        const ask = convertClineMessageToProto({
            ts: 100,
            type: "ask",
            ask: "qna_respond",
            text: "Question",
            interactionId: "interaction-1",
        })
        type PendingPage = {
            taskId: string
            taskInstanceId: string
            messages: [typeof ask]
            startIndex: number
            totalCount: number
        }
        let resolvePending: ((value: PendingPage) => void) | undefined
        const pending = new Promise<PendingPage>((resolve) => {
            resolvePending = resolve
        })
        vi.mocked(TaskServiceClient.fetchMessage).mockReturnValueOnce(pending as never)

        render(
            <ExtensionStateContextProvider>
                <InteractionProbe observedTaskIds={[]} />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())

        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(1)) })
        })
        await waitFor(() => expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(1))

        // Re-publishing the same interaction identity must not fan out a
        // duplicate request while the first one is still in flight.
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(pinnedAnchorState(2)) })
        })
        expect(TaskServiceClient.fetchMessage).toHaveBeenCalledTimes(1)

        await act(async () => {
            resolvePending?.({ taskId: "task-1", taskInstanceId: "open-1", messages: [ask], startIndex: 0, totalCount: 1 })
            await pending
        })

        await waitFor(() => expect(screen.getByText("Question")).toBeVisible())
    })
})

/**
 * What the Webview does with a row while nobody can see it.
 *
 * A streaming row repeats its `ts` for every frame, so withholding those frames
 * costs nothing: the latest copy is all that will ever be shown. A settled row
 * and an ask are different — they are what the user is being told and asked, so
 * they must be current state even while the view is hidden. These tests drive
 * the real provider and read the committed window, so they measure the work the
 * view actually does rather than the shape of the merge helper.
 */
describe("ExtensionStateContext hidden realtime frames", () => {
    function setVisibility(state: "visible" | "hidden") {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state })
    }

    function changesVisibility(state: "visible" | "hidden") {
        act(() => {
            setVisibility(state)
            document.dispatchEvent(new Event("visibilitychange"))
        })
    }

    afterEach(() => setVisibility("visible"))

    it("renders only the terminal copy of a row that streamed fifty frames at one timestamp", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValueOnce({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 2,
        })
        const rendered: number[] = []
        function WindowWidthProbe() {
            const { clineMessages } = useExtensionState()
            rendered.push(clineMessages.length)
            return <div data-testid="window-width">{clineMessages.length}</div>
        }
        render(
            <ExtensionStateContextProvider>
                <WindowWidthProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByTestId("window-width")).toHaveTextContent("1"))

        const frames = Array.from({ length: 50 }, (_, frame) =>
            convertClineMessageToProto({
                ts: 20,
                type: "say",
                say: "text",
                text: "x".repeat(frame + 1),
                partial: true,
            }),
        )
        for (const frame of frames) {
            act(() => subscriptions.partial?.onResponse({ ...frame, taskId: "task-1", taskInstanceId: "open-1" }))
        }
        const terminal = convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "done" })
        act(() => subscriptions.partial?.onResponse({ ...terminal, taskId: "task-1", taskInstanceId: "open-1" }))

        // One row per timestamp, not one per frame: fifty in-flight copies of the
        // same row still occupy one slot, and the settled copy takes that slot.
        await waitFor(() => expect(screen.getByTestId("window-width")).toHaveTextContent("2"))
        // Fifty frames of one row never add a row: the window stops at two and
        // stays there, which is what makes the per-frame work a single position
        // rather than a whole-window rebuild.
        expect(Math.max(...rendered)).toBe(2)
    })

    it("holds one copy per row while hidden and applies it once the view is visible", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 3,
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 3 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        changesVisibility("hidden")
        for (const text of ["first", "second", "third"]) {
            act(() =>
                subscriptions.partial?.onResponse({
                    ...convertClineMessageToProto({ ts: 20, type: "say", say: "text", text, partial: true }),
                    taskId: "task-1",
                    taskInstanceId: "open-1",
                }),
            )
        }
        // Nothing reached the window yet: the buffered copies are invisible work.
        expect(screen.queryByText("third")).toBeNull()
        expect(screen.queryByText("first")).toBeNull()

        changesVisibility("visible")

        await waitFor(() => expect(screen.getByText("third")).toBeVisible())
        expect(screen.queryByText("first")).toBeNull()
        expect(screen.queryByText("second")).toBeNull()
        expect(screen.getAllByText("assistant")).toHaveLength(1)
    })

    it("delivers an ask while hidden instead of holding it", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 2,
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        changesVisibility("hidden")
        act(() =>
            subscriptions.partial?.onResponse({
                ...convertClineMessageToProto({
                    ts: 20,
                    type: "ask",
                    ask: "command",
                    text: "Run the build?",
                    partial: true,
                }),
                taskId: "task-1",
                taskInstanceId: "open-1",
            }),
        )

        expect(screen.getByText("Run the build?")).toBeVisible()
    })

    it("delivers a settled failure while hidden instead of holding it", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 2,
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        changesVisibility("hidden")
        act(() =>
            subscriptions.partial?.onResponse({
                ...convertClineMessageToProto({ ts: 20, type: "say", say: "error", text: "the API rejected the request" }),
                taskId: "task-1",
                taskInstanceId: "open-1",
            }),
        )

        expect(screen.getByText("the API rejected the request")).toBeVisible()
    })

    it("never restores a hidden copy over the terminal copy that replaced it", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 2,
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByText("assistant")).toBeVisible())

        changesVisibility("hidden")
        act(() =>
            subscriptions.partial?.onResponse({
                ...convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "unfinished", partial: true }),
                taskId: "task-1",
                taskInstanceId: "open-1",
            }),
        )
        act(() =>
            subscriptions.partial?.onResponse({
                ...convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "final answer" }),
                taskId: "task-1",
                taskInstanceId: "open-1",
            }),
        )

        changesVisibility("visible")

        await waitFor(() => expect(screen.getByText("final answer")).toBeVisible())
        expect(screen.queryByText("unfinished")).toBeNull()
    })

    it("drops rows held for one task when the view switches to another", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "first task" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 2,
        })
        render(
            <ExtensionStateContextProvider>
                <MessageProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByText("first task")).toBeVisible())

        changesVisibility("hidden")
        act(() =>
            subscriptions.partial?.onResponse({
                ...convertClineMessageToProto({ ts: 20, type: "say", say: "text", text: "hidden draft", partial: true }),
                taskId: "task-1",
                taskInstanceId: "open-1",
            }),
        )
        act(() => {
            subscriptions.state?.onResponse({
                stateJson: JSON.stringify({
                    ...stateSnapshot({ revision: 2, total: 0 }),
                    currentTaskItem: { id: "task-2", task: "Other", ts: 2 },
                    taskViewState: { ...stateSnapshot({ revision: 2, total: 0 }).taskViewState, taskId: "task-2" },
                }),
            })
        })

        changesVisibility("visible")

        expect(screen.queryByText("hidden draft")).toBeNull()
    })

    /**
     * A turn can emit far more rows than a view keeps in flight, and the sidebar
     * can stay hidden for all of them. Holding them until the view returns would
     * make the buffer the size of the turn, so the buffer's own bound commits the
     * batch: every row still reaches the window, none is dropped.
     */
    it("commits withheld rows once it reaches the bound instead of holding the whole turn", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 300,
        })
        function WindowProbe() {
            const { clineMessages } = useExtensionState()
            return <div data-testid="window-width">{clineMessages.length}</div>
        }
        render(
            <ExtensionStateContextProvider>
                <WindowProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 300 })) })
        })
        await waitFor(() => expect(screen.getByTestId("window-width")).toHaveTextContent("1"))
        const width = () => Number(screen.getByTestId("window-width").textContent)

        changesVisibility("hidden")
        const rows = Array.from({ length: 250 }, (_, row) =>
            convertClineMessageToProto({ ts: 100 + row, type: "say", say: "text", text: `row ${row}`, partial: true }),
        )
        for (const row of rows) {
            act(() => subscriptions.partial?.onResponse({ ...row, taskId: "task-1", taskInstanceId: "open-1" }))
        }

        // Still hidden, and yet the window has grown: the bound committed the
        // first batch instead of withholding the turn, and the rest is in flight.
        const withheldWidth = width()
        expect(withheldWidth).toBeGreaterThan(1)
        expect(withheldWidth).toBeLessThan(251)

        changesVisibility("visible")

        // The remaining rows are drained on return, so nothing was lost: the base
        // row plus every streamed row, one row per timestamp.
        await waitFor(() => expect(width()).toBe(251))
    })

    /**
     * Rows differ enormously in size, so the bound cannot be a row count alone.
     * One frame bigger than the whole text bound is committed immediately rather
     * than refused: it is real output, and the buffer is what has to give.
     */
    it("commits a single hidden frame larger than the text bound instead of dropping it", async () => {
        const base = convertClineMessageToProto({ ts: 10, type: "say", say: "text", text: "assistant" })
        vi.mocked(TaskServiceClient.fetchMessage).mockResolvedValue({
            taskId: "task-1",
            taskInstanceId: "open-1",
            messages: [base],
            startIndex: 0,
            totalCount: 2,
        })
        function WindowProbe() {
            const { clineMessages } = useExtensionState()
            return <div data-testid="window-width">{clineMessages.length}</div>
        }
        render(
            <ExtensionStateContextProvider>
                <WindowProbe />
            </ExtensionStateContextProvider>,
        )
        await waitFor(() => expect(subscriptions.state).toBeDefined())
        act(() => {
            subscriptions.state?.onResponse({ stateJson: JSON.stringify(stateSnapshot({ revision: 1, total: 2 })) })
        })
        await waitFor(() => expect(screen.getByTestId("window-width")).toHaveTextContent("1"))

        changesVisibility("hidden")
        act(() =>
            subscriptions.partial?.onResponse({
                ...convertClineMessageToProto({
                    ts: 20,
                    type: "say",
                    say: "text",
                    text: "x".repeat(300_000),
                    partial: true,
                }),
                taskId: "task-1",
                taskInstanceId: "open-1",
            }),
        )

        // Committed while hidden, so the oversized row is in the window and not
        // waiting on a visibility change that may never come.
        expect(screen.getByTestId("window-width")).toHaveTextContent("2")
    })
})
