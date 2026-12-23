import { EventEmitter } from "node:events"
import type { Controller } from "@core/controller"
import { TaskNoticeRequest_Action as Action, TaskNotice_Mode as Mode, TaskNotice, TaskNoticeCard } from "@shared/proto/dline/ui"
import { Logger } from "@shared/services/Logger"
import { load } from "cheerio"
import { afterEach, expect, it, vi } from "vitest"
import { HostProvider } from "@/hosts/host-provider"
import { vscodeHostBridgeClient } from "@/hosts/vscode/hostbridge/client/host-grpc-client"
import { registerNoticeFocus } from "@/hosts/vscode/hostbridge/window/focusNotice"
import { registerDesktopNotices } from "@/hosts/vscode/hostbridge/window/showDesktopNotice"
import { NoticeWorker, notificationBinary, type ToastPayload } from "@/hosts/vscode/NoticeWorker"
import { setNotificationExecaForTesting, showSystemNotification } from ".."
import { BridgeDelivery, windowPrompt } from "../DesktopDelivery"
import { WindowNotices } from "../WindowNotices"

// Exercise the real generated WindowService and handlers with an isolated worker channel.
class Listener extends EventEmitter {
    readonly shows: ToastPayload[] = []
    readonly withdrawals: string[] = []
    stopped = false
    terminate = vi.fn(async () => 0)

    postMessage(frame: ({ kind: "show" } & ToastPayload) | { kind: "withdraw"; tag: string } | { kind: "shutdown" }) {
        if (frame.kind === "show") this.shows.push(frame)
        else if (frame.kind === "withdraw") this.withdrawals.push(frame.tag)
        else this.stopped = true
    }

    emitFrame(frame: object) {
        this.emit("message", frame)
    }

    submit({ tag }: ToastPayload) {
        this.emitFrame({ kind: "submitted", tag })
    }

    activate({ tag }: ToastPayload, action: string, fields = {}) {
        this.emitFrame({ kind: "activated", tag, action, text: "", ...fields })
    }

    close() {
        this.emit("exit", 1)
    }
}

const client = vscodeHostBridgeClient.windowClient
const source = { taskId: "origin", messageTs: 100 }
const question = { taskId: "question", messageTs: 101 }
const completion = { taskId: "finished", messageTs: 102 }
const approval = TaskNoticeCard.create({ command: "npm test", directory: "/private" })
const ask = TaskNoticeCard.create({ question: "Which?", options: ["A", "B", "C", "D", "E"] })
const settle = () => vi.advanceTimersByTimeAsync(0)
let registration: ReturnType<typeof registerDesktopNotices>
let focusBinding: ReturnType<typeof registerNoticeFocus>

function setup(platform: NodeJS.Platform = "win32") {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] })
    const listeners: Listener[] = []
    const pipe = new NoticeWorker(() => {
        const listener = new Listener()
        listeners.push(listener)
        return listener
    })
    const language = () => "en"
    registration = registerDesktopNotices(pipe, language, platform)
    const focus = vi.fn(async () => undefined)
    focusBinding = registerNoticeFocus(focus)
    const showMessage = vi.spyOn(client, "showMessage").mockResolvedValue({})
    const prompt = vi.fn(windowPrompt(client))
    const legacy = vi.fn()
    setNotificationExecaForTesting(legacy)
    const notices = new WindowNotices({
        desktop: true,
        native: new BridgeDelivery(client),
        focused: () => false,
        language,
        recipient: () => undefined,
        async focus(target) {
            await client.focusNotice(target)
        },
        prompt,
    })
    HostProvider.get().taskNotices = notices
    function publish(card = approval) {
        const respond = vi.fn(async () => ({ accepted: true, result: "accepted" }))
        const withdraw = notices.publish(card.question ? question : source, "Pending", "Review", {
            owner: {} as Controller,
            current: () => true,
            respond,
            card,
        })
        return { respond, withdraw }
    }
    return { publish, listeners, focus, prompt, legacy, showMessage }
}

afterEach(() => {
    HostProvider.get().taskNotices?.dispose()
    delete HostProvider.get().taskNotices
    registration?.dispose()
    focusBinding?.dispose()
    setNotificationExecaForTesting(null)
    vi.restoreAllMocks()
    vi.useRealTimers()
})

it("starts at registration without sending data and uses the ready listener immediately for the first task", async () => {
    const { listeners, publish, focus } = setup()
    expect(listeners).toHaveLength(1)
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    await vi.advanceTimersByTimeAsync(60_000)
    expect(worker.shows).toEqual([])
    expect(worker.withdrawals).toEqual([])
    expect(worker.stopped).toBe(false)
    publish(ask)
    expect(listeners).toHaveLength(1)
    expect(worker.shows).toHaveLength(1)
    worker.submit(worker.shows[0])
    worker.activate(worker.shows[0], "focus")
    await settle()
    expect(focus).toHaveBeenCalledExactlyOnceWith(question)
})

it("keeps the bridge available when the first launch throws synchronously", async () => {
    const worker = new Listener()
    const launch = vi
        .fn(() => worker)
        .mockImplementationOnce(() => {
            throw new Error("launch failed")
        })
    registration = registerDesktopNotices(new NoticeWorker(launch), () => "en", "win32")
    expect(launch).toHaveBeenCalledOnce()
    const notice = TaskNotice.create({ id: "recover", mode: Mode.CARD, card: approval })
    const pending = client.showDesktopNotice(notice)
    worker.emitFrame({ kind: "ready" })
    worker.submit(worker.shows[0])
    worker.activate(worker.shows[0], "reject")
    await expect(pending).resolves.toMatchObject({ id: notice.id, action: Action.REJECT })
})

it("allows recovery from a module load failure before any notification without a restart loop", async () => {
    const { listeners, publish, focus } = setup()
    const [failed] = listeners
    failed.emit("error", new Error("Module load failed"))
    failed.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(listeners).toHaveLength(1)
    expect(failed.shows).toEqual([])
    publish()
    const worker = listeners[1]
    worker.emitFrame({ kind: "ready" })
    expect(worker.shows.map((entry) => entry.basic)).toEqual([false])
    worker.submit(worker.shows[0])
    worker.activate(worker.shows[0], "focus")
    await settle()
    expect(focus).toHaveBeenCalledExactlyOnceWith(source)
})

it("closes during initialization without sending queued data or starting a replacement", async () => {
    const { listeners, publish, focus } = setup()
    const [worker] = listeners
    const review = publish()
    registration.dispose()
    expect(worker.stopped).toBe(true)
    worker.emitFrame({ kind: "ready" })
    worker.close()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(worker.shows).toEqual([])
    expect(worker.withdrawals).toEqual([])
    expect(worker.terminate).not.toHaveBeenCalled()
    expect(listeners).toHaveLength(1)
    expect(review.respond).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
})

it("queues requests during startup and correlates out-of-order actions and completion on one listener", async () => {
    const { listeners, publish, focus, legacy, prompt } = setup()
    expect(listeners).toHaveLength(1)
    const review = publish()
    const reply = publish(ask)
    await showSystemNotification({ kind: "followup", target: question, message: "preview" })
    await showSystemNotification({ kind: "completion", target: completion, message: "a < b & c" })
    expect(listeners).toHaveLength(1)
    const [worker] = listeners
    expect(worker.shows).toEqual([])
    worker.emitFrame({ kind: "ready" })
    worker.emitFrame({ kind: "ready" })
    expect(worker.shows.map((entry) => entry.basic)).toEqual([false, false, true])
    expect(new Set(worker.shows.map((entry) => entry.tag)).size).toBe(3)
    const [command, options, text] = worker.shows
    const $ = load(text.xml, { xml: true })
    expect($("binding text").last().text()).toBe("a < b & c")
    for (const entry of worker.shows) worker.submit(entry)
    worker.activate(options, "reply", { choice: "1", replyMode: "choice", text: "42" })
    worker.activate(text, "", { taskId: source.taskId })
    worker.activate(command, "approve", { text: "OK" })
    worker.activate(command, "reject")
    await settle()
    expect(reply.respond).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ action: Action.REPLY, option: 1, text: "42" }),
        expect.any(Function),
    )
    expect(review.respond).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ action: Action.APPROVE, text: "OK" }),
        expect.any(Function),
    )
    expect(focus).toHaveBeenCalledExactlyOnceWith(completion)
    expect(legacy).not.toHaveBeenCalled()
    expect(prompt).not.toHaveBeenCalled()
})

it("withdraws only the intended request before and after readiness and ignores its delayed activation", async () => {
    const { listeners, publish } = setup()
    const queued = publish(ask)
    queued.withdraw()
    const old = publish()
    const live = publish()
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    expect(worker.shows).toHaveLength(2)
    const [first, second] = worker.shows
    worker.submit(first)
    worker.submit(second)
    old.withdraw()
    old.withdraw()
    expect(worker.withdrawals).toEqual([first.tag])
    worker.activate(first, "approve")
    worker.activate(second, "reject")
    await settle()
    expect(queued.respond).not.toHaveBeenCalled()
    expect(old.respond).not.toHaveBeenCalled()
    expect(live.respond).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ action: Action.REJECT }), expect.any(Function))
})

it("replaces a timed-out startup once with a view-only notice and ignores the dead listener", async () => {
    const { listeners, publish, focus, prompt } = setup()
    const review = publish()
    const [dead] = listeners
    await vi.advanceTimersByTimeAsync(15_000)
    expect(dead.stopped).toBe(true)
    expect(listeners).toHaveLength(2)
    const worker = listeners[1]
    dead.emitFrame({ kind: "ready" })
    dead.close()
    expect(dead.shows).toEqual([])
    worker.emitFrame({ kind: "ready" })
    expect(worker.shows).toHaveLength(1)
    const [fallback] = worker.shows
    expect(fallback.basic).toBe(true)
    const $ = load(fallback.xml, { xml: true })
    expect($("input,action")).toHaveLength(0)
    expect(
        $("binding text")
            .map((_, node) => $(node).text())
            .get(),
    ).toEqual(["Dline", "Pending"])
    worker.submit(fallback)
    worker.activate(fallback, "")
    await settle()
    expect(focus).toHaveBeenCalledExactlyOnceWith(source)
    expect(prompt).not.toHaveBeenCalled()
    expect(review.respond).not.toHaveBeenCalled()
})

it("never grants a decision from a failed card or its text replacement", async () => {
    const { listeners, publish, focus } = setup()
    const review = publish()
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    const [card] = worker.shows
    worker.submit(card)
    worker.emitFrame({ kind: "failed", stage: "display", code: -1, tag: card.tag })
    await settle()
    const fallback = worker.shows[1]
    expect(fallback.tag).not.toBe(card.tag)
    expect(fallback.basic).toBe(true)
    worker.submit(fallback)
    worker.activate(card, "approve")
    worker.activate(fallback, "approve")
    await settle()
    expect(worker.shows).toHaveLength(2)
    expect(review.respond).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
})

it("isolates a missing submission acknowledgement from another task's submitted question", async () => {
    const { listeners, publish, focus } = setup()
    const stuck = publish()
    const other = publish(ask)
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    const [first, second] = worker.shows
    worker.activate(first, "approve")
    worker.submit(second)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(worker.withdrawals).toEqual([first.tag])
    expect(worker.stopped).toBe(false)
    worker.submit(first)
    worker.activate(first, "approve")
    worker.activate(second, "focus")
    await settle()
    expect(stuck.respond).not.toHaveBeenCalled()
    expect(other.respond).not.toHaveBeenCalled()
    expect(focus).toHaveBeenCalledExactlyOnceWith(question)
    expect(worker.shows).toHaveLength(2)
    expect(listeners).toHaveLength(1)
})

it("expires a single tag and ignores stale replies when the client reuses the request id", async () => {
    const { listeners } = setup()
    const notice = TaskNotice.create({ id: "same", mode: Mode.CARD, card: approval, expiresAt: Date.now() + 100 })
    const pending = client.showDesktopNotice(notice)
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    const [expired] = worker.shows
    worker.submit(expired)
    await vi.advanceTimersByTimeAsync(100)
    await expect(pending).resolves.toEqual({ id: notice.id, action: Action.DISMISS })
    expect(worker.withdrawals).toEqual([expired.tag])
    const next = client.showDesktopNotice({ ...notice, expiresAt: Date.now() + 200 })
    const fresh = worker.shows[1]
    expect(fresh.tag).not.toBe(expired.tag)
    worker.submit(fresh)
    worker.activate(expired, "approve")
    worker.activate(fresh, "reject")
    await expect(next).resolves.toMatchObject({ id: notice.id, action: Action.REJECT })
})

it("keeps other notifications live when the addon rejects one payload before submission", async () => {
    const { listeners, publish, focus } = setup()
    const invalid = publish()
    const live = publish(ask)
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    const [card, questionCard] = worker.shows
    worker.submit(questionCard)
    worker.emitFrame({ kind: "failed", tag: card.tag, stage: "input", code: -1 })
    await settle()
    expect(worker.stopped).toBe(false)
    expect(worker.shows[2].basic).toBe(true)
    worker.activate(questionCard, "focus")
    await settle()
    expect(focus).toHaveBeenCalledExactlyOnceWith(question)
    expect(invalid.respond).not.toHaveBeenCalled()
    expect(live.respond).not.toHaveBeenCalled()
})

it("offers just View task via HostBridge after both native attempts fail", async () => {
    const { listeners, publish, showMessage, focus } = setup()
    showMessage.mockResolvedValueOnce({ selectedOption: "View task" })
    const review = publish(ask)
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    worker.emitFrame({ kind: "withdrawn", tag: worker.shows[0].tag })
    await settle()
    const fallback = worker.shows[1]
    expect(fallback.basic).toBe(true)
    worker.emitFrame({ kind: "failed", stage: "identity", code: -1, tag: fallback.tag })
    await settle()
    expect(worker.shows).toHaveLength(2)
    expect(listeners).toHaveLength(1)
    expect(review.respond).not.toHaveBeenCalled()
    expect(showMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Pending", options: { modal: false, items: ["View task"] } }),
    )
    expect(focus).toHaveBeenCalledExactlyOnceWith(question)
})

it("keeps private results out of a completion fallback and rejects unrelated choices", async () => {
    const { listeners, showMessage, focus } = setup()
    showMessage.mockResolvedValueOnce({ selectedOption: "Approve" })
    await showSystemNotification({ kind: "completion", target: completion, message: "private result" })
    listeners[0].emit("error", new Error("Module missing"))
    await settle()
    expect(showMessage).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ message: "Dline: Task completed", options: { modal: false, items: ["View task"] } }),
    )
    expect(focus).not.toHaveBeenCalled()
})

it("ignores an editor action received after the request was withdrawn", async () => {
    const { listeners, publish, showMessage, focus } = setup()
    let choose!: (value: { selectedOption: string }) => void
    showMessage.mockImplementationOnce(() => new Promise((resolve) => (choose = resolve)))
    const review = publish()
    listeners[0].emit("error", new Error("Module missing"))
    await settle()
    listeners[1].emit("error", new Error("Module missing"))
    await settle()
    expect(showMessage).toHaveBeenCalledOnce()
    review.withdraw()
    choose({ selectedOption: "View task" })
    await settle()
    expect(focus).not.toHaveBeenCalled()
    expect(review.respond).not.toHaveBeenCalled()
})

it("does not replay after a crash, restarts on demand and drains the binding on host shutdown", async () => {
    const { listeners, publish } = setup()
    const lost = publish()
    const [dead] = listeners
    dead.emitFrame({ kind: "ready" })
    dead.submit(dead.shows[0])
    dead.close()
    await settle()
    expect(listeners).toHaveLength(1)
    const notice = TaskNotice.create({ id: "unique", mode: Mode.CARD, card: approval })
    const pending = client.showDesktopNotice(notice)
    const worker = listeners[1]
    worker.emitFrame({ kind: "ready" })
    await expect(client.showDesktopNotice(notice)).resolves.toEqual({ id: notice.id, action: Action.DISMISS })
    expect(worker.shows).toHaveLength(1)
    const [live] = worker.shows
    worker.submit(live)
    dead.activate(live, "approve")
    registration.dispose()
    registration.dispose()
    await expect(pending).resolves.toEqual({ id: notice.id, action: Action.DISMISS })
    expect(worker.withdrawals).toEqual([live.tag])
    expect(worker.stopped).toBe(true)
    await expect(client.showDesktopNotice(notice)).resolves.toEqual({ id: notice.id, action: Action.UNAVAILABLE })
    expect(lost.respond).not.toHaveBeenCalled()
})

it.each(["linux", "darwin"] as const)("routes %s buttons and rejects controls the platform did not offer", async (platform) => {
    const { listeners, publish, focus } = setup(platform)
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    const short = TaskNoticeCard.create({ question: "Which?", options: ["one", "two"] })
    const review = publish()
    const selection = publish(short)
    const text = publish(short)
    const long = publish(ask)
    const [card, options, reply, view] = worker.shows
    expect(card.body).toBe("/private\nnpm test")
    expect(card.buttons?.map(({ id }) => id)).toEqual(["reject", "approve"])
    expect(options.buttons?.slice(0, 2).map(({ label }) => label)).toEqual(short.options)
    expect(view.buttons).toBeUndefined()
    for (const item of worker.shows) worker.submit(item)
    worker.activate(options, "choice:1")
    worker.activate(reply, "reply-text", { text: "detail" })
    worker.activate(card, "reject")
    worker.activate(view, "approve")
    await settle()
    expect(selection.respond).toHaveBeenCalledWith(
        expect.objectContaining({ action: Action.REPLY, option: 1 }),
        expect.anything(),
    )
    expect(review.respond).toHaveBeenCalledWith(expect.objectContaining({ action: Action.REJECT }), expect.anything())
    if (platform === "darwin") {
        expect(text.respond).toHaveBeenCalledWith(
            expect.objectContaining({ action: Action.REPLY, text: "detail" }),
            expect.anything(),
        )
    } else expect(text.respond).not.toHaveBeenCalled()
    expect(long.respond).not.toHaveBeenCalled()
    expect(focus).not.toHaveBeenCalled()
})

it("selects a distinct host binary for every supported pair and never guesses an architecture", () => {
    const paths = new Set<string>()
    for (const platform of ["win32", "linux", "darwin"] as const) {
        for (const arch of ["arm64", "x64"]) {
            const binary = notificationBinary(platform, arch)
            expect(binary).toBe(`dist/notifier/${platform}-${arch}/notifier.node`)
            if (binary) paths.add(binary)
        }
    }
    expect(paths.size).toBe(6)
    expect(notificationBinary("freebsd", "x64")).toBeUndefined()
    expect(notificationBinary("win32", "ia32")).toBeUndefined()
})

it("does not log a malformed frame or repeat a possibly displayed card", async () => {
    const { listeners, publish } = setup()
    const warn = vi.spyOn(Logger, "warn").mockImplementation(() => {})
    const review = publish()
    const [worker] = listeners
    worker.emitFrame({ kind: "ready" })
    worker.emitFrame({ kind: "failed", code: -1, stage: "sensitivetext", tag: worker.shows[0].tag })
    await settle()
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).not.toContain("sensitivetext")
    expect(worker.stopped).toBe(true)
    expect(listeners).toHaveLength(1)
    expect(review.respond).not.toHaveBeenCalled()
})
