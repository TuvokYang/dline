import type { ExtensionState } from "@shared/ExtensionMessage"
import { afterEach, describe, expect, it } from "vitest"
import type { Controller } from "../../index"
import { cleanupStateSubscriptions, sendStateUpdate, subscribeToState } from "../subscribeToState"

/**
 * Cost guard for one full state push.
 *
 * A push serializes the whole snapshot so the Webview can parse it, and the
 * equality guard needs a second string that differs only in the ignored
 * top-level `stateRevision`. Producing that second string by serializing the
 * snapshot again walks every field twice, including the large ones this
 * workstream exists to keep off the main thread. Both strings must come from a
 * single traversal of the snapshot.
 *
 * The oracle is a deterministic serialization counter rather than a timer: a
 * `toJSON` that records its own invocations reports exactly how often the
 * snapshot was walked, independent of machine speed.
 */

interface StreamedPayload {
    stateJson: string
}

/** Counts how often the snapshot reaches one deliberately expensive field. */
function createSerializationCounter(contents: string): {
    field: unknown
    countSerializations: () => number
    reset: () => void
} {
    let serializations = 0
    const field = {
        toJSON() {
            serializations++
            return { contents }
        },
    }
    return {
        field,
        countSerializations: () => serializations,
        reset: () => {
            serializations = 0
        },
    }
}

function createState(overrides: Partial<ExtensionState> = {}): ExtensionState {
    return {
        stateRevision: 1,
        isNewUser: false,
        welcomeViewCompleted: true,
        onboardingModels: undefined,
        ...overrides,
    } as ExtensionState
}

function createController(): Controller {
    return {
        isUiAttached: () => true,
        getAccountUsage: () => undefined,
        task: undefined,
    } as unknown as Controller
}

/** Subscribe one stream and return everything it receives. */
async function attachSubscriber(controller: Controller, state: ExtensionState): Promise<StreamedPayload[]> {
    const received: StreamedPayload[] = []
    const target = controller as unknown as {
        getStateToPostToWebview(): Promise<ExtensionState>
        isStateCurrent(revision: number): boolean
    }
    target.getStateToPostToWebview = async () => state
    target.isStateCurrent = () => true

    await subscribeToState(controller, {} as never, async (payload: StreamedPayload) => {
        received.push(payload)
    })
    return received
}

describe("full state serialization cost", () => {
    let controller: Controller

    afterEach(() => {
        cleanupStateSubscriptions(controller)
    })

    it("walks the snapshot once for both the wire payload and the equality identity", async () => {
        controller = createController()
        const counter = createSerializationCounter("payload")
        const received = await attachSubscriber(controller, createState())
        counter.reset()

        await sendStateUpdate(
            controller,
            createState({ stateRevision: 2, currentFocusChainChecklist: counter.field as never }),
            undefined,
            { immediate: true },
        )

        expect(received).toHaveLength(2)
        // The wire payload still carries the real revision and the real field.
        expect(JSON.parse(received[1].stateJson)).toMatchObject({
            stateRevision: 2,
            currentFocusChainChecklist: { contents: "payload" },
        })
        expect(counter.countSerializations()).toBe(1)
    })

    it("keeps the equality identity exact while the payload carries the real revision", async () => {
        controller = createController()
        const counter = createSerializationCounter("payload")
        const received = await attachSubscriber(controller, createState())
        counter.reset()

        await sendStateUpdate(
            controller,
            createState({ stateRevision: 2, currentFocusChainChecklist: counter.field as never }),
            undefined,
            { immediate: true },
        )
        const afterFirst = received.length
        counter.reset()

        // Only the ignored top-level revision moved, so nothing is delivered and
        // the snapshot is still walked no more than once to establish that.
        await sendStateUpdate(
            controller,
            createState({ stateRevision: 3, currentFocusChainChecklist: counter.field as never }),
            undefined,
            { immediate: true },
        )

        expect(received).toHaveLength(afterFirst)
        expect(counter.countSerializations()).toBe(1)
    })

    it("ignores a revision-like sequence inside escaped text instead of the real top-level revision", async () => {
        controller = createController()
        const text = 'log: "stateRevision":7 and \\"stateRevision\\":8'
        const received = await attachSubscriber(controller, createState({ checkpointManagerErrorMessage: text }))
        await sendStateUpdate(controller, createState({ stateRevision: 2, checkpointManagerErrorMessage: text }), undefined, {
            immediate: true,
        })
        const afterFirst = received.length

        // A rewrite that normalized the sequence inside the string would leave the
        // real top-level revision in the identity and deliver this equal payload.
        await sendStateUpdate(controller, createState({ stateRevision: 3, checkpointManagerErrorMessage: text }), undefined, {
            immediate: true,
        })
        expect(received).toHaveLength(afterFirst)
        expect(JSON.parse(received[afterFirst - 1].stateJson).checkpointManagerErrorMessage).toBe(text)

        // Text that differs after the sequence is still a real change.
        await sendStateUpdate(
            controller,
            createState({ stateRevision: 4, checkpointManagerErrorMessage: `${text}!` }),
            undefined,
            { immediate: true },
        )
        expect(received).toHaveLength(afterFirst + 1)
    })

    it("still treats a nested revision as part of the snapshot", async () => {
        controller = createController()
        const createNested = (nestedRevision: number, topRevision: number) =>
            createState({
                stateRevision: topRevision,
                taskViewState: {
                    taskId: "task-1",
                    stateRevision: nestedRevision,
                    input: { enabled: true, acceptsText: true, acceptsImages: true, acceptsFiles: true, enterAction: "reply" },
                    footer: { actions: [] },
                } as never,
            })
        const received = await attachSubscriber(controller, createNested(10, 1))
        await sendStateUpdate(controller, createNested(10, 2), undefined, { immediate: true })
        const afterFirst = received.length

        await sendStateUpdate(controller, createNested(11, 3), undefined, { immediate: true })

        expect(received).toHaveLength(afterFirst + 1)
        expect(JSON.parse(received[afterFirst].stateJson).taskViewState.stateRevision).toBe(11)
    })

    it("keeps omitted undefined fields and key order in both forms", async () => {
        controller = createController()
        const state = createState({ stateRevision: 2, taskTitleMessage: undefined } as never)
        const received = await attachSubscriber(controller, createState())
        await sendStateUpdate(controller, state, undefined, { immediate: true })
        const afterFirst = received.length

        const wire = received[afterFirst - 1].stateJson
        expect(wire).not.toContain("taskTitleMessage")
        expect(wire.startsWith('{"stateRevision":2,')).toBe(true)

        await sendStateUpdate(controller, { ...state, stateRevision: 3 }, undefined, { immediate: true })
        expect(received).toHaveLength(afterFirst)
    })
})
