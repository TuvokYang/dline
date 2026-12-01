import { describe, expect, it } from "vitest"
import { createInitialTaskState, type TaskEvent, type TaskState, type TransitionResult, transition } from ".."

function accepted(result: TransitionResult): Extract<TransitionResult, { kind: "accepted" }> {
    if (result.kind !== "accepted") throw new Error(`${result.reason}: ${result.diagnostic.message}`)
    return result
}

function apply(state: TaskState, ...events: readonly TaskEvent[]): TaskState {
    return events.reduce((current, event) => accepted(transition(current, event)).state, state)
}

const COMPACTION_ID = "compaction:1"
const ATTEMPT = `${COMPACTION_ID}:1`

interface ContinuationOptions {
    /** Whether the run was asked to carry the task on, as `/compact` alone does. */
    readonly continuesAfter?: boolean
    /** The flow phase the command was typed in. */
    readonly phase?: "running" | "completed" | "waiting"
    /** The dialog that was on screen when the command was typed. */
    readonly dialogKind?: "completion" | "followup"
}

/** A task whose compaction run is in flight, plus whatever was waiting on screen. */
function compacting(options: ContinuationOptions = {}): TaskState {
    const base: TaskState = { ...createInitialTaskState("task-1"), flow: { phase: options.phase ?? "running" } }
    const withDialog = options.dialogKind
        ? apply(base, {
              type: "dialog.requested",
              generation: 0,
              interactionId: "dialog-1",
              turnId: "turn-previous",
              kind: options.dialogKind,
              presentationRef: "presentation",
              actionRules: [{ actionId: "reply", payloadPolicy: "draft" }],
          })
        : base
    return apply(
        withDialog,
        {
            type: "compaction.requested",
            generation: 0,
            compactionId: COMPACTION_ID,
            attempt: ATTEMPT,
            contextRef: "ctx",
            ...(options.continuesAfter ? { continuesAfter: true } : {}),
        },
        { type: "compaction.started", generation: 0, compactionId: COMPACTION_ID, attempt: ATTEMPT },
    )
}

const COMPLETED: TaskEvent = {
    type: "compaction.completed",
    generation: 0,
    compactionId: COMPACTION_ID,
    attempt: ATTEMPT,
    resultRef: "summary:1",
}

function roundCommands(result: TransitionResult) {
    return accepted(result).commands.filter((command) => command.type === "compose.round")
}

describe("a /compact that carries the task on", () => {
    it("opens the round the summary is carried by, without the guidance the user typed", () => {
        const result = transition(compacting({ continuesAfter: true }), COMPLETED)

        expect(roundCommands(result)).toEqual([expect.objectContaining({ type: "compose.round", admittedEntryIds: [] })])
        // The guidance belongs to the summary request; nothing of it reaches the round.
        expect(JSON.stringify(roundCommands(result))).not.toContain("keep listening")
    })

    it("retires the completion the user answered, so the task goes on instead of offering a new task", () => {
        const result = accepted(
            transition(compacting({ continuesAfter: true, phase: "completed", dialogKind: "completion" }), COMPLETED),
        )

        expect(result.state.dialog.primary).toBeUndefined()
        expect(result.state.flow.phase).toBe("waiting")
        expect(roundCommands(result)).toHaveLength(1)
    })

    it("keeps a question that is still the user's to answer", () => {
        const result = accepted(transition(compacting({ continuesAfter: true, dialogKind: "followup" }), COMPLETED))

        expect(result.state.dialog.primary).toMatchObject({ interactionId: "dialog-1", kind: "followup" })
        expect(roundCommands(result)).toHaveLength(0)
    })

    it("leaves an automatic run to the round that needed the room", () => {
        const result = accepted(transition(compacting({ phase: "completed", dialogKind: "completion" }), COMPLETED))

        expect(roundCommands(result)).toHaveLength(0)
        expect(result.state.dialog.primary).toMatchObject({ kind: "completion" })
        expect(result.state.flow.phase).toBe("completed")
    })

    it("does not continue a task the user stopped", () => {
        const stopping = accepted(
            transition(compacting({ continuesAfter: true, phase: "completed", dialogKind: "completion" }), {
                type: "user.cancel",
                generation: 0,
                haltId: "halt-1",
            }),
        ).state

        expect(roundCommands(transition(stopping, { ...COMPLETED, completionCommitted: true }))).toHaveLength(0)
    })
})
