import type { Controller } from "@core/controller"
import { registerPartialMessageCallback } from "@core/controller/ui/subscribeToPartialMessage"
import type { MessageStateHandler } from "@core/task/message-state"
import { createPresentationIdSequence } from "@core/task/session/PresentationIdSequence"
import type { UiMessage } from "@shared/ExtensionMessage"
import { ClineMessageType } from "@shared/proto/dline/ui"
import { afterEach, describe, expect, it, vi } from "vitest"
import { ControllerTaskCallbacksOwner } from "../ControllerTaskCallbacksOwner"

const OPENING = { taskId: "task-1", taskInstanceId: "open-1" }

function createOwner(messages: MessageStateHandler): ControllerTaskCallbacksOwner {
    const controller: Pick<Controller, "currentOpening" | "projectCurrentTaskMessageSourceIndex"> = {
        currentOpening: () => OPENING,
        projectCurrentTaskMessageSourceIndex: async () => undefined,
    }
    return new ControllerTaskCallbacksOwner({
        controller: controller as never,
        taskId: "task-1",
        taskInstanceId: "open-1",
        stateManager: {
            getGlobalSettingsKey: () => ({ enabled: false, remindClineInterval: 6 }),
            getGlobalStateKey: () => undefined,
        } as never,
        messages,
        interactions: { open: vi.fn() } as never,
        nextPresentationId: createPresentationIdSequence(Date.now, () => messages.clineMessages.at(-1)?.ts),
        api: {} as never,
        toolState: {} as never,
        createBrowser: () => ({}) as never,
    })
}

describe("ControllerTaskCallbacksOwner updateClineMessage", () => {
    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("publishes patched completionHasChanges on ask completion_result rows immediately", async () => {
        const rows: UiMessage[] = [
            { ts: 100, type: "say", say: "text", text: "working", partial: false },
            { ts: 200, type: "ask", ask: "completion_result", text: "done", partial: false },
        ]
        const messageState = {
            get clineMessages() {
                return rows
            },
            updateClineMessage: vi.fn(async (index: number, updates: Partial<UiMessage>) => {
                rows[index] = { ...rows[index], ...updates }
            }),
        } as unknown as MessageStateHandler
        const delivered: Array<{ ts: number; type: ClineMessageType; completionHasChanges: boolean }> = []
        const unsubscribe = registerPartialMessageCallback((message) => {
            delivered.push({
                ts: Number(message.ts),
                type: message.type,
                completionHasChanges: message.completionHasChanges,
            })
        })

        try {
            await createOwner(messageState).callbacks.updateClineMessage(1, { completionHasChanges: true })
        } finally {
            unsubscribe()
        }

        expect(rows[1]?.completionHasChanges).toBe(true)
        expect(delivered).toEqual([{ ts: 200, type: ClineMessageType.ASK, completionHasChanges: true }])
    })

    it("resolves the patched row by timestamp if another row is inserted while updating", async () => {
        const rows: UiMessage[] = [{ ts: 200, type: "ask", ask: "completion_result", text: "done", partial: false }]
        const messageState = {
            get clineMessages() {
                return rows
            },
            updateClineMessage: vi.fn(async (index: number, updates: Partial<UiMessage>) => {
                rows[index] = { ...rows[index], ...updates }
                rows.unshift({ ts: 150, type: "say", say: "checkpoint_created", partial: false })
            }),
        } as unknown as MessageStateHandler
        const delivered: Array<{ ts: number; completionHasChanges: boolean }> = []
        const unsubscribe = registerPartialMessageCallback((message) => {
            delivered.push({
                ts: Number(message.ts),
                completionHasChanges: message.completionHasChanges,
            })
        })

        try {
            await createOwner(messageState).callbacks.updateClineMessage(0, { completionHasChanges: true })
        } finally {
            unsubscribe()
        }

        expect(delivered).toEqual([{ ts: 200, completionHasChanges: true }])
    })
})
