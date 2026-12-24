import { act, renderHook } from "@testing-library/react"
import { beforeEach, expect, it, vi } from "vitest"
import { TaskDraftRuntimeProvider, useTaskDraftRuntime } from "@/context/TaskDraftRuntimeContext"
import { INITIAL_INPUT_SEMANTIC_CATALOG } from "@/services/input-semantics/catalog-revision"
import { useMessageHandlers } from "../chat-view/hooks/useMessageHandlers"
import type { ChatState } from "../chat-view/types/chatTypes"

const fixture = vi.hoisted(() => ({
    newTask: vi.fn(),
    apiConfiguration: { planModeProfileId: "p-plan", actModeProfileId: "p-act" },
}))
vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => ({ apiConfiguration: fixture.apiConfiguration }),
}))
vi.mock("@/components/settings/providers/useApiProfiles", () => ({
    useApiProfiles: () => ({
        loaded: true,
        profiles: [
            { id: "p-plan", name: "Plan Base", enabled: true, provider: "openai", modelId: "plan-base" },
            { id: "p-act", name: "Act Base", enabled: true, provider: "openai", modelId: "act-base" },
        ],
    }),
}))
vi.mock("@/services/grpc-client", () => ({
    TaskServiceClient: { newTask: fixture.newTask, clearTask: vi.fn() },
}))

beforeEach(() => {
    fixture.newTask.mockReset().mockResolvedValue({})
})

function chatHarness() {
    const composer = { retire: vi.fn(), load: vi.fn(), documentId: "draft-1" }
    const state = {
        activeQuote: null,
        composer,
        setActiveQuote: vi.fn(),
        setEnableButtons: vi.fn(),
        setSendingDisabled: vi.fn(),
    } as unknown as ChatState
    const { result } = renderHook(
        () => {
            const draft = useTaskDraftRuntime()
            const handlers = useMessageHandlers([], state, undefined, undefined)
            return { draft, handlers }
        },
        { wrapper: TaskDraftRuntimeProvider },
    )
    return { result, composer }
}

const composition = {
    segments: [{ kind: "text", text: "next task", source: "typed" }] as const,
    catalog: INITIAL_INPUT_SEMANTIC_CATALOG,
}

it("passes Recent-screen choices into a new task and clears them after success", async () => {
    const { result, composer } = chatHarness()
    act(() => {
        result.current.draft?.selectModel("plan", "p-plan", "plan-model")
        result.current.draft?.selectReasoning("plan", "p-plan", { kind: "budget", budgetTokens: 2048 })
        result.current.draft?.selectModel("act", "p-act", "act-model")
        result.current.draft?.selectReasoning("act", "p-act", { kind: "effort", effort: "high" })
        result.current.draft?.selectServiceTier("plan", "p-plan", { kind: "tier", tier: "priority" })
        result.current.draft?.selectServiceTier("act", "p-act", { kind: "tier", tier: "auto" })
    })
    await act(async () => {
        await result.current.handlers.handleSendMessage({
            segments: [...composition.segments],
            catalog: composition.catalog,
        })
    })
    const request = fixture.newTask.mock.calls[0]?.[0]
    expect(request.text).toBe("next task")
    expect(request.taskSettings).toMatchObject({
        planModeModelOverride: "plan-model",
        planModeReasoningOverrideKind: "budget",
        planModeThinkingBudgetTokens: 2048,
        planModeServiceTierOverrideKind: "tier",
        planModeServiceTierOverrideTier: "priority",
        actModeModelOverride: "act-model",
        actModeReasoningOverrideKind: "effort",
        actModeReasoningOverrideEffort: "high",
        actModeServiceTierOverrideKind: "tier",
        actModeServiceTierOverrideTier: "auto",
    })
    expect(result.current.draft?.drafts).toEqual({})
    expect(composer.retire).toHaveBeenCalledOnce()
    expect(composer.load).not.toHaveBeenCalled()
})

it("keeps a failed task submission’s draft for retry and drops stale-profile choices", async () => {
    fixture.newTask.mockRejectedValueOnce(new Error("offline"))
    const { result, composer } = chatHarness()
    act(() => {
        result.current.draft?.selectModel("act", "p-act", "act-model")
        result.current.draft?.selectModel("plan", "removed-profile", "stale-model")
    })
    await expect(
        result.current.handlers.handleSendMessage({
            segments: [...composition.segments],
            catalog: composition.catalog,
        }),
    ).rejects.toThrow("offline")
    expect(result.current.draft?.drafts.act?.modelOverride).toBe("act-model")
    expect(composer.load).toHaveBeenCalledOnce()

    await act(async () => {
        await result.current.handlers.handleSendMessage({
            segments: [...composition.segments],
            catalog: composition.catalog,
        })
    })
    const accepted = fixture.newTask.mock.calls.at(-1)?.[0]
    expect(accepted.taskSettings?.actModeModelOverride).toBe("act-model")
    expect(accepted.taskSettings?.planModeModelOverride).toBeUndefined()
    expect(result.current.draft?.drafts).toEqual({})
})
