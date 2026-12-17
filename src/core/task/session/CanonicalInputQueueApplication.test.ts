import { describe, expect, it, vi } from "vitest"
import { createInitialTaskState, hydrate, type TaskEvent, type TaskState, transition } from "../kernel"
import { selectRetainedQueueEntryIds } from "../kernel/machines/intake"
import type { EventSubmissionResult, RuntimeFacade } from "../runtime"
import type { TaskPayloadStore } from "../stores"
import { CanonicalInputQueueApplication, QUEUE_COMMAND_PERFORMED } from "./CanonicalInputQueueApplication"
import type { CanonicalQueueTurnEndPort } from "./InputQueueApplicationPort"
import type { LifecycleBarrierPort, TaskInputAdmissionPort } from "./TaskInputAdmission"
import { TaskInputMaterializer } from "./TaskInputMaterializer"

function deferred() {
    let resolve!: () => void
    let reject!: (error: Error) => void
    const promise = new Promise<void>((accepted, refused) => {
        resolve = accepted
        reject = refused
    })
    return { promise, resolve, reject }
}

const admittingPlainText: TaskInputAdmissionPort = {
    admit: async (input) => ({
        ok: true,
        admitted: {
            document: {
                schemaVersion: 1,
                parserVersion: "test",
                catalogRevision: "test",
                documentId: "test-input",
                rawText: input.text ?? "",
                nodes: [{ kind: "text", text: input.text ?? "" }],
                resources: [],
            },
            admittedText: input.text ?? "",
            parts: input.text ? [{ kind: "text", text: input.text }] : [],
            authorizedTools: [],
            explicitInstructions: [],
        },
    }),
}

/** Admits `/compact keep the audit`, optionally after `/explain then `, as an owned compaction barrier. */
function admittingCompact(before = ""): TaskInputAdmissionPort {
    return {
        admit: async (input) => ({
            ok: true,
            admitted: {
                document: {
                    schemaVersion: 1,
                    parserVersion: "test",
                    catalogRevision: "test",
                    documentId: "test-input",
                    rawText: input.text ?? "",
                    nodes: [
                        ...(before ? [{ kind: "text" as const, text: before }] : []),
                        { kind: "slash_command", entityId: "compact-1", sourceText: "/compact" } as never,
                        { kind: "text", text: " keep the audit" },
                    ],
                    resources: [],
                },
                admittedText: `${before}<compact-instructions> keep the audit`,
                parts: [{ kind: "text", text: `${before}<compact-instructions> keep the audit` }],
                authorizedTools: ["summarize_task"],
                explicitInstructions: [{ type: "summarize_task", source: "manual_compact_command" }],
                barrier: {
                    commandId: "command.compact",
                    entityId: "compact-1",
                    turnText: before.trim(),
                    turnParts: before ? [{ kind: "text", text: before.trim() }] : [],
                    premessage: "keep the audit",
                    instructionsBefore: [],
                    toolsBefore: [],
                },
            },
        }),
    }
}

function performingBarriers(accepts: boolean) {
    const performed: Parameters<LifecycleBarrierPort["perform"]>[0][] = []
    const port: LifecycleBarrierPort = {
        owns: () => true,
        request: () => {},
        perform: async (command) => {
            performed.push(command)
            return accepts
        },
    }
    return { port, performed }
}

function harness(
    deliveryResult: "accepted" | "stale" | "failed" | "uncertain" = "accepted",
    admission: TaskInputAdmissionPort = admittingPlainText,
    barriers?: LifecycleBarrierPort,
) {
    let state: TaskState = {
        ...createInitialTaskState("task-1"),
        flow: { phase: "running" },
        dialog: {
            approvalsByBlock: {},
            primary: {
                interactionId: "interaction-1",
                turnId: "turn-1",
                kind: "completion",
                status: "awaiting",
                createdRevision: 0,
                presentationRef: "presentation:1",
                receiverGeneration: 0,
                actionRules: [{ actionId: "reply", payloadPolicy: "draft" }],
            },
        },
    }
    const bytes = new Map<string, Uint8Array>()
    let payloadSequence = 0
    const payloads: TaskPayloadStore = {
        put: vi.fn(async (payload) => {
            const ref = `payload:${++payloadSequence}`
            bytes.set(ref, payload)
            return ref
        }),
        read: vi.fn(async (ref) => {
            const payload = bytes.get(ref)
            if (!payload) throw new Error(`missing ${ref}`)
            return payload
        }),
    }
    const durable = deferred()
    const eventGates = new Map<TaskEvent["type"], ReturnType<typeof deferred>>()
    const gateFor = (type: TaskEvent["type"]) => {
        const gate = deferred()
        eventGates.set(type, gate)
        return gate
    }
    const runtime: RuntimeFacade = {
        getState: () => state,
        submit: vi.fn(async (event: TaskEvent): Promise<EventSubmissionResult> => {
            const result = transition(state, event)
            if (result.kind === "rejected") return result
            state = result.state
            return { ...result, receipt: { revision: state.revision, durable: (eventGates.get(event.type) ?? durable).promise } }
        }),
        projectTransient: vi.fn(),
        waitForDurable: vi.fn(),
        waitForDomainCompletion: vi.fn(),
        waitForQuiescence: vi.fn(),
        grantWriteOwnership: vi.fn(),
        isWritable: () => true,
        releaseRestoredCommands: vi.fn(),
    }
    let entrySequence = 0
    const inputs = new TaskInputMaterializer(
        payloads,
        {
            nextEntryId: () => `entry-${++entrySequence}`,
            nextSequence: () => entrySequence,
        },
        admission,
        barriers,
    )
    const deliverTurnEnd = vi.fn<CanonicalQueueTurnEndPort["deliverTurnEnd"]>(async () => deliveryResult)
    const shownRows: { readonly text: string; readonly rowId: string }[] = []
    const consumedRows = {
        show: async (shown: { readonly text: string }, rowId: string) => {
            shownRows.push({ text: shown.text, rowId })
        },
    }
    return {
        application: new CanonicalInputQueueApplication(runtime, inputs, payloads, { deliverTurnEnd }, consumedRows),
        deliverTurnEnd,
        shownRows,
        durable,
        runtime,
        payloads,
        gateFor,
        setState: (update: (current: TaskState) => TaskState) => {
            state = update(state)
        },
    }
}

describe("CanonicalInputQueueApplication bare lifecycle commands", () => {
    it("carries out a bare /compact at once instead of queueing it", async () => {
        const barriers = performingBarriers(true)
        const h = harness("accepted", admittingCompact(), barriers.port)

        expect(
            await h.application.mutate({ kind: "enqueue", draft: { text: "/compact keep the audit", images: [], files: [] } }),
        ).toEqual({ accepted: true, result: QUEUE_COMMAND_PERFORMED })

        expect(barriers.performed).toEqual([{ commandId: "command.compact", premessage: "keep the audit" }])
        expect(h.runtime.getState().intake.queued).toEqual([])
        expect(h.payloads.put).not.toHaveBeenCalled()
        expect(h.deliverTurnEnd).not.toHaveBeenCalled()
        // Never an intake entry, the command is shown as the user typed it.
        expect(h.shownRows).toEqual([{ text: "/compact keep the audit", rowId: expect.stringMatching(/^command:/) }])
    })

    it("gives every performed command a row of its own", async () => {
        const h = harness("accepted", admittingCompact(), performingBarriers(true).port)
        const draft = { text: "/compact keep the audit", images: [], files: [] }

        await h.application.mutate({ kind: "enqueue", draft })
        await h.application.mutate({ kind: "enqueue", draft })

        expect(h.shownRows).toHaveLength(2)
        expect(new Set(h.shownRows.map((row) => row.rowId)).size).toBe(2)
    })

    it("keeps a refused bare command out of the queue and says so", async () => {
        const barriers = performingBarriers(false)
        const h = harness("accepted", admittingCompact(), barriers.port)

        expect(
            await h.application.mutate({ kind: "enqueue", draft: { text: "/compact keep the audit", images: [], files: [] } }),
        ).toEqual({ accepted: false, result: "command_refused" })
        expect(h.runtime.getState().intake.queued).toEqual([])
        // The draft stays with the user, so nothing claims it was sent.
        expect(h.shownRows).toEqual([])
    })

    it("queues a command that arrives with a message of its own", async () => {
        const barriers = performingBarriers(true)
        const h = harness("accepted", admittingCompact("/explain then "), barriers.port)
        h.durable.resolve()

        const result = await h.application.mutate({
            kind: "enqueue",
            draft: { text: "/explain then /compact keep the audit", images: [], files: [] },
        })

        expect(result.accepted).toBe(true)
        expect(result.result).not.toBe(QUEUE_COMMAND_PERFORMED)
        expect(barriers.performed).toEqual([])
        expect(h.runtime.getState().intake.queued.map((entry) => entry.entryId)).toEqual([result.result])
        // Its admission shows the queued message; showing it here would draw it twice.
        expect(h.shownRows).toEqual([])
    })
})

describe("CanonicalInputQueueApplication", () => {
    it("refuses empty input without creating a payload or queue entry", async () => {
        const h = harness()
        expect(await h.application.mutate({ kind: "enqueue", draft: { text: "  ", images: [], files: [] } })).toEqual({
            accepted: false,
            result: "empty_input",
        })
        expect(h.runtime.getState().intake.queued).toEqual([])
        expect(h.payloads.put).not.toHaveBeenCalled()
    })

    it("accepts and durably projects input while compaction is running", async () => {
        const h = harness()
        h.setState((current) => ({
            ...current,
            flow: {
                ...current.flow,
                compaction: {
                    compactionId: "compaction-1",
                    attempt: "compaction-1:1",
                    contextRef: "context-1",
                    status: "running",
                },
            },
        }))

        const mutation = h.application.mutate({
            kind: "enqueue",
            draft: { text: "queue during compaction", images: [], files: [] },
        })
        h.durable.resolve()

        await expect(mutation).resolves.toEqual({ accepted: true, result: "entry-1" })
        await expect(h.application.project()).resolves.toEqual([
            expect.objectContaining({ id: "entry-1", text: "queue during compaction", mode: "queued", editing: false }),
        ])
    })

    it("captures the current generation after input materialization completes", async () => {
        const materialization = deferred()
        const h = harness("accepted", {
            admit: async (input) => {
                await materialization.promise
                return admittingPlainText.admit(input)
            },
        })
        const mutation = h.application.mutate({ kind: "enqueue", draft: { text: "queue me", images: [], files: [] } })
        await Promise.resolve()
        h.setState((current) => ({ ...current, generation: current.generation + 1 }))
        materialization.resolve()
        h.durable.resolve()

        await expect(mutation).resolves.toEqual({ accepted: true, result: "entry-1" })
        expect(h.runtime.submit).toHaveBeenCalledWith(expect.objectContaining({ type: "input_queue.enqueued", generation: 1 }))
    })

    it("retries with the latest generation when a concurrent generation bump rejects the first submit", async () => {
        const h = harness()
        const submitMock = vi.mocked(h.runtime.submit)
        const realSubmit = submitMock.getMockImplementation()
        if (!realSubmit) throw new Error("Expected mock submit implementation")
        let bumped = false
        submitMock.mockImplementation(async (event) => {
            if (!bumped && event.type === "input_queue.enqueued") {
                bumped = true
                h.setState((current) => ({ ...current, generation: current.generation + 1 }))
                return {
                    kind: "rejected",
                    state: h.runtime.getState(),
                    reason: "generation_mismatch",
                    diagnostic: { code: "generation_mismatch", message: "stale generation" },
                }
            }
            return realSubmit(event)
        })

        const mutation = h.application.mutate({
            kind: "enqueue",
            draft: { text: "steer across cancel boundary", images: [], files: [] },
            mode: "steering",
        })
        h.durable.resolve()

        await expect(mutation).resolves.toEqual({ accepted: true, result: "entry-1" })
        expect(h.runtime.submit).toHaveBeenCalledTimes(2)
        expect(h.runtime.submit).toHaveBeenNthCalledWith(
            1,
            expect.objectContaining({ type: "input_queue.enqueued", generation: 0, entryId: "entry-1" }),
        )
        expect(h.runtime.submit).toHaveBeenNthCalledWith(
            2,
            expect.objectContaining({ type: "input_queue.enqueued", generation: 1, entryId: "entry-1" }),
        )
    })

    it("reports stale_generation instead of missing_entry when generation_mismatch persists", async () => {
        const h = harness()
        vi.mocked(h.runtime.submit).mockResolvedValue({
            kind: "rejected",
            state: h.runtime.getState(),
            reason: "generation_mismatch",
            diagnostic: { code: "generation_mismatch", message: "stale generation" },
        })

        await expect(
            h.application.mutate({ kind: "enqueue", draft: { text: "queue me", images: [], files: [] } }),
        ).resolves.toEqual({ accepted: false, result: "stale_generation" })
    })

    it("admits a steering enqueue as steering in one event", async () => {
        const h = harness()
        const mutation = h.application.mutate({
            kind: "enqueue",
            draft: { text: "steer now", images: [], files: [] },
            mode: "steering",
        })
        h.durable.resolve()

        await expect(mutation).resolves.toEqual({ accepted: true, result: "entry-1" })
        expect(h.runtime.submit).toHaveBeenCalledOnce()
        expect(h.runtime.submit).toHaveBeenCalledWith(expect.objectContaining({ type: "input_queue.enqueued", mode: "steering" }))
        await expect(h.application.project()).resolves.toEqual([
            expect.objectContaining({ id: "entry-1", text: "steer now", mode: "steering" }),
        ])
    })

    it("reports enqueue success only after the canonical state is durable", async () => {
        const { application, durable } = harness()
        let settled = false
        const mutation = application
            .mutate({ kind: "enqueue", draft: { text: "queue me", images: [], files: [] } })
            .then((result) => {
                settled = true
                return result
            })

        await Promise.resolve()
        expect(settled).toBe(false)
        durable.resolve()
        await expect(mutation).resolves.toEqual({ accepted: true, result: "entry-1" })
        await expect(application.project()).resolves.toEqual([
            expect.objectContaining({ id: "entry-1", text: "queue me", mode: "queued", editing: false }),
        ])
    })

    it("maps durable failures and retains transport-compatible mutation outcomes", async () => {
        const failed = harness()
        const enqueue = failed.application.mutate({ kind: "enqueue", draft: { text: "queue me", images: [], files: [] } })
        failed.durable.reject(new Error("disk full"))
        await expect(enqueue).resolves.toEqual({ accepted: false, result: "persist_failed" })

        const toggled = harness()
        const created = toggled.application.mutate({ kind: "enqueue", draft: { text: "queue me", images: [], files: [] } })
        toggled.durable.resolve()
        await created
        await expect(toggled.application.mutate({ kind: "toggle_mode", entryId: "entry-1" })).resolves.toEqual({
            accepted: true,
            result: "steering",
        })
    })

    it("materializes internal model guidance separately from the delivered user row", async () => {
        const h = harness()
        const enqueue = h.application.mutate({
            kind: "enqueue",
            draft: { text: "## queued heading", images: ["image.png"], files: ["notes.md"] },
        })
        h.durable.resolve()
        await enqueue

        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())

        const delivery = h.deliverTurnEnd.mock.calls[0]?.[0]
        expect(delivery).toMatchObject({
            deliveryId: "queue:turn_end:interaction-1",
            mode: "queued",
            modelDraft: { images: ["image.png"], files: ["notes.md"] },
            presentationDraft: { text: "## queued heading", images: ["image.png"], files: ["notes.md"] },
        })
        expect(delivery?.modelDraft.text).toContain("queued heading")
        expect(delivery?.modelDraft.text).toContain("sent by the user while work was in progress")
        expect(delivery?.presentationDraft.text).not.toContain("sent by the user while work was in progress")
    })

    it("reports a dialog as awaiting input only until a delivery answers it", async () => {
        const h = harness()
        h.durable.resolve()

        expect(h.application.awaitsTurnEnd("interaction-1")).toBe(false)
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        expect(h.application.awaitsTurnEnd("interaction-1")).toBe(true)
        expect(h.application.awaitsTurnEnd("interaction-2")).toBe(false)

        // A reply carried as input is the delivery that answers the dialog.
        await h.application.mutate({ kind: "enqueue", draft: { text: "/cmd:reportbug froze", images: [], files: [] } })
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
        await vi.waitFor(() => expect(h.application.awaitsTurnEnd("interaction-1")).toBe(false))
    })

    it("keeps a pause across edits and reopening, without blocking the next queued entry", async () => {
        const h = harness()
        h.durable.resolve()
        const enqueue = (text: string) => h.application.mutate({ kind: "enqueue", draft: { text, files: [], images: [] } })
        await enqueue("held")
        await enqueue("next")
        const entryId = "entry-1"
        await h.application.mutate({ kind: "set_paused", entryId, paused: true })
        await h.application.mutate({ kind: "begin_edit", entryId })
        await h.application.mutate({ kind: "commit_edit", entryId, draft: { text: "revised", files: [], images: [] } })
        await expect(h.application.project()).resolves.toMatchObject([
            { id: entryId, text: "revised", paused: true, editing: false },
            { id: "entry-2", text: "next" },
        ])
        const snapshot = h.runtime.getState()
        const restored = hydrate({ taskId: snapshot.taskId, snapshot, journalTail: { seq: 0 }, openReason: "resume" })
        expect(restored.state.intake.queued[0].queue?.paused).toBe(true)
        expect(selectRetainedQueueEntryIds(restored.state.intake, "turn_end")).toEqual(["entry-2"])
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
        expect(h.deliverTurnEnd.mock.calls[0][0].presentationDraft.text).toBe("next")
    })

    it("resumes steering in place without clearing an edit or changing a reserved delivery", async () => {
        const h = harness()
        h.durable.resolve()
        for (const text of ["first", "second"]) {
            await h.application.mutate({ kind: "enqueue", mode: "steering", draft: { text, images: [], files: [] } })
        }
        const entryId = "entry-1"
        const batch = () => selectRetainedQueueEntryIds(h.runtime.getState().intake, "tool_round")
        const pause = (paused: boolean) => h.application.mutate({ kind: "set_paused", entryId, paused })
        await pause(true)
        await pause(true)
        expect(batch()).toEqual(["entry-2"])
        await h.application.mutate({ kind: "begin_edit", entryId })
        await pause(false)
        expect(batch()).toEqual(["entry-2"])
        await h.application.mutate({ kind: "cancel_edit", entryId })
        expect(batch()).toEqual([entryId, "entry-2"])
        const gate = h.gateFor("input_queue.delivery_reserved")
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.runtime.getState().intake.queued[0].state).toBe("reserved"))
        await expect(pause(true)).resolves.toMatchObject({ accepted: false })
        gate.resolve()
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
        expect(h.deliverTurnEnd.mock.calls[0][0].presentationDraft.text).toBe("first\n\nsecond")
    })

    it("wraps a steering batch with one shared instruction and one ordered message block per entry", async () => {
        const h = harness()
        h.durable.resolve()
        for (const text of ["BATCH_FIRST", "BATCH_SECOND"]) {
            const created = await h.application.mutate({ kind: "enqueue", draft: { text, images: [], files: [] } })
            if (!created.accepted) throw new Error("Enqueue failed")
            await h.application.mutate({ kind: "toggle_mode", entryId: created.result })
        }
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
        const batch = h.deliverTurnEnd.mock.calls[0][0]
        expect(batch.entries.map((entry) => entry.entryId)).toEqual(["entry-1", "entry-2"])
        expect(batch.modelDraft.text.match(/sent by the user while work was in progress/g)).toHaveLength(1)
        expect(batch.modelDraft.text.match(/<user_message>/g)).toHaveLength(2)
        expect(batch.modelDraft.text.indexOf("BATCH_FIRST")).toBeLessThan(batch.modelDraft.text.indexOf("BATCH_SECOND"))
        expect(batch.presentationDraft.text).toBe("BATCH_FIRST\n\nBATCH_SECOND")
    })

    it("does not materialize or deliver before its own reservation receipt becomes durable", async () => {
        const h = harness()
        h.durable.resolve()
        await h.application.mutate({ kind: "enqueue", draft: { text: "receipt owned", images: [], files: [] } })
        const gate = h.gateFor("input_queue.delivery_reserved")
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.runtime.getState().intake.queued[0]?.state).toBe("reserved"))
        expect(h.deliverTurnEnd).not.toHaveBeenCalled()
        expect(h.payloads.read).not.toHaveBeenCalled()
        gate.resolve()
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
    })

    it("never locally rolls back or sends a reservation whose durable receipt failed", async () => {
        const h = harness()
        h.durable.resolve()
        await h.application.mutate({ kind: "enqueue", draft: { text: "withheld", images: [], files: [] } })
        const gate = h.gateFor("input_queue.delivery_reserved")
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.runtime.getState().intake.queued[0]?.state).toBe("reserved"))
        gate.reject(new Error("reservation write failed"))
        await vi.waitFor(() => expect(h.runtime.submit).toHaveBeenCalledTimes(2))
        expect(h.deliverTurnEnd).not.toHaveBeenCalled()
        expect(h.runtime.getState().intake.queued[0]?.state).toBe("reserved")
    })

    it.each([
        "payload",
        "receiver",
    ] as const)("releases a pre-response %s exception through the canonical event", async (stage) => {
        const h = harness()
        h.durable.resolve()
        await h.application.mutate({ kind: "enqueue", draft: { text: "recover me", images: [], files: [] } })
        if (stage === "payload") vi.mocked(h.payloads.read).mockRejectedValueOnce(new Error("payload read failed"))
        else h.deliverTurnEnd.mockRejectedValueOnce(new Error("receiver failed"))
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() =>
            expect(h.runtime.submit).toHaveBeenCalledWith(
                expect.objectContaining({ type: "input_queue.delivery_released", generation: 0 }),
            ),
        )
        expect(h.runtime.getState().intake.queued[0]?.state).toBe("released")
        await expect(h.application.project()).resolves.toEqual([expect.objectContaining({ text: "recover me" })])
    })

    it("does not release or retry a response whose durable outcome is unknown", async () => {
        const h = harness("uncertain")
        h.durable.resolve()
        await h.application.mutate({ kind: "enqueue", draft: { text: "not twice", images: [], files: [] } })
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
        await h.application.mutate({ kind: "enqueue", draft: { text: "next", images: [], files: [] } })
        expect(h.deliverTurnEnd).toHaveBeenCalledOnce()
        expect(
            vi
                .mocked(h.runtime.submit)
                .mock.calls.flat()
                .some((event) => event.type === "input_queue.delivery_released"),
        ).toBe(false)
    })

    it("uses the reservation generation when releasing a late exception after cancel", async () => {
        const h = harness()
        h.durable.resolve()
        await h.application.mutate({ kind: "enqueue", draft: { text: "cancel me", images: [], files: [] } })
        const gate = deferred()
        vi.mocked(h.payloads.read).mockImplementationOnce(async () => {
            await gate.promise
            throw new Error("late read failure")
        })
        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.payloads.read).toHaveBeenCalledOnce())
        await h.runtime.submit({ type: "user.cancel", generation: 0, haltId: "cancel-1" })
        gate.resolve()
        await vi.waitFor(() =>
            expect(h.runtime.submit).toHaveBeenCalledWith(
                expect.objectContaining({ type: "input_queue.delivery_released", generation: 0 }),
            ),
        )
        expect(h.runtime.getState().generation).toBe(1)
        expect(h.deliverTurnEnd).not.toHaveBeenCalled()
    })

    it("releases a reservation when the causal dialog response fails", async () => {
        const h = harness("failed")
        const enqueue = h.application.mutate({ kind: "enqueue", draft: { text: "try later", images: [], files: [] } })
        h.durable.resolve()
        await enqueue

        h.application.onTurnEndAwaiting({ turnId: "turn-1", interactionId: "interaction-1", kind: "completion" })
        await vi.waitFor(() => expect(h.deliverTurnEnd).toHaveBeenCalledOnce())
        await vi.waitFor(async () => {
            await expect(h.application.project()).resolves.toEqual([
                expect.objectContaining({ id: "entry-1", text: "try later" }),
            ])
        })
    })
})
