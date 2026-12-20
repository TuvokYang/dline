import type { Controller } from "@core/controller"
import {
    TaskNoticeRequest_Action as Action,
    TaskNotice_Mode as Mode,
    type TaskNotice,
    TaskNoticeCard,
} from "@shared/proto/dline/ui"
import { afterEach, expect, it, vi } from "vitest"
import { HostProvider } from "@/hosts/host-provider"
import { setNotificationExecaForTesting, showSystemNotification } from ".."
import { type NoticeHost, WindowNotices } from "../WindowNotices"

const target = { taskId: "source", messageTs: 43 }
const receiver = {} as Controller
const second = {} as Controller
function setup(remote?: string) {
    const messages: TaskNotice[] = []
    const host: NoticeHost = {
        remote,
        desktop: true,
        language: () => "en",
        focused: () => false,
        recipient: (accept) => [receiver, second].find(accept),
        reveal: async () => receiver,
        focus: vi.fn(async () => undefined),
        prompt: vi.fn(async () => false),
    }
    const notices = new WindowNotices(host)
    HostProvider.get().taskNotices = notices
    notices.subscribe(receiver, async (notice) => {
        messages.push(notice)
    })
    const other = vi.fn(async () => undefined)
    notices.subscribe(second, other)
    return { host, notices, messages, other }
}

afterEach(() => {
    HostProvider.get().taskNotices?.dispose()
    delete HostProvider.get().taskNotices
    setNotificationExecaForTesting(null)
    vi.useRealTimers()
})

it("delivers remote completion to one desktop, not the server, and only accepts its own click", async () => {
    const { notices, messages, other, host } = setup("ssh-remote")
    const native = vi.fn()
    setNotificationExecaForTesting(native)
    await showSystemNotification({ kind: "completion", target, message: "private result" })
    expect(native).not.toHaveBeenCalled()
    expect(other).not.toHaveBeenCalled()
    expect(messages.map((event) => event.mode)).toEqual([Mode.DESKTOP])
    expect(JSON.stringify(messages)).not.toContain("private result")
    const { id } = messages[0]
    expect((await notices.act(second, { id, action: Action.OPEN })).accepted).toBe(false)
    expect(host.focus).not.toHaveBeenCalled()
    await notices.act(receiver, { id, action: Action.SHOWN })
    await notices.act(receiver, { id, action: Action.OPEN })
    expect(host.focus).toHaveBeenCalledExactlyOnceWith(target)
    expect((await notices.act(receiver, { id, action: Action.OPEN })).accepted).toBe(false)
})

it.each([
    undefined,
    "ssh-remote",
])("opens a background review without tombstoning the card or answering it (%s)", async (remote) => {
    const { notices, messages, host } = setup(remote)
    const respond = vi.fn()
    const card = TaskNoticeCard.create({ taskId: target.taskId, question: "Which?", options: ["A", "B"] })
    notices.publish(target, "review", "show", { owner: second, current: () => true, respond, card })
    const { id } = messages[0]
    await notices.act(receiver, { id, action: Action.OPEN })
    expect(messages.map((event) => event.mode)).toEqual([Mode.DESKTOP, Mode.CARD])
    expect(messages[1].card).toEqual(card)
    expect(host.focus).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
})

it("does not revive a banner if revealing the sidebar takes longer than the fallback", async () => {
    vi.useFakeTimers()
    const { notices, messages, host } = setup("ssh-remote")
    const card = TaskNoticeCard.create({ taskId: target.taskId, question: "Which?", options: ["A", "B"] })
    const respond = vi.fn()
    notices.publish(target, "review", "show", { owner: second, current: () => true, respond, card })
    let reveal!: (controller: Controller) => void
    host.recipient = () => undefined
    host.reveal = () =>
        new Promise<Controller>((resolve) => {
            reveal = resolve
        })
    const click = notices.act(receiver, { id: messages[0].id, action: Action.OPEN })
    await vi.runAllTimersAsync()
    reveal(receiver)
    expect((await click).accepted).toBe(false)
    expect(messages.map(({ mode }) => mode)).toEqual([Mode.DESKTOP, Mode.WITHDRAW])
    expect(host.prompt).toHaveBeenCalledExactlyOnceWith("review", "show")
    expect(respond).not.toHaveBeenCalled()
})

it("withdraws an unacknowledged desktop delivery and falls back only once", async () => {
    vi.useFakeTimers()
    const { notices, messages, host } = setup("dev-container")
    notices.publish(target, "finished", "show")
    await vi.runAllTimersAsync()
    expect(messages.map((event) => event.mode)).toEqual([Mode.DESKTOP, Mode.WITHDRAW])
    await notices.act(receiver, { id: messages[0].id, action: Action.UNAVAILABLE })
    expect(host.prompt).toHaveBeenCalledExactlyOnceWith("finished", "show")
})

it("uses the connected window in the foreground and never invokes a remote native process", async () => {
    const { host, messages } = setup("wsl")
    host.focused = () => true
    const native = vi.fn()
    setNotificationExecaForTesting(native)
    await showSystemNotification({ kind: "completion", target, message: "output" })
    expect(native).not.toHaveBeenCalled()
    expect(messages).toEqual([])
    expect(host.prompt).toHaveBeenCalledOnce()
})
