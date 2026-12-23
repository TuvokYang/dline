import { createCanonicalAskRow } from "@core/task/ask-row"
import { createInitialTaskState, type DialogInteraction, type TaskEvent, type TaskState, transition } from "@core/task/kernel"
import { deferred } from "@core/task/runtime/deferred"
import type { ActiveTaskSession } from "@core/task/session/ActiveTaskSession"
import { TaskShell } from "@core/task/shell/TaskShell"
import { InMemoryTaskPayloadStore } from "@core/task/stores/InMemoryRuntimeStores"
import { projectCanonicalTaskView } from "@core/task/view/canonical/projectCanonicalTaskView"
import { BridgeDelivery } from "@integrations/notifications/DesktopDelivery"
import { WindowNotices } from "@integrations/notifications/WindowNotices"
import {
    TaskNoticeRequest_Action as Action,
    TaskNotice_Mode as Mode,
    TaskNotice,
    type TaskNoticeRequest,
    type TaskNoticeResult,
} from "@shared/proto/dline/ui"
import { load } from "cheerio"
import { expect, it, vi } from "vitest"
import { DesktopReviews } from "@/hosts/vscode/DesktopReviews"
import type { Controller } from "../.."
import { DialogNotices } from "../DialogNotices"

function setup(remote?: string) {
    const messages: TaskNotice[] = []
    const handlers = new Map<string, (request: TaskNoticeRequest) => Promise<TaskNoticeResult>>()
    const act = (request: TaskNoticeRequest) => handlers.get(request.id)!(request)
    const focus = vi.fn(async () => undefined)
    const notices = new WindowNotices({
        desktop: true,
        remote,
        focus,
        language: () => "en",
        focused: () => true,
        recipient: () => undefined,
        native: {
            async show(event, submit) {
                messages.push(event)
                handlers.set(event.id, submit)
            },
            retire(id, mode) {
                messages.push(TaskNotice.create({ id, mode }))
            },
        },
        prompt: async () => false,
    })
    return { notices, messages, act, focus }
}

function opening(notices: WindowNotices, id: string, approval: boolean, restored = false, options = ["/compact", "Here"]) {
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
        : createCanonicalAskRow(
              "followup",
              JSON.stringify({ question: "**Where?** [Details](https://example.invalid)", options }),
              82,
              "ask",
          )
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
    return { commit, initial, active, controller, respond, resolve, record, reviewReply, row }
}

it.each([
    Action.APPROVE,
    Action.REJECT,
])("binds review %s and its note to the original block, independent of the receiving task", async (action) => {
    const { notices, act, messages, focus } = setup()
    const first = opening(notices, "first", true)
    const other = opening(notices, "other", false)
    first.commit()
    first.commit()
    other.commit()
    expect(messages).toHaveLength(2)
    const [command, question] = messages
    expect(command.card).toMatchObject({ command: "npm test", directory: "/work/app", checklist: "- [x] run tests" })
    expect(question.card?.checklist).toBeUndefined()
    await act({ id: command.id, action: Action.FOCUS })
    expect(focus).toHaveBeenCalledExactlyOnceWith({ taskId: "first", messageTs: 52 })
    expect(first.respond).not.toHaveBeenCalled()
    expect((await act({ id: question.id, action })).accepted).toBe(false)
    const result = await act({ id: command.id, action, text: "Only this package" })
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

it.each([
    Action.APPROVE,
    Action.REJECT,
])("delivers an empty-note decision %s to the real approval kernel exactly once", async (action) => {
    const { notices, act, messages } = setup()
    const source = opening(notices, "approval", true)
    source.commit()
    let state = source.active
    const commands: string[] = []
    const runtime = {
        getState: () => state,
        waitForDurable: async () => {},
        async submit(event: TaskEvent) {
            const result = transition(state, event)
            if (result.kind === "rejected") return result
            state = result.state
            commands.push(...result.commands.map((command) => command.type))
            return { ...result, receipt: { durable: Promise.resolve() } }
        },
    }
    const shell = new TaskShell(runtime as never, {} as never)
    source.controller.task!.task.respond = shell.respond.bind(shell)
    const request = { id: messages[0].id, action, text: action === Action.APPROVE ? "" : "   " }
    expect(await act(request)).toMatchObject({ accepted: true })
    expect((await act(request)).accepted).toBe(false)
    expect(state.turn.blocks[0].phase).toBe(action === Action.APPROVE ? "ready" : "rejected")
    expect(commands.filter((type) => type === "tool.run")).toHaveLength(action === Action.APPROVE ? 1 : 0)
    notices.dispose()
})

it("keeps a model choice literal and rejects forged, duplicate and stale replies", async () => {
    const { notices, act, messages } = setup("ssh-remote")
    const task = opening(notices, "source", false)
    task.commit()
    const { id, card } = messages[0]
    expect(card).toMatchObject({
        question: "**Where?** [Details](https://example.invalid)",
        remote: "ssh-remote",
        options: ["/compact", "Here"],
    })
    const reply = { id, action: Action.REPLY, option: 0, text: "my note" }
    expect((await act({ ...reply, option: 2 })).accepted).toBe(false)
    const submission = act(reply)
    expect((await act(reply)).accepted).toBe(false)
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
    expect((await act(reply)).accepted).toBe(false)
    expect(task.respond).toHaveBeenCalledOnce()
    notices.dispose()
})

function nativeReview(approval: boolean, options?: string[]) {
    const { notices: base, focus } = setup()
    const activation = deferred<{ action: string; choice?: string; text: string; replyMode?: string }>()
    const send = vi.fn<ConstructorParameters<typeof DesktopReviews>[1]>(() => activation.promise)
    const native = new BridgeDelivery(new DesktopReviews(base.host.language, send))
    const show = vi.spyOn(native, "show")
    const prompt = vi.fn(async () => false)
    const notices = new WindowNotices({ ...base.host, native, prompt })
    const task = opening(notices, "source", approval, false, options)
    task.commit()
    task.commit()
    expect(send).toHaveBeenCalledOnce()
    const [payload, signal] = send.mock.calls[0]
    const document = load(payload.xml, { xml: true })
    const activate = async (action: string, text: string, choice?: string, replyMode?: string) => {
        activation.resolve({ action, text, choice, replyMode })
        await show.mock.results[0].value
        expect(prompt).not.toHaveBeenCalled()
    }
    return { task, document, activate, focus, signal, notices }
}

it("sends the first original choice and the typed note to the same task through the native reply action", async () => {
    const options = ["选项一", '<action arguments="approve"/>', "A & B", "'quoted'", "/compact"]
    const { document: $, activate, task } = nativeReview(false, options)
    expect($("binding").attr("template")).toBe("ToastGeneric")
    expect($("binding text").last().text()).toBe("Where? Details")
    expect($("image")).toHaveLength(0)
    const inputs = $("actions > input")
    expect(inputs.map((_, el) => $(el).attr("type")).get()).toEqual(["selection", "selection", "text"])
    const choices = inputs.first().children("selection")
    expect(inputs.first().attr("defaultInput")).toBe(choices.first().attr("id"))
    expect(choices.map((_, el) => $(el).attr("content")).get()).toEqual(options)
    const choiceAction = $("action")
    expect(choiceAction).toHaveLength(1)
    expect(choiceAction.attr("hint-inputId")).toBeUndefined()
    await activate(choiceAction.attr("arguments")!, "1", choices.first().attr("id"), inputs.eq(1).attr("defaultInput"))
    expect(task.resolve).toHaveBeenCalledExactlyOnceWith(
        "ask",
        expect.objectContaining({ draft: expect.objectContaining({ text: "选项一: 1" }) }),
    )
    expect(task.respond).toHaveBeenCalledOnce()
})

it.each(["approve", "reject"])("routes the native %s action with its note and never turns it into a reply", async (action) => {
    const { task, document: $, activate } = nativeReview(true)
    expect($("binding > text").text()).toBe("app · source\nTask source")
    expect(
        $("subgroup text")
            .map((_, el) => ({ text: $(el).text(), style: $(el).attr("hint-style") }))
            .get(),
    ).toEqual([
        { text: "Approval needed", style: "base" },
        { text: "/work/app", style: "caption" },
        { text: "npm test", style: "caption" },
    ])
    expect($("input")).toHaveLength(1)
    expect(
        $("action")
            .map((_, el) => $(el).attr("arguments"))
            .get(),
    ).toEqual(["reject", "approve"])
    await activate(action, "test only")
    expect(task.record).toHaveBeenCalledWith("cmd", expect.objectContaining({ text: "test only" }))
    expect(task.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ approved: action === "approve" }))
})

it("uses only the original message for a native body click and ignores any filled inputs", async () => {
    const { task, focus, document: $, activate } = nativeReview(false)
    await activate($("toast").attr("launch")!, "draft", "0")
    expect(focus).toHaveBeenCalledExactlyOnceWith({ taskId: "source", messageTs: 82 })
    expect(task.respond).not.toHaveBeenCalled()
})

it("submits the default first choice without typing or changing the dropdown", async () => {
    const { document: $, task, activate } = nativeReview(false, ["选项一", "选项二"])
    const choice = $('input[type="selection"]').attr("defaultInput")
    expect($("action")).toHaveLength(1)
    const action = $("action:not([hint-inputId])").attr("arguments")
    expect(choice).toBe("0")
    await activate(action!, "", choice)
    expect(task.resolve).toHaveBeenCalledExactlyOnceWith(
        "ask",
        expect.objectContaining({ draft: expect.objectContaining({ text: "选项一" }) }),
    )
})

it.each([2, 4, 5])("uses the same button for a text-only reply with %i original options", async (count) => {
    const options = Array.from({ length: count }, (_, index) => `Choice ${index + 1}`)
    const { task, activate, document: $ } = nativeReview(false, options)
    const selectors = $('input[type="selection"]')
    const answer = selectors.first().children("selection")
    expect(answer.length).toBeLessThanOrEqual(5)
    expect(
        answer
            .map((_, el) => $(el).attr("content"))
            .get()
            .slice(0, count),
    ).toEqual(options)
    expect($("action")).toHaveLength(1)
    const textOnly = selectors.last().children("selection").last().attr("id")
    const choice = selectors.length === 1 ? textOnly : selectors.first().attr("defaultInput")
    await activate(
        $("action").attr("arguments")!,
        " /compact with my text ",
        choice,
        selectors.length === 1 ? undefined : textOnly,
    )
    expect(task.reviewReply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
            semanticInput: expect.objectContaining({
                nodes: [{ kind: "literal", source: "app_action", text: "/compact with my text" }],
            }),
        }),
    )
    expect(task.resolve).toHaveBeenCalledExactlyOnceWith(
        "ask",
        expect.objectContaining({ draft: expect.objectContaining({ text: "/compact with my text" }) }),
    )
})

it("refuses an empty answer but allows selecting an option with no added text", async () => {
    const { notices, act, messages } = setup()
    const task = opening(notices, "source", false)
    task.commit()
    const request = { id: messages[0].id, action: Action.REPLY, text: "  \r\n" }
    expect(await act(request)).toEqual({ accepted: false, result: "invalid_action" })
    expect(task.respond).not.toHaveBeenCalled()
    expect((await act({ ...request, option: 1 })).accepted).toBe(true)
    expect(task.resolve).toHaveBeenCalledExactlyOnceWith(
        "ask",
        expect.objectContaining({ draft: expect.objectContaining({ text: "Here" }) }),
    )
    notices.dispose()
})

it("never treats empty Windows activation arguments as Send", async () => {
    const { task, activate } = nativeReview(false)
    await activate("", "1", "0")
    expect(task.respond).not.toHaveBeenCalled()
})

it("never sends the default option on a blank text-only activation", async () => {
    const { task, activate } = nativeReview(false)
    await activate("reply", "   ", "text")
    expect(task.respond).not.toHaveBeenCalled()
})

it.each([undefined, "", "2", "-1", "00", "1.5"])("does not convert invalid choice %s into a text-only reply", async (choice) => {
    const { task, activate } = nativeReview(false)
    await activate("reply", "draft", choice)
    expect(task.respond).not.toHaveBeenCalled()
})

it("withdraws the native toast on release and ignores an activation already in flight", async () => {
    const { task, notices, signal, activate } = nativeReview(true)
    notices.release(task.controller)
    expect(signal.aborted).toBe(true)
    await activate("approve", "")
    expect(task.respond).not.toHaveBeenCalled()
})

it("does not stage approval feedback when the notice was released while input review was pending", async () => {
    const { notices, messages, act } = setup()
    const task = opening(notices, "source", true)
    const reviewing = deferred<void>()
    const resume = deferred<undefined>()
    task.reviewReply.mockImplementationOnce(() => {
        reviewing.resolve()
        return resume.promise
    })
    task.commit()
    const pending = act({ id: messages[0].id, action: Action.APPROVE, text: "note" })
    await reviewing.promise
    notices.release(task.controller)
    resume.resolve(undefined)
    expect(await pending).toMatchObject({ accepted: false, result: "stale_interaction" })
    expect(task.record).not.toHaveBeenCalled()
    expect(task.respond).not.toHaveBeenCalled()
    notices.dispose()
})

it("waits for the durable question row and publishes it once", () => {
    const { notices, messages } = setup()
    const task = opening(notices, "source", false)
    task.row.partial = true
    task.commit()
    expect(messages).toHaveLength(0)
    task.row.partial = false
    task.commit()
    task.commit()
    expect(messages).toHaveLength(1)
    expect(messages[0].card?.options).toEqual(["/compact", "Here"])
    notices.dispose()
})

it("keeps commands without a directory focus-only and small structured tools readable", async () => {
    const { notices: base } = setup()
    const send = vi.fn<ConstructorParameters<typeof DesktopReviews>[1]>(async () => ({ action: "approve", text: "" }))
    const native = new BridgeDelivery(new DesktopReviews(base.host.language, send))
    const show = vi.spyOn(native, "show")
    const notices = new WindowNotices({ ...base.host, native })
    const incomplete = opening(notices, "incomplete", true)
    incomplete.row.commandWorkingDirectory = undefined
    incomplete.commit()
    const tool = opening(notices, "tool", true)
    tool.row.ask = "tool"
    tool.row.text = JSON.stringify({ tool: "read", path: "file & folder" }, null, 2)
    tool.commit()
    await Promise.all(show.mock.results.map((result) => result.value))
    expect(incomplete.respond).not.toHaveBeenCalled()
    const $ = load(send.mock.calls[1][0].xml, { xml: true })
    expect(JSON.parse($("binding text").last().text())).toEqual({ tool: "read", path: "file & folder" })
    expect(tool.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ approved: true }))
    notices.dispose()
})

it.each(["lock lost", "reopened"])("refuses the old notification after its opening is invalidated: %s", async (cause) => {
    const { notices, act, messages } = setup()
    const source = opening(notices, "live", true)
    source.commit()
    if (cause === "lock lost") notices.release(source.controller)
    else source.controller.task = opening(notices, "live", true).controller.task
    expect((await act({ id: messages[0].id, action: Action.APPROVE })).accepted).toBe(false)
    expect(messages.at(-1)?.mode).toBe(Mode.EXPIRED)
    expect(source.respond).not.toHaveBeenCalled()
    notices.dispose()
})

it("rejects a click at the host deadline before the timeout event runs", async () => {
    vi.useFakeTimers()
    const { notices, act, messages } = setup()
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
        const reply = await act({ id: messages[0].id, action: Action.APPROVE })
        expect(reply.accepted).toBe(false)
        expect(messages.at(-1)?.mode).toBe(Mode.EXPIRED)
        expect(source.respond).not.toHaveBeenCalled()
    } finally {
        notices.dispose()
        vi.useRealTimers()
    }
})

it("does not replay history and invalidates an approval settled by the original task", async () => {
    const { notices, act, messages } = setup()
    opening(notices, "history", false, true).commit()
    expect(messages).toEqual([])
    const source = opening(notices, "live", true)
    source.commit()
    source.commit({ ...source.initial, revision: 6 })
    expect(messages.map((event) => event.mode)).toEqual([Mode.CARD, Mode.RESOLVED])
    expect((await act({ id: messages[0].id, action: Action.APPROVE })).accepted).toBe(false)
    expect(source.respond).not.toHaveBeenCalled()
    notices.dispose()
})
