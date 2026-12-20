import { createCanonicalAskRow } from "@core/task/ask-row"
import { createInitialTaskState, type DialogInteraction, type TaskState } from "@core/task/kernel"
import type { ActiveTaskSession } from "@core/task/session/ActiveTaskSession"
import { InMemoryTaskPayloadStore } from "@core/task/stores/InMemoryRuntimeStores"
import { projectCanonicalTaskView } from "@core/task/view/canonical/projectCanonicalTaskView"
import { WindowNotices } from "@integrations/notifications/WindowNotices"
import { TaskNoticeRequest_Action as Action, TaskNotice_Mode as Mode, type TaskNotice } from "@shared/proto/dline/ui"
import { expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { DialogNotices } from "../DialogNotices"

function setup(remote?: string) {
    const messages: TaskNotice[] = []
    const receiver = {} as Controller
    const focus = vi.fn(async () => undefined)
    const notices = new WindowNotices({
        desktop: true,
        remote,
        focus,
        language: () => "en",
        focused: () => true,
        recipient: () => receiver,
        reveal: async () => receiver,
        prompt: async () => false,
    })
    notices.subscribe(receiver, async (event) => {
        messages.push(event)
    })
    return { notices, messages, receiver, focus }
}

function opening(notices: WindowNotices, id: string, approval: boolean, restored = false) {
    const initial = createInitialTaskState(id)
    const dialog: DialogInteraction = {
        kind: approval ? "tool_approval" : "followup",
        turnId: "turn",
        interactionId: "ask",
        createdRevision: 3,
        receiverGeneration: 1,
        presentationRef: "not-the-contents",
        status: "awaiting",
        actionRules: (approval ? ["approve", "reject"] : ["reply"]).map((actionId) => ({ actionId, payloadPolicy: "draft" })),
        ...(approval ? { blockId: "cmd" } : {}),
    }
    const active: TaskState = {
        ...initial,
        revision: 5,
        generation: 1,
        dialog: approval ? { approvalsByBlock: { cmd: dialog } } : { primary: dialog, approvalsByBlock: {} },
        turn: {
            ...initial.turn,
            turnId: "turn",
            manualApprovalBlockIds: approval ? ["cmd"] : [],
            blocks: approval
                ? [
                      {
                          blockId: "cmd",
                          index: 0,
                          phase: "awaiting_approval",
                          lanes: [],
                          attempt: "one",
                          turnEnding: false,
                          invocationRef: "run",
                      },
                  ]
                : [],
        },
    }
    let state = restored ? active : initial
    const row = approval
        ? createCanonicalAskRow("command", "npm test", 52, "ask", { commandLine: "npm test", workingDirectory: "/work/app" })
        : createCanonicalAskRow("followup", JSON.stringify({ question: "Where?", options: ["/compact", "Here"] }), 82, "ask")
    const respond = vi.fn(async () => ({ kind: "accepted", receipt: { durable: Promise.resolve() } }))
    const resolve = vi.fn(async () => true)
    const record = vi.fn()
    const reviewReply = vi.fn(async () => undefined)
    const session = {
        taskId: id,
        taskInstanceId: `opening-${id}`,
        writable: true,
        state: () => state,
        task: { respond },
        payloads: new InMemoryTaskPayloadStore(),
        inputs: { reviewReply },
        messages: {
            clineMessages: [row],
            durableClineMessages: [row],
            getTaskTitleMessage: () => ({ text: `Task ${id}` }),
            beginDurableClineMessage: () => ({ persistence: Promise.resolve() }),
        },
        approvalFeedback: { record, take: vi.fn(), takeOutcome: vi.fn(), recordOutcome: vi.fn() },
        owners: {
            toolState: { currentFocusChainChecklist: approval ? "- [x] run tests" : undefined },
            commandDirectory: { location: { rootPath: "/work/app" } },
            interactions: { resolve },
            toolExecution: { presentDenial: async () => undefined },
        },
    } as unknown as ActiveTaskSession
    const controller = {
        task: session,
        isUiAttached: () => true,
        stateManager: { getGlobalSettingsKey: () => ({ enableNotifications: true }) },
    } as unknown as Controller
    const observer = new DialogNotices(controller, session, notices)
    function commit(next = active) {
        state = next
        observer.committed(projectCanonicalTaskView(next))
    }
    return { commit, initial, active, controller, respond, resolve, record, reviewReply }
}

it.each([
    Action.APPROVE,
    Action.REJECT,
])("binds review %s and its note to the original block, independent of the receiving task", async (action) => {
    const { notices, receiver, messages, focus } = setup()
    const first = opening(notices, "first", true)
    const other = opening(notices, "other", false)
    first.commit()
    first.commit()
    other.commit()
    expect(messages).toHaveLength(2)
    const [command, question] = messages
    expect(command.card).toMatchObject({ command: "npm test", directory: "/work/app", checklist: "- [x] run tests" })
    expect(question.card?.checklist).toBeUndefined()
    await notices.act(receiver, { id: command.id, action: Action.FOCUS })
    expect(focus).toHaveBeenCalledExactlyOnceWith({ taskId: "first", messageTs: 52 })
    expect(first.respond).not.toHaveBeenCalled()
    expect((await notices.act(receiver, { id: question.id, action })).accepted).toBe(false)
    const result = await notices.act(receiver, { id: command.id, action, text: "Only this package" })
    expect(result.accepted).toBe(true)
    expect(first.record).toHaveBeenCalledWith("cmd", expect.objectContaining({ text: "Only this package" }))
    expect(first.respond).toHaveBeenCalledWith(
        expect.objectContaining({
            type: "approval.respond",
            taskId: "first",
            blockId: "cmd",
            approved: action === Action.APPROVE,
        }),
    )
    expect(other.respond).not.toHaveBeenCalled()
    notices.dispose()
})

it("keeps a model choice literal and rejects forged, duplicate and stale replies", async () => {
    const { notices, receiver, messages } = setup("ssh-remote")
    const task = opening(notices, "source", false)
    task.commit()
    const { id, card } = messages[0]
    expect(card).toMatchObject({ question: "Where?", remote: "ssh-remote", options: ["/compact", "Here"] })
    const reply = { id, action: Action.REPLY, option: 0, text: "my note" }
    expect((await notices.act(receiver, { ...reply, option: 2 })).accepted).toBe(false)
    const submission = notices.act(receiver, reply)
    expect((await notices.act(receiver, reply)).accepted).toBe(false)
    expect((await submission).accepted).toBe(true)
    expect(task.reviewReply).toHaveBeenCalledWith(
        expect.objectContaining({
            semanticInput: expect.objectContaining({
                nodes: [{ kind: "literal", text: "/compact: my note", source: "app_action" }],
            }),
        }),
    )
    expect(task.resolve).toHaveBeenCalledWith(
        "ask",
        expect.objectContaining({ draft: expect.objectContaining({ text: "/compact: my note" }) }),
    )
    expect((await notices.act(receiver, reply)).accepted).toBe(false)
    expect(task.respond).toHaveBeenCalledOnce()
    notices.dispose()
})

it.each(["lock lost", "reopened"])("refuses the old notification after its opening is invalidated: %s", async (cause) => {
    const { notices, receiver, messages } = setup()
    const source = opening(notices, "live", true)
    source.commit()
    if (cause === "lock lost") notices.release(source.controller)
    else source.controller.task = opening(notices, "live", true).controller.task
    expect((await notices.act(receiver, { id: messages[0].id, action: Action.APPROVE })).accepted).toBe(false)
    expect(messages.at(-1)?.mode).toBe(Mode.EXPIRED)
    expect(source.respond).not.toHaveBeenCalled()
    notices.dispose()
})

it("rejects a click at the host deadline before the timeout event runs", async () => {
    vi.useFakeTimers()
    const { notices, receiver, messages } = setup()
    try {
        const source = opening(notices, "deadline", true)
        const { active } = source
        const configuration = { enabled: true, automatic: true, modeRevocation: 0, automaticRevocation: 0 }
        const deadline = { ...configuration, kind: "command_approval" as const, deadlineAt: Date.now() + 100 }
        source.commit({
            ...active,
            flow: { ...active.flow, phase: "waiting" },
            away: { configuration },
            dialog: { approvalsByBlock: { cmd: { ...active.dialog.approvalsByBlock.cmd, deadline } } },
        })
        vi.setSystemTime(deadline.deadlineAt)
        const reply = await notices.act(receiver, { id: messages[0].id, action: Action.APPROVE })
        expect(reply.accepted).toBe(false)
        expect(messages.at(-1)?.mode).toBe(Mode.EXPIRED)
        expect(source.respond).not.toHaveBeenCalled()
    } finally {
        notices.dispose()
        vi.useRealTimers()
    }
})

it("does not replay history and invalidates an approval settled by the original task", async () => {
    const { notices, receiver, messages } = setup()
    opening(notices, "history", false, true).commit()
    expect(messages).toEqual([])
    const source = opening(notices, "live", true)
    source.commit()
    source.commit({ ...source.initial, revision: 6 })
    expect(messages.map((event) => event.mode)).toEqual([Mode.CARD, Mode.RESOLVED])
    expect((await notices.act(receiver, { id: messages[0].id, action: Action.APPROVE })).accepted).toBe(false)
    expect(source.respond).not.toHaveBeenCalled()
    notices.dispose()
})
