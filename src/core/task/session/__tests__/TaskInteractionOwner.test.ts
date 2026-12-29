import type { ToolUse } from "@core/assistant-message"
import type { UiMessage } from "@shared/ExtensionMessage"
import { DlineDefaultTool } from "@shared/tools"
import { describe, expect, it, vi } from "vitest"
import { isInteractionCancellationError } from "../../interaction/InteractionCancellationError"
import { createInitialTaskState, type DialogInteraction, type TaskState } from "../../kernel"
import type { MessageStateHandler } from "../../message-state"
import type { RuntimeDiagnostic } from "../../runtime"
import type { TaskPayloadStore } from "../../stores"
import { SpawnTaskHandler } from "../../tools/handlers/SpawnTaskHandler"
import { DefaultToolHandlerState } from "../../tools/state/ToolHandlerState"
import { ToolCallProgress } from "../../tools/ToolCallSideEffects"
import type { TaskConfig } from "../../tools/types/TaskConfig"
import type { ActiveTaskSession } from "../ActiveTaskSession"
import { TaskInteractionOwner } from "../TaskInteractionOwner"
import type { UnownedDialogContinuationPort, UnownedDialogOutcome } from "../UnownedDialogContinuation"

function createMessages(rows: UiMessage[] = []): MessageStateHandler {
    return {
        clineMessages: rows,
        addToClineMessages: vi.fn(async () => undefined),
        finalizeClineMessage: vi.fn(async (message: Partial<UiMessage>) => {
            const index = rows.findIndex((row) => row.ts === message.ts)
            if (index < 0) throw new Error("Missing preview row")
            rows[index] = { ...rows[index], ...message, partial: false }
            return rows[index]
        }),
        flushUiMessages: vi.fn(async () => undefined),
        removeMessagesByTs: vi.fn(async (timestamps: number[]) => {
            for (const timestamp of timestamps) {
                const index = rows.findIndex((row) => row.ts === timestamp)
                if (index >= 0) rows.splice(index, 1)
            }
        }),
    } as unknown as MessageStateHandler
}

/** A dialog the kernel restored, which no receiver in this process awaits. */
function restoredPrimary(interactionId: string, kind: DialogInteraction["kind"]): TaskState {
    const state = createInitialTaskState("task-1")
    return {
        ...state,
        dialog: {
            ...state.dialog,
            primary: {
                interactionId,
                turnId: "turn-restored",
                kind,
                status: "awaiting",
                createdRevision: state.revision,
                presentationRef: "sha256:presentation",
                actionRules: [{ actionId: "reply", payloadPolicy: "draft" }],
                receiverGeneration: state.generation,
            },
        },
    }
}

function createOwner(options?: {
    readonly continuation?: UnownedDialogContinuationPort
    readonly state?: () => TaskState
    readonly messages?: MessageStateHandler
    readonly nextPresentationId?: () => number
    readonly publishRow?: (row: UiMessage) => unknown
    readonly submit?: (event: {
        type: string
    }) => Promise<
        | { readonly kind: "accepted"; readonly receipt?: { readonly revision: number; readonly durable: Promise<void> } }
        | { readonly kind: "rejected"; readonly reason: string; readonly message: string }
    >
}): {
    owner: TaskInteractionOwner
    messages: MessageStateHandler
    submitted: string[]
    recorded: RuntimeDiagnostic[]
    /** Resolves on the next event the owner submits; arm it before causing one. */
    whenSubmitted: () => Promise<void>
} {
    const submitted: string[] = []
    const recorded: RuntimeDiagnostic[] = []
    let announce: (() => void) | undefined
    const payloads = { put: vi.fn(async () => "sha256:payload"), read: vi.fn() } as unknown as TaskPayloadStore
    const messages = options?.messages ?? createMessages()
    const owner = new TaskInteractionOwner(
        messages,
        payloads,
        options?.continuation,
        { record: (diagnostic) => recorded.push(diagnostic) },
        options?.publishRow,
    )
    const session = {
        writable: true,
        ...(options?.nextPresentationId ? { owners: { nextPresentationId: options.nextPresentationId } } : {}),
        state: options?.state ?? (() => createInitialTaskState("task-1")),
        assembly: {
            runtime: {
                submit: async (event: { type: string }) => {
                    submitted.push(event.type)
                    announce?.()
                    return options?.submit?.(event) ?? { kind: "accepted" as const }
                },
                waitForDurable: vi.fn(async () => {}),
            },
        },
    } as unknown as ActiveTaskSession
    owner.bind(session)
    // A request registers its receiver immediately before submitting the event,
    // so the submission is when a stop would first find something to release.
    return { owner, messages, submitted, recorded, whenSubmitted: () => new Promise<void>((resolve) => (announce = resolve)) }
}

function continuationPort(outcome: UnownedDialogOutcome): UnownedDialogContinuationPort & {
    readonly continue: ReturnType<typeof vi.fn>
} {
    return { accepts: () => outcome !== "declined", continue: vi.fn(async () => outcome) }
}

describe("TaskInteractionOwner", () => {
    it.each(["accepted", "rejected", "failed", "suspended"])("settles follow-up progress: %s", async (outcome) => {
        let release!: () => void
        const barrier = new Promise<void>((resolve) => (release = resolve))
        const { owner, whenSubmitted, messages } = createOwner({
            submit: async () => {
                if (outcome === "rejected") return { kind: "rejected", reason: "phase_invalid", message: "Dialog busy" }
                const durable = barrier.then(() => {
                    if (outcome === "failed") throw new Error("Vault unavailable")
                })
                return { kind: "accepted", receipt: { revision: 1, durable } }
            },
        })
        const updates: string[] = []
        const config = {
            taskState: new DefaultToolHandlerState(),
            callbacks: {
                updateFCListFromToolResponse: async (update: string) => {
                    updates.push(update)
                    return { kind: "applied" }
                },
            },
        } as unknown as TaskConfig
        const call = { name: DlineDefaultTool.ASK, partial: false, params: { task_progress: "- [x] Inspect" } } as ToolUse
        const progress = new ToolCallProgress(config, call, DlineDefaultTool.ASK)
        const submitted = whenSubmitted()
        const waiting = progress.interactions(owner).open({
            kind: "followup",
            interactionId: "ask",
            turnId: "turn",
            presentation: "Choose",
        })
        await submitted
        expect(messages.addToClineMessages).toHaveBeenCalled()
        expect(updates).toEqual([])
        if (outcome === "suspended") owner.suspend("stopped")
        release()
        if (outcome === "accepted") {
            await vi.waitFor(() => expect(updates).toEqual(["- [x] Inspect"]))
            expect(await owner.resolve("ask", { actionId: "reply" })).toBe(true)
            await waiting
            await progress.finish("answered")
            expect(updates).toEqual(["- [x] Inspect"])
        } else {
            const failure = await waiting.catch((error: unknown) => error)
            if (outcome === "suspended") expect(isInteractionCancellationError(failure)).toBe(true)
            else {
                const message = outcome === "failed" ? "Vault unavailable" : "phase_invalid: Dialog busy"
                expect(failure).toMatchObject({ message })
            }
            expect(updates).toEqual([])
        }
    })

    it("keeps a live receiver parked after a retirement commit fails and delivers only after a durable retry", async () => {
        let failRetirement = true
        const { owner, whenSubmitted } = createOwner({
            submit: async (event) => ({
                kind: "accepted",
                receipt: {
                    revision: 1,
                    durable:
                        event.type === "dialog.resolved" && failRetirement
                            ? Promise.reject(new Error("Vault unavailable"))
                            : Promise.resolve(),
                },
            }),
        })
        const submitted = whenSubmitted()
        let delivered = false
        const waiting = owner.open({ turnId: "turn", interactionId: "question", kind: "followup", presentation: "Choose" })
        void waiting.then(() => {
            delivered = true
        })
        await submitted
        const answer = {
            actionId: "reply" as const,
            origin: "timeout" as const,
            draft: { text: "Continue", images: [], files: [] },
        }
        expect(await owner.resolve("question", answer)).toBe(false)
        expect(delivered).toBe(false)
        failRetirement = false
        expect(await owner.resolve("question", answer)).toBe(true)
        expect(await waiting).toEqual(answer)
    })

    it("retires Resume into the accepted automatic response instead of submitting the recovery draft again", async () => {
        const base = restoredPrimary("recovery", "resume")
        const state: TaskState = {
            ...base,
            flow: { phase: "paused" },
            dialog: {
                ...base.dialog,
                primary: {
                    ...base.dialog.primary!,
                    status: "resolving",
                    acceptedResponse: { actionId: "resume", stateRevision: 0, receiverGeneration: 0 },
                },
                interrupted: {
                    ...base.dialog.primary!,
                    interactionId: "ask",
                    kind: "followup",
                    status: "resolving",
                    acceptedResponse: {
                        actionId: "reply",
                        origin: "timeout",
                        deadlineKind: "ask",
                        stateRevision: 0,
                        receiverGeneration: 0,
                    },
                },
            },
        }
        const continuation = continuationPort("continued")
        const { owner, submitted } = createOwner({ state: () => state, continuation })
        expect(await owner.resolve("recovery", { actionId: "resume" })).toBe(true)
        expect(submitted).toEqual(["dialog.resolved"])
        expect(continuation.continue).not.toHaveBeenCalled()
    })

    it("does not reopen or erase a committed automatic answer after an unowned continuation fails", async () => {
        const base = restoredPrimary("question", "followup")
        const acceptedResponse = {
            actionId: "reply",
            origin: "timeout" as const,
            deadlineKind: "ask" as const,
            stateRevision: 0,
            receiverGeneration: 0,
        }
        const state: TaskState = {
            ...base,
            flow: { phase: "waiting" },
            dialog: { ...base.dialog, primary: { ...base.dialog.primary!, status: "resolving", acceptedResponse } },
        }
        const continuation = continuationPort("failed")
        const { owner, submitted } = createOwner({ state: () => state, continuation })
        expect(await owner.resolve("question", { actionId: "reply", origin: "timeout" })).toBe(false)
        expect(continuation.continue).toHaveBeenCalledOnce()
        expect(submitted).toEqual([])
        expect(state.dialog.primary?.acceptedResponse).toBe(acceptedResponse)
    })

    it("does not deliver an accepted timeout through a paused session", async () => {
        const base = restoredPrimary("question", "followup")
        const state: TaskState = {
            ...base,
            flow: { phase: "paused" },
            dialog: {
                ...base.dialog,
                primary: {
                    ...base.dialog.primary!,
                    status: "resolving",
                    acceptedResponse: {
                        actionId: "reply",
                        origin: "timeout",
                        deadlineKind: "ask",
                        stateRevision: 0,
                        receiverGeneration: 0,
                    },
                },
            },
        }
        const continuation = continuationPort("continued")
        const { owner, submitted } = createOwner({ state: () => state, continuation })
        await owner.deliverAutomatic({
            type: "dialog.deliver_automatic",
            commandId: "automatic",
            originRevision: 1,
            generation: 0,
            interactionId: "question",
            turnId: "turn-restored",
            deadlineKind: "ask",
        })
        expect(continuation.continue).not.toHaveBeenCalled()
        expect(submitted).toEqual([])
        expect(state.dialog.primary?.acceptedResponse?.origin).toBe("timeout")
    })

    // A compaction review typed beside a completion takes the slot over until it
    // is answered; the kernel restores the completion afterwards.
    it("interrupts the dialog holding the slot when asked to, and requests normally when the slot is free", async () => {
        let state = restoredPrimary("completion-1", "completion")
        const { owner, submitted, whenSubmitted } = createOwner({ state: () => state })

        let next = whenSubmitted()
        void owner.open({
            turnId: "compact-1",
            interactionId: "review-0",
            kind: "condense",
            presentation: "s",
            placement: "interrupt",
        })
        await next

        state = createInitialTaskState("task-1")
        next = whenSubmitted()
        void owner.open({
            turnId: "compact-2",
            interactionId: "review-1",
            kind: "condense",
            presentation: "s",
            placement: "interrupt",
        })
        await next

        expect(submitted).toEqual(["dialog.interrupt_requested", "dialog.requested"])
    })

    it("never interrupts a dialog without being asked to", async () => {
        const state = restoredPrimary("completion-1", "completion")
        const { owner, submitted, whenSubmitted } = createOwner({ state: () => state })

        const next = whenSubmitted()
        void owner.open({ turnId: "turn-2", interactionId: "followup-1", kind: "followup", presentation: "q" })
        await next

        expect(submitted).toEqual(["dialog.requested"])
    })

    it("fails a receiver whose answer a stop has made impossible", async () => {
        const { owner, whenSubmitted } = createOwner()
        const waiting = owner.open({
            turnId: "turn-1",
            interactionId: "i-1",
            kind: "completion",
            presentation: "done",
        })
        await whenSubmitted()

        owner.suspend("dialog_terminate")

        // A turn-ending tool parked here is in-flight work of the tool domain, so
        // the stop that fenced this dialog drains by waiting for it. It has to
        // fail rather than keep waiting for an answer that can no longer arrive.
        await expect(waiting).rejects.toSatisfy(isInteractionCancellationError)
    })

    it("refuses a receiver that arrives after the stop, not just the ones already waiting", async () => {
        const { owner, submitted } = createOwner()
        owner.suspend("dialog_terminate")

        // The tool was busy elsewhere when the stop ran — writing a checkpoint,
        // for instance — and asks only now. Admitting it would park it on an
        // answer the stopped domain can no longer deliver, which is exactly the
        // wait that kept the task from ever finishing its teardown.
        const late = owner.complete({
            turnId: "turn-1",
            interactionId: "i-late",
            completionId: "c-late",
            presentation: "done",
        })

        await expect(late).rejects.toSatisfy(isInteractionCancellationError)
        expect(submitted).toEqual([])
    })

    it.each([
        ["partial", [{ ts: 10, partial: true }]],
        [
            "duplicated",
            [
                { ts: 10, partial: false },
                { ts: 11, partial: false },
            ],
        ],
    ] as const)("replaces a %s anchor row with exactly one complete row", async (_shape, torn) => {
        const rows: UiMessage[] = [
            { ts: 1, type: "say", say: "text", text: "kept" },
            ...torn.map((row) => ({
                ...row,
                type: "ask" as const,
                ask: "tool" as const,
                text: "{}",
                interactionId: "approval-1",
            })),
        ]
        const messages = createMessages(rows)
        vi.mocked(messages.addToClineMessages).mockImplementation(async (row) => {
            rows.push(row as UiMessage)
        })
        const { owner } = createOwner({ messages, nextPresentationId: () => 50 })

        await owner.anchor({ interactionId: "approval-1", kind: "tool_approval", body: '{"tool":"readFile","path":"a.txt"}' })

        const anchors = rows.filter((row) => row.type === "ask" && row.interactionId === "approval-1")
        expect(anchors).toHaveLength(1)
        expect(anchors[0]).toMatchObject({ ask: "tool", text: '{"tool":"readFile","path":"a.txt"}' })
        expect(anchors[0].partial).not.toBe(true)
        expect(rows[0]).toMatchObject({ ts: 1, text: "kept" })
    })

    // The approval names the row its call drew while streaming. Writing a second
    // ask left the statusless streamed row behind, rendered as Completed.
    it("promotes a streamed command row into its approval anchor without appending a duplicate", async () => {
        const rows: UiMessage[] = [{ ts: 10, type: "say", say: "command", text: "npm test", partial: true }]
        const messages = createMessages(rows)
        const { owner } = createOwner({ messages, nextPresentationId: () => 50 })

        await owner.anchor({
            interactionId: "approval:tid-command",
            kind: "tool_approval",
            ask: "command",
            body: "npm test\n\nWorking directory: /repo",
            row: 10,
        })

        expect(messages.finalizeClineMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                ts: 10,
                type: "ask",
                ask: "command",
                interactionId: "approval:tid-command",
                commandStatus: "pending",
                partial: false,
            }),
        )
        expect(messages.addToClineMessages).not.toHaveBeenCalled()
    })

    // The preview row is drawn before the command runs, so it cannot know the
    // directory; the approval states it as a field rather than as a text suffix.
    it("states a command approval's directory as a field on the row it takes over", async () => {
        const rows: UiMessage[] = [{ ts: 10, type: "say", say: "command", text: "npm test", partial: true }]
        const messages = createMessages(rows)
        const { owner } = createOwner({ messages, nextPresentationId: () => 50 })

        await owner.anchor({
            interactionId: "approval:tid-command",
            kind: "tool_approval",
            ask: "command",
            body: "npm test",
            row: 10,
            workingDirectory: "/tmp/elsewhere",
        })

        expect(messages.finalizeClineMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                ts: 10,
                text: "npm test",
                command: "npm test",
                commandWorkingDirectory: "/tmp/elsewhere",
                commandAsksApproval: true,
            }),
        )
    })

    // Every tool streams its card before approval, not only commands: a Web Fetch
    // preview left beside its approval was a second card for one call.
    it("takes over the streamed card of any tool call instead of adding a second row", async () => {
        const preview: UiMessage = {
            ts: 10,
            type: "say",
            say: "tool",
            text: '{"tool":"webFetch","path":"https://example.test"}',
            partial: true,
        }
        const rows: UiMessage[] = [preview, { ts: 11, type: "say", say: "text", text: "after" }]
        const messages = createMessages(rows)
        const { owner } = createOwner({ messages, nextPresentationId: () => 50 })

        await owner.anchor({ interactionId: "approval:tid-fetch", kind: "tool_approval", body: '{"tool":"webFetch"}', row: 10 })

        expect(messages.finalizeClineMessage).toHaveBeenCalledWith(
            expect.objectContaining({ ts: 10, type: "ask", ask: "tool", interactionId: "approval:tid-fetch", partial: false }),
        )
        expect(messages.addToClineMessages).not.toHaveBeenCalled()
    })

    it("appends the approval after everything written when its call drew no row", async () => {
        const rows: UiMessage[] = [{ ts: 11, type: "say", say: "text", text: "before" }]
        const messages = createMessages(rows)
        vi.mocked(messages.addToClineMessages).mockImplementation(async (row) => {
            rows.push(row as UiMessage)
        })
        const { owner } = createOwner({ messages, nextPresentationId: () => 50 })

        await owner.anchor({ interactionId: "approval:tid-fetch", kind: "tool_approval", body: '{"tool":"webFetch"}', row: 10 })

        expect(messages.finalizeClineMessage).not.toHaveBeenCalled()
        expect(rows.at(-1)).toMatchObject({ ts: 50, type: "ask", ask: "tool", interactionId: "approval:tid-fetch" })
    })

    it.each(["manual", "automatic"])("keeps one peer task card after %s approval without opening a dialog", async (approval) => {
        const params = { task: "Check billing", context: "Use the offline fixtures", mode: "plan" }
        const rows: UiMessage[] = []
        const messages = createMessages(rows)
        vi.mocked(messages.addToClineMessages).mockImplementation(async (row) => {
            rows.push(row as UiMessage)
        })
        const { owner, submitted } = createOwner({ messages, nextPresentationId: () => 50 })
        if (approval === "manual") {
            await owner.anchor({
                interactionId: "approval:peer",
                kind: "tool_approval",
                ask: "spawn_task",
                body: JSON.stringify(params),
            })
        }
        const spawn = vi.fn(async () => ({ childTaskId: "independent" }))
        const config = {
            taskId: "task-1",
            messageState: messages,
            taskState: new DefaultToolHandlerState(),
            interactions: owner,
            services: { stateManager: { resolveApiConfiguration: () => ({ configuration: { planModeProfile: "local" } }) } },
            peerTaskSpawner: { spawn },
        } as unknown as TaskConfig
        await new SpawnTaskHandler().execute(config, {
            type: "tool_use",
            name: DlineDefaultTool.SPAWN_TASK,
            params,
            partial: false,
            ts: 10,
            function_id: "call-peer",
            dline_tid: "peer",
        })
        expect(spawn).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ ...params, profile: "local" }))
        expect(submitted).toEqual([])
        expect(rows).toMatchObject([{ type: "ask", ask: "spawn_task", partial: false, interactionId: "approval:peer" }])
        expect(JSON.parse(rows[0].text!)).toEqual(params)
        if (approval === "manual") expect(rows[0].ts).toBe(50)
        expect(messages.flushUiMessages).toHaveBeenCalledOnce()
    })

    it("reuses the durable completion row when completed-task recovery has no presentation row", async () => {
        const rows: UiMessage[] = [
            {
                ts: 7,
                type: "say",
                say: "completion_result",
                text: "Recovered completion",
                completionHasChanges: true,
                lastCheckpointHash: ["checkpoint-1"],
            },
        ]
        const messages = createMessages(rows)
        const { owner } = createOwner({ messages, nextPresentationId: () => 50 })

        await owner.anchor({
            interactionId: "completed:task-1:9",
            kind: "completion",
            body: "completion:completion-1",
        })

        expect(messages.finalizeClineMessage).toHaveBeenCalledWith(
            expect.objectContaining({
                ts: 7,
                type: "ask",
                ask: "completion_result",
                text: "Recovered completion",
                interactionId: "completed:task-1:9",
            }),
        )
        expect(messages.addToClineMessages).not.toHaveBeenCalled()
    })

    it("keeps a single complete anchor row as it is", async () => {
        const anchor: UiMessage = { ts: 10, type: "ask", ask: "tool", text: "{}", partial: false, interactionId: "approval-1" }
        const messages = createMessages([anchor])
        const { owner } = createOwner({ messages })

        await owner.anchor({ interactionId: "approval-1", kind: "tool_approval", body: "{}" })

        expect(messages.removeMessagesByTs).not.toHaveBeenCalled()
        expect(messages.addToClineMessages).not.toHaveBeenCalled()
    })

    it("dismisses an invalid-Profile failure and removes its obsolete rows", async () => {
        const failure = 'Profile not valid: "azure-profile" requires an Azure endpoint for Azure Identity authentication.'
        const messages = createMessages([
            { ts: 1, type: "say", say: "error_retry", text: JSON.stringify({ errorMessage: failure }) },
            {
                ts: 2,
                type: "ask",
                ask: "api_req_failed",
                text: failure,
                interactionId: "i-error",
            },
        ])
        const restored = restoredPrimary("i-error", "error_retry")
        const state = () => ({ ...restored, flow: { phase: "error" as const, error: failure } })
        const { owner, submitted } = createOwner({ messages, state })

        await owner.dismissProviderFailure()

        expect(submitted).toEqual(["dialog.dismissed"])
        expect(messages.removeMessagesByTs).toHaveBeenCalledWith([1, 2])
        expect(messages.clineMessages).toEqual([])
    })

    it("keeps a rejected-credential failure retryable across a Profile switch", async () => {
        const failure = '{"message":"401 Incorrect API key provided: sk-***","status":401,"code":"invalid_api_key"}'
        const rows = [
            { ts: 1, type: "say" as const, say: "text" as const, text: "earlier reply" },
            { ts: 2, type: "ask" as const, ask: "api_req_failed" as const, text: failure, interactionId: "i-error" },
        ]
        const messages = createMessages(rows)
        const restored = restoredPrimary("i-error", "error_retry")
        const state = () => ({ ...restored, flow: { phase: "error" as const, error: failure } })
        const { owner, submitted } = createOwner({ messages, state })

        await owner.dismissProviderFailure()

        expect(submitted).toEqual([])
        expect(messages.removeMessagesByTs).not.toHaveBeenCalled()
        expect(messages.clineMessages).toEqual(rows)
    })

    it("keeps a rate-limit failure retryable across a Profile switch", async () => {
        const failure = "429 E2E_PROFILE_SWITCH_429_RATE_LIMIT"
        const rows = [
            { ts: 1, type: "say" as const, say: "error_retry" as const, text: JSON.stringify({ errorMessage: failure }) },
            { ts: 2, type: "ask" as const, ask: "api_req_failed" as const, text: failure, interactionId: "i-error" },
        ]
        const messages = createMessages(rows)
        const restored = restoredPrimary("i-error", "error_retry")
        const state = () => ({ ...restored, flow: { phase: "error" as const, error: failure } })
        const { owner, submitted } = createOwner({ messages, state })

        await owner.dismissProviderFailure()

        expect(submitted).toEqual([])
        expect(messages.removeMessagesByTs).not.toHaveBeenCalled()
        expect(messages.clineMessages).toEqual(rows)
    })

    // The anchor replaces the completion row in place. A reply arriving before
    // the store commits that rewrite on its own would find the buffer unclean,
    // and the dialog would be open over an anchor that exists only in memory.
    it("commits and pushes a completion anchor before the dialog is requested", async () => {
        const order: string[] = []
        const messages = createMessages([{ ts: 7, type: "say", say: "completion_result", text: "done" }])
        vi.mocked(messages.finalizeClineMessage).mockImplementation(async () => {
            order.push("anchor")
            return undefined as never
        })
        vi.mocked(messages.flushUiMessages).mockImplementation(async () => {
            order.push("flush")
        })
        const pushed: UiMessage[] = []
        const { owner, submitted, whenSubmitted } = createOwner({
            messages,
            publishRow: (row) => {
                order.push("push")
                pushed.push(row)
            },
        })
        const submittedNext = whenSubmitted()

        void owner.complete({
            turnId: "turn-1",
            interactionId: "i-completion",
            completionId: "c-1",
            presentation: "done",
            existingTs: 7,
        })
        await submittedNext
        order.push(...submitted)

        // The webview must get the reply surface even if no later state reaches it.
        expect(order).toEqual(["anchor", "flush", "push", "dialog.requested"])
        expect(pushed).toEqual([expect.objectContaining({ ts: 7 })])
    })

    // Presentation puts the turn-end last without changing its identity. Moving
    // the anchor to another ts would replace the card during partial -> final.
    it("finalizes a turn-ending dialog on its preview row even when later rows have arrived", async () => {
        const rows: UiMessage[] = [
            { ts: 50, type: "ask", ask: "followup", text: "{}", partial: true },
            { ts: 60, type: "say", say: "text", text: "Trailing reply" },
        ]
        const messages = createMessages(rows)
        const pushed: UiMessage[] = []
        const { owner, whenSubmitted } = createOwner({
            messages,
            nextPresentationId: () => 61,
            publishRow: (row) => pushed.push(row),
        })
        const submittedNext = whenSubmitted()

        void owner.open({ kind: "followup", interactionId: "q-1", turnId: "turn-1", presentation: "{}", existingTs: 50 })
        await submittedNext

        expect(messages.removeMessagesByTs).not.toHaveBeenCalled()
        expect(messages.addToClineMessages).not.toHaveBeenCalled()
        expect(pushed).toEqual([expect.objectContaining({ ts: 50, ask: "followup", interactionId: "q-1", partial: false })])
        expect(rows.map((row) => row.ts)).toEqual([50, 60])
    })

    it("keeps the preview row when finalizing its anchor fails", async () => {
        const rows: UiMessage[] = [
            { ts: 50, type: "ask", ask: "followup", text: "{}", partial: true },
            { ts: 60, type: "say", say: "text", text: "Trailing reply" },
        ]
        const messages = createMessages(rows)
        const failure = new Error("messages.db is read-only")
        vi.mocked(messages.finalizeClineMessage).mockRejectedValue(failure)
        const { owner } = createOwner({ messages, nextPresentationId: () => 61 })

        await expect(
            owner.open({ kind: "followup", interactionId: "q-1", turnId: "turn-1", presentation: "{}", existingTs: 50 }),
        ).rejects.toBe(failure)

        expect(messages.removeMessagesByTs).not.toHaveBeenCalled()
        expect(rows.map((row) => row.ts)).toEqual([50, 60])
    })

    it("keeps a previewed dialog row that is still the last row", async () => {
        const rows: UiMessage[] = [
            { ts: 40, type: "say", say: "text", text: "Reply" },
            { ts: 50, type: "ask", ask: "followup", text: "{}", partial: true },
        ]
        const messages = createMessages(rows)
        const pushed: UiMessage[] = []
        const { owner, whenSubmitted } = createOwner({
            messages,
            nextPresentationId: () => 61,
            publishRow: (row) => pushed.push(row),
        })
        const submittedNext = whenSubmitted()

        void owner.open({ kind: "followup", interactionId: "q-1", turnId: "turn-1", presentation: "{}", existingTs: 50 })
        await submittedNext

        expect(messages.removeMessagesByTs).not.toHaveBeenCalled()
        expect(pushed).toEqual([expect.objectContaining({ ts: 50, ask: "followup" })])
    })

    // Another producer may hold the current millisecond. Reusing it would turn
    // the anchor into an in-place replacement of that producer's row.
    it("draws a new anchor's id from the session sequence, not the wall clock", async () => {
        vi.spyOn(Date, "now").mockReturnValue(1000)
        try {
            const messages = createMessages([{ ts: 1000, type: "say", say: "user_feedback", text: "/compact" }])
            const { owner, whenSubmitted } = createOwner({ messages, nextPresentationId: () => 1001 })
            const submittedNext = whenSubmitted()

            void owner.open({ turnId: "turn-1", interactionId: "i-followup", kind: "followup", presentation: "ask" })
            await submittedNext

            expect(messages.finalizeClineMessage).not.toHaveBeenCalled()
            expect(messages.addToClineMessages).toHaveBeenCalledWith(
                expect.objectContaining({ ts: 1001, interactionId: "i-followup" }),
            )
        } finally {
            vi.restoreAllMocks()
        }
    })

    it("stays usable after a stop, because a cancelled task may resume", async () => {
        const { owner, submitted, whenSubmitted } = createOwner()
        const abandoned = owner.open({ turnId: "turn-1", interactionId: "i-1", kind: "followup", presentation: "ask" })
        await whenSubmitted()
        owner.suspend("dialog_cancel")
        await expect(abandoned).rejects.toSatisfy(isInteractionCancellationError)
        owner.resume()

        const reopened = owner.open({ turnId: "turn-2", interactionId: "i-2", kind: "followup", presentation: "ask again" })
        await whenSubmitted()
        const retired = whenSubmitted()
        owner.resolve("i-2", { actionId: "reply" })
        await retired

        await expect(reopened).resolves.toMatchObject({ actionId: "reply" })
        expect(submitted).toEqual(["dialog.requested", "dialog.requested", "dialog.resolved"])
    })

    it("keeps a delivered queued response owned until terminal tool feedback", async () => {
        const state = restoredPrimary("i-queued", "followup")
        const primary = state.dialog.primary!
        const { owner, submitted, whenSubmitted } = createOwner({
            state: () => ({
                ...state,
                dialog: {
                    ...state.dialog,
                    primary: {
                        ...primary,
                        status: "resolving",
                        acceptedResponse: {
                            actionId: "reply",
                            stateRevision: 0,
                            receiverGeneration: 0,
                            draftRef: "sha256:draft",
                            queuedInput: {
                                deliveryId: "delivery-1",
                                mode: "queued",
                                entries: [{ entryId: "entry-1", payloadRef: "sha256:raw" }],
                            },
                        },
                    },
                },
            }),
        })
        const waiting = owner.open({
            turnId: "turn-restored",
            interactionId: "i-queued",
            kind: "followup",
            presentation: "question",
        })
        await whenSubmitted()
        owner.resolve("i-queued", { actionId: "reply", feedbackPresented: true })
        await expect(waiting).resolves.toMatchObject({ actionId: "reply", feedbackPresented: true })
        expect(submitted).toEqual(["dialog.requested"])
    })

    // Retiring says the answer reached whoever had to act on it. When the
    // continuation carries the task on, that is true and the dialog must be
    // released so the next one can open.
    it("retires a restored dialog once the continuation carries the task on", async () => {
        const continuation = continuationPort("continued")
        const { owner, submitted } = createOwner({
            continuation,
            state: () => restoredPrimary("i-restored", "completion"),
        })

        await expect(owner.resolve("i-restored", { actionId: "reply" })).resolves.toBe(true)
        expect(continuation.continue).toHaveBeenCalledWith(
            expect.objectContaining({ interactionId: "i-restored", kind: "completion" }),
        )

        // The continuation accepts its input before the old dialog retires; the
        // runtime event lane then releases the slot ahead of the new round's reply.
        expect(submitted).toEqual(["dialog.resolved"])
    })

    // A continuation that declines the answer must reopen the still-resolving
    // interaction; resolving it first would remove the only state that can reopen.
    it("keeps a restored dialog answerable when nothing carried the task on", async () => {
        const continuation = continuationPort("declined")
        const { owner, submitted, recorded } = createOwner({
            continuation,
            state: () => restoredPrimary("i-restored", "completion"),
        })

        await expect(owner.resolve("i-restored", { actionId: "reply" })).resolves.toBe(false)
        expect(recorded).toContainEqual(
            expect.objectContaining({ source: "dialog", code: "unowned_dialog_settled", severity: "observation" }),
        )
        expect(submitted).toEqual(["dialog.reopened"])
    })

    // Every unowned answer is reported, because "the task resumed" and "the
    // answer went nowhere" are otherwise indistinguishable in the log.
    it("reports how a restored dialog was settled even when the task carried on", async () => {
        const { owner, recorded } = createOwner({
            continuation: continuationPort("continued"),
            state: () => restoredPrimary("i-restored", "completion"),
        })

        await expect(owner.resolve("i-restored", { actionId: "reply" })).resolves.toBe(true)
        expect(recorded).toContainEqual(
            expect.objectContaining({ code: "unowned_dialog_settled", message: expect.stringContaining("continued") }),
        )
    })

    // A continuation that accepted the answer but then failed to act on it must
    // leave the question answerable, or the task is stuck with no dialog.
    it("reopens a restored dialog when the continuation accepted but failed", async () => {
        const { owner, submitted } = createOwner({
            continuation: continuationPort("failed"),
            state: () => restoredPrimary("i-restored", "completion"),
        })

        await expect(owner.resolve("i-restored", { actionId: "reply" })).resolves.toBe(false)
        expect(submitted).toEqual(["dialog.reopened"])
    })

    // A receiver is the one that acts on the answer, so its dialog retires on
    // delivery and never consults the continuation.
    it("retires an awaited dialog without asking the continuation", async () => {
        const continuation = continuationPort("declined")
        const { owner, submitted, whenSubmitted } = createOwner({ continuation })
        const waiting = owner.open({ turnId: "turn-1", interactionId: "i-1", kind: "followup", presentation: "ask" })
        await whenSubmitted()

        const retired = whenSubmitted()
        owner.resolve("i-1", { actionId: "reply" })
        await retired

        await expect(waiting).resolves.toMatchObject({ actionId: "reply" })
        expect(continuation.continue).not.toHaveBeenCalled()
        expect(submitted).toEqual(["dialog.requested", "dialog.resolved"])
    })

    it("does not release an awaited handler until dialog retirement is durable", async () => {
        let releaseRetirement!: () => void
        const retirementDurable = new Promise<void>((resolve) => {
            releaseRetirement = resolve
        })
        const { owner, whenSubmitted } = createOwner({
            submit: async (event) =>
                event.type === "dialog.resolved"
                    ? { kind: "accepted", receipt: { revision: 1, durable: retirementDurable } }
                    : { kind: "accepted" },
        })
        const waiting = owner.open({ turnId: "turn-1", interactionId: "i-1", kind: "followup", presentation: "ask" })
        await whenSubmitted()
        let released = false
        void waiting.then(() => {
            released = true
        })

        const retired = whenSubmitted()
        owner.resolve("i-1", { actionId: "reply" })
        await retired
        await Promise.resolve()
        expect(released).toBe(false)

        releaseRetirement()
        await expect(waiting).resolves.toMatchObject({ actionId: "reply" })
        expect(released).toBe(true)
    })
})
