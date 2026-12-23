import type { Controller } from "@core/controller"
import {
    TaskNoticeRequest_Action as Action,
    TaskNotice_Mode as Mode,
    type TaskNotice,
    TaskNoticeCard,
} from "@shared/proto/dline/ui"
import { load } from "cheerio"
import { afterEach, expect, it, vi } from "vitest"
import { HostProvider } from "@/hosts/host-provider"
import { DesktopReviews } from "@/hosts/vscode/DesktopReviews"
import { setNotificationExecaForTesting, showSystemNotification } from ".."
import { BridgeDelivery } from "../DesktopDelivery"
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

it.each([true, false])("delivers the full review only to the desktop whether focused=%s", async (focused) => {
    const { messages, host } = setup()
    host.focused = () => focused
    const show = vi.fn(async () => {})
    const desktop = new WindowNotices({ ...host, native: { show, retire: vi.fn() } })
    desktop.subscribe(receiver, async (notice) => {
        messages.push(notice)
    })
    const card = TaskNoticeCard.create({ taskId: target.taskId, question: "Which?", options: ["A", "B"] })
    const respond = vi.fn()
    desktop.publish(target, "review", "show", { owner: second, current: () => true, respond, card })
    expect(show).toHaveBeenCalledWith(
        expect.objectContaining({ mode: Mode.CARD, card }),
        expect.any(Function),
        expect.any(Function),
    )
    expect(messages).toEqual([])
    expect(respond).not.toHaveBeenCalled()
    desktop.dispose()
})

it("falls back only to a native task link before delivery, never to an editor prompt or a decision", async () => {
    const { host } = setup()
    const send = vi.fn<ConstructorParameters<typeof DesktopReviews>[1]>(async (payload) => {
        if (!payload.basic) throw new Error("launch failed")
        return { action: "", text: "" }
    })
    const native = new BridgeDelivery(new DesktopReviews(host.language, send))
    const notices = new WindowNotices({ ...host, native })
    const respond = vi.fn()
    const card = TaskNoticeCard.create({ taskId: target.taskId, question: "Where?", options: ["A", "B"] })
    notices.publish(target, "review", "show", { owner: second, current: () => true, respond, card })
    await vi.waitFor(() => expect(host.focus).toHaveBeenCalledExactlyOnceWith(target))
    expect(send.mock.calls.map(([payload]) => payload.basic)).toEqual([false, true])
    const $ = load(send.mock.calls[1][0].xml, { xml: true })
    expect($("binding text").last().text()).toBe("review")
    expect($("input,action")).toHaveLength(0)
    expect(host.prompt).not.toHaveBeenCalled()
    expect(respond).not.toHaveBeenCalled()
    notices.dispose()
})

it("does not offer or accept approval on a notification that cannot present the whole command", async () => {
    const { host } = setup()
    const send = vi.fn<ConstructorParameters<typeof DesktopReviews>[1]>(async () => ({ action: "approve", text: "" }))
    const native = new BridgeDelivery(new DesktopReviews(host.language, send))
    const show = vi.spyOn(native, "show")
    const notices = new WindowNotices({ ...host, native })
    const respond = vi.fn()
    const card = TaskNoticeCard.create({ taskId: target.taskId, directory: "/app", command: "npm test " + "x".repeat(300) })
    notices.publish(target, "review", "show", { owner: second, current: () => true, respond, card })
    await show.mock.results[0].value
    const $ = load(send.mock.calls[0][0].xml, { xml: true })
    expect($("action, input")).toHaveLength(0)
    expect($("toast").attr("launch")).toBe("focus")
    expect(respond).not.toHaveBeenCalled()
    notices.dispose()
})

it("a remote banner opens the source task without rendering a sidebar card or accepting a decision", async () => {
    const { notices, messages, host } = setup("ssh-remote")
    const respond = vi.fn()
    const card = TaskNoticeCard.create({ question: "Which?", options: ["A", "B"] })
    notices.publish(target, "review", "show", { owner: second, current: () => true, respond, card })
    const { id } = messages[0]
    expect((await notices.act(receiver, { id, action: Action.APPROVE })).accepted).toBe(false)
    await notices.act(receiver, { id, action: Action.OPEN })
    expect(messages.map((event) => event.mode)).toEqual([Mode.DESKTOP, Mode.WITHDRAW])
    expect(host.focus).toHaveBeenCalledWith(target)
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
