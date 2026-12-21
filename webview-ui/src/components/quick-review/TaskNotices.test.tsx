import {
    TaskNoticeRequest_Action as Action,
    TaskNotice_Mode as Mode,
    TaskNotice,
    TaskNoticeCard,
    type TaskNoticeRequest,
    type TaskNoticeResult,
} from "@shared/proto/dline/ui"
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react"
import { StrictMode } from "react"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { UiServiceClient } from "@/services/grpc-client"
import type { Callbacks } from "@/services/grpc-client-base"
import { QuickReview } from "./QuickReview"
import { QuickReviewNotices as NoticeSurface } from "./QuickReviewNotices"

function QuickReviewNotices() {
    return <NoticeSurface client={UiServiceClient} desktop />
}

const rpc = vi.hoisted(() => ({ subscribe: vi.fn(), action: vi.fn(), unsubscribe: vi.fn() }))
vi.mock("@/services/grpc-client", () => ({
    UiServiceClient: { subscribeToTaskNotices: rpc.subscribe, actOnTaskNotice: rpc.action },
}))

class DesktopNotice {
    static permission: NotificationPermission = "granted"
    static requestPermission = vi.fn()
    static instances: DesktopNotice[] = []
    static fail = false
    onshow: (() => void) | null = null
    onclick: (() => void) | null = null
    onclose: (() => void) | null = null
    onerror: (() => void) | null = null
    close = vi.fn(() => this.onclose?.())
    constructor(
        readonly title: string,
        readonly options: NotificationOptions,
    ) {
        if (DesktopNotice.fail) throw new Error("Notification unsupported by this webview")
        DesktopNotice.instances.push(this)
    }
}

let stream: Callbacks<TaskNotice>
let visibility: ReturnType<typeof vi.spyOn>
const now = 1_800_000_000_000

function deferred() {
    let resolve!: (result: TaskNoticeResult) => void
    let reject!: (error: Error) => void
    const promise = new Promise<TaskNoticeResult>((yes, no) => {
        resolve = yes
        reject = no
    })
    return { promise, resolve, reject }
}

function notice(id: string, mode: Mode, expiresAt = 0): TaskNotice {
    return TaskNotice.create({ id, mode, title: "Host title · 原样", body: "Host body\n完整正文", expiresAt })
}

function card(id: string, content: Partial<TaskNoticeCard> = {}, expiresAt = 0): TaskNotice {
    return TaskNotice.create({
        ...notice(id, Mode.CARD, expiresAt),
        card: TaskNoticeCard.create({
            taskId: `task-${id}`,
            taskTitle: `Task ${id}`,
            workspace: `workspace-${id}`,
            remote: "ssh-remote+host",
            checklist: "# Original TODO\n- [x] Finished\n- [ ] Preserve this item",
            question: "Which option?\nKeep the whole question.",
            options: ["Same label", "Same label"],
            ...content,
        }),
    })
}

const approval = (id: string, tool = false, expiresAt = 0) =>
    card(
        id,
        tool
            ? { question: undefined, tool: "custom_tool", detail: "Full tool detail\n<untrusted> & all arguments" }
            : {
                  question: undefined,
                  command: "npm test\n# full command",
                  directory: "/workspace/example",
                  reason: "Host reason",
              },
        expiresAt,
    )

function requests(action: Action): TaskNoticeRequest[] {
    return rpc.action.mock.calls.map(([request]) => request as TaskNoticeRequest).filter((request) => request.action === action)
}

async function emit(value: TaskNotice) {
    await act(async () => {
        stream.onResponse(value)
    })
}

async function advance(ms: number) {
    await act(async () => {
        vi.advanceTimersByTime(ms)
    })
}

async function mount() {
    const view = render(
        <UiLanguageProvider language="en">
            <QuickReviewNotices />
        </UiLanguageProvider>,
    )
    await act(async () => {})
    return view
}

beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] })
    vi.setSystemTime(now)
    rpc.unsubscribe.mockReset()
    rpc.action.mockReset().mockResolvedValue({ accepted: true, result: "" })
    rpc.subscribe.mockReset().mockImplementation((_request, callbacks) => {
        stream = callbacks
        return rpc.unsubscribe
    })
    DesktopNotice.permission = "granted"
    DesktopNotice.fail = false
    DesktopNotice.instances = []
    DesktopNotice.requestPermission.mockReset()
    vi.stubGlobal("Notification", DesktopNotice)
    vi.spyOn(window, "focus").mockImplementation(() => {})
    visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible")
})

afterEach(() => {
    cleanup()
    vi.useRealTimers()
    vi.restoreAllMocks()
    vi.unstubAllGlobals()
})

describe("task notice delivery boundary", () => {
    it("never presents review overlays or accepts review deliveries inside an editor Webview", async () => {
        render(<NoticeSurface client={UiServiceClient} />)
        await act(async () => {})
        await emit(approval("command"))
        await emit(card("question"))
        expect(screen.queryByRole("article")).toBeNull()
        expect(requests(Action.RECEIVED)).toEqual([])
    })

    it("keeps the designed card presentation RPC-free and registers only once in a mounted StrictMode shell", async () => {
        const preview = render(<QuickReview items={[]} onDismiss={vi.fn()} onFocusTask={vi.fn()} onSubmit={vi.fn()} />)
        expect(rpc.subscribe).not.toHaveBeenCalled()
        preview.unmount()
        const shell = (language: "en" | "zh-CN") => (
            <StrictMode>
                <UiLanguageProvider language={language}>
                    <QuickReviewNotices />
                </UiLanguageProvider>
            </StrictMode>
        )
        const view = render(shell("en"))
        await act(async () => {})
        view.rerender(shell("zh-CN"))
        expect(rpc.subscribe).toHaveBeenCalledTimes(1)
        await emit(notice("desktop", Mode.DESKTOP, now + 60_000))
        const native = DesktopNotice.instances[0]
        const lateClick = native.onclick
        view.unmount()
        expect(rpc.unsubscribe).toHaveBeenCalledTimes(1)
        expect(native.close).toHaveBeenCalledTimes(1)
        expect(native.onclick).toBeNull()
        expect(vi.getTimerCount()).toBe(0)
        lateClick?.()
        await emit(card("late"))
        expect(rpc.action).not.toHaveBeenCalled()
    })

    it("uses host desktop text/id, acknowledges real onshow once, and opens even when close arrives before click", async () => {
        await mount()
        const value = notice("native-id", Mode.DESKTOP)
        await emit(value)
        await emit(value)
        expect(DesktopNotice.instances).toHaveLength(1)
        const native = DesktopNotice.instances[0]
        expect(native.title).toBe(value.title)
        expect(native.options).toEqual({ body: value.body, tag: "native-id" })
        expect(rpc.action).not.toHaveBeenCalled()
        native.onshow?.()
        native.onshow?.()
        native.onclose?.()
        expect(requests(Action.DISMISS)).toEqual([])
        const click = native.onclick
        click?.()
        click?.()
        expect(requests(Action.SHOWN)).toEqual([{ id: "native-id", action: Action.SHOWN }])
        expect(requests(Action.OPEN)).toEqual([{ id: "native-id", action: Action.OPEN }])
        expect(window.focus).toHaveBeenCalledTimes(1)
        expect(native.close).toHaveBeenCalledTimes(1)
        expect(DesktopNotice.requestPermission).not.toHaveBeenCalled()
        expect(screen.queryByRole("region")).not.toBeInTheDocument()
        // OPEN hands the same id back as a card; opening the banner must not tombstone it.
        await emit(card("native-id"))
        expect(screen.getByRole("article", { name: "Task native-id" })).toBeVisible()
        expect(requests(Action.RECEIVED)).toEqual([{ id: "native-id", action: Action.RECEIVED }])
    })

    it.each([
        "default",
        "denied",
        "absent",
        "constructor",
        "expired",
    ] as const)("reports desktop UNAVAILABLE for %s without requesting permission or retrying duplicate deliveries", async (failure) => {
        await mount()
        if (failure === "default" || failure === "denied") DesktopNotice.permission = failure
        if (failure === "absent") vi.stubGlobal("Notification", undefined)
        if (failure === "constructor") DesktopNotice.fail = true
        const value = notice("unavailable", Mode.DESKTOP, failure === "expired" ? now - 1 : 0)
        await emit(value)
        await emit(value)
        expect(requests(Action.UNAVAILABLE)).toEqual([{ id: "unavailable", action: Action.UNAVAILABLE }])
        expect(requests(Action.SHOWN)).toEqual([])
        expect(DesktopNotice.requestPermission).not.toHaveBeenCalled()
        expect(DesktopNotice.instances).toHaveLength(0)
        if (failure !== "expired") {
            await emit(card("unavailable"))
            expect(screen.getByRole("article", { name: "Task unavailable" })).toBeVisible()
            expect(requests(Action.RECEIVED)).toEqual([{ id: "unavailable", action: Action.RECEIVED }])
        }
    })

    it("cleans async notification errors and wall-clock expiry, ignores late native events and never sends DISMISS", async () => {
        await mount()
        await emit(notice("error", Mode.DESKTOP))
        const failed = DesktopNotice.instances[0]
        const lateShow = failed.onshow
        failed.onerror?.()
        lateShow?.()
        expect(failed.close).toHaveBeenCalledTimes(1)
        await emit(notice("expiring", Mode.DESKTOP, now + 100))
        const expiring = DesktopNotice.instances[1]
        const lateClick = expiring.onclick
        await advance(100)
        lateClick?.()
        expect(expiring.close).toHaveBeenCalledTimes(1)
        expect(requests(Action.UNAVAILABLE).map(({ id }) => id)).toEqual(["error", "expiring"])
        expect(requests(Action.SHOWN)).toEqual([])
        expect(requests(Action.OPEN)).toEqual([])
        expect(requests(Action.DISMISS)).toEqual([])
        expect(vi.getTimerCount()).toBe(0)
    })
})

describe("quick review action boundary", () => {
    it("renders Markdown questions without granting navigation, resource loads or approval to the prompt", async () => {
        await mount()
        await emit(
            card("markdown", {
                question:
                    "**API** for `TaskService`\n\n- [Source](src/Task.ts#L2)\n- [Unsafe](javascript:bad)\n\n![Logo](https://example.invalid/a.png)",
            }),
        )
        const article = screen.getByRole("article")
        expect(article.querySelector("strong:not(header strong)")?.textContent).toBe("API")
        expect(article.querySelector("code")?.textContent).toBe("TaskService")
        expect(within(article).getAllByRole("listitem")).toHaveLength(2)
        expect(article.querySelector("a, img, script")).toBeNull()
        fireEvent.click(within(article).getByRole("button", { name: /Source/ }))
        expect(requests(Action.FOCUS)).toEqual([{ id: "markdown", action: Action.FOCUS }])
        expect(requests(Action.REPLY)).toEqual([])
    })

    it("preserves per-notice drafts, disclosure and option identity across replay, visibility, locale and independent focus", async () => {
        const focused = deferred()
        const submitted = deferred()
        rpc.action.mockImplementation((request: TaskNoticeRequest) =>
            request.action === Action.FOCUS
                ? focused.promise
                : request.action === Action.REPLY
                  ? submitted.promise
                  : Promise.resolve({ accepted: true, result: "" }),
        )
        const view = await mount()
        await emit(card("a"))
        await emit(approval("b"))
        const first = within(screen.getByRole("article", { name: "Task a" }))
        const second = within(screen.getByRole("article", { name: "Task b" }))
        fireEvent.change(first.getByRole("textbox"), { target: { value: "附加说明 only, not option text" } })
        fireEvent.change(second.getByRole("textbox"), { target: { value: "Keep another draft" } })
        fireEvent.click(first.getByRole("button", { name: "Task a" }))
        await emit(card("a", { question: "A replay must not reset this form" }))
        expect(first.getByRole("button", { name: "Task a" })).toHaveAttribute("aria-expanded", "false")
        expect(requests(Action.RECEIVED)).toEqual([
            { id: "a", action: Action.RECEIVED },
            { id: "b", action: Action.RECEIVED },
        ])
        visibility.mockReturnValue("hidden")
        fireEvent(document, new Event("visibilitychange"))
        expect(screen.queryByRole("article", { name: "Task b" })).not.toBeInTheDocument()
        visibility.mockReturnValue("visible")
        fireEvent(document, new Event("visibilitychange"))
        view.rerender(
            <UiLanguageProvider language="zh-CN">
                <QuickReviewNotices />
            </UiLanguageProvider>,
        )
        fireEvent.click(first.getByRole("button", { name: "Task a" }))
        expect(first.getByRole("textbox", { name: "补充说明" })).toHaveValue("附加说明 only, not option text")
        expect(second.getByRole("textbox", { name: "补充说明" })).toHaveValue("Keep another draft")
        fireEvent.click(first.getByRole("button", { name: "聚焦到任务" }))
        const options = first.getAllByRole("button", { name: "Same label" })
        fireEvent.click(options[1])
        fireEvent.click(options[0])
        expect(options[0]).toBeDisabled()
        expect(requests(Action.FOCUS)).toEqual([{ id: "a", action: Action.FOCUS }])
        expect(requests(Action.REPLY)).toEqual([
            { id: "a", action: Action.REPLY, option: 1, text: "附加说明 only, not option text" },
        ])
        expect(second.getByRole("textbox")).toHaveValue("Keep another draft")
        await act(async () => {
            focused.resolve({ accepted: false, result: "stale_interaction" })
        })
        expect(options[0]).toBeDisabled()
        await act(async () => {
            submitted.resolve({ accepted: true, result: "not-an-outcome-code" })
        })
        expect(first.getByText("已回复")).toBeVisible()
        expect(first.queryByRole("textbox")).not.toBeInTheDocument()
        view.rerender(
            <UiLanguageProvider language="en">
                <QuickReviewNotices />
            </UiLanguageProvider>,
        )
        expect(second.getByRole("textbox", { name: "Additional details" })).toHaveValue("Keep another draft")
        await advance(3_000)
        expect(screen.queryByRole("article", { name: "Task a" })).not.toBeInTheDocument()
        expect(second.getByRole("textbox")).toHaveValue("Keep another draft")
        expect(rpc.subscribe).toHaveBeenCalledTimes(1)
    })

    it("keeps the full task identity and TODO available in the existing task hover", async () => {
        await mount()
        await emit(card("identity", { taskTitle: "Full task title\nwith the second line" }))
        const item = within(screen.getByRole("article", { name: "Full task title\nwith the second line" }))
        expect(item.getByText("workspace-identity")).toBeVisible()
        expect(item.getByText("ssh-remote+host")).toBeVisible()
        const trigger = item.getByLabelText("Task details")
        act(() => {
            trigger.focus()
        })
        await advance(1_000)
        const details = within(screen.getByRole("tooltip"))
        expect(details.getByText("task-identity")).toBeVisible()
        expect(details.getByText("Full task title with the second line")).toBeVisible()
        expect(details.getByText("Original TODO")).toBeVisible()
        expect(details.getByText("Finished")).toBeVisible()
        expect(details.getByText("Preserve this item")).toBeVisible()
    })

    it("renders full tool/command approval details and retries only after an explicit rejected submission", async () => {
        const view = await mount()
        await emit(approval("tool", true))
        await emit(approval("command"))
        const tool = within(screen.getByRole("article", { name: "Task tool" }))
        const command = within(screen.getByRole("article", { name: "Task command" }))
        expect(tool.getByText("Dline wants to use custom_tool")).toBeVisible()
        expect(tool.getByText("Full tool detail <untrusted> & all arguments").textContent).toBe(
            "Full tool detail\n<untrusted> & all arguments",
        )
        expect(tool.queryByText("Working directory")).not.toBeInTheDocument()
        expect(command.getByText("npm test # full command")).toBeVisible()
        expect(command.getByText("/workspace/example")).toBeVisible()
        expect(command.getByText("Host reason")).toBeVisible()
        fireEvent.change(tool.getByRole("textbox"), { target: { value: "Tool rejection note" } })
        view.rerender(
            <UiLanguageProvider language="zh-CN">
                <QuickReviewNotices />
            </UiLanguageProvider>,
        )
        expect(tool.getByText("Dline 想要使用 custom_tool")).toBeVisible()
        expect(tool.getByRole("textbox", { name: "补充说明" })).toHaveValue("Tool rejection note")
        view.rerender(
            <UiLanguageProvider language="en">
                <QuickReviewNotices />
            </UiLanguageProvider>,
        )
        expect(tool.getByText("Dline wants to use custom_tool")).toBeVisible()
        rpc.action.mockResolvedValueOnce({ accepted: false, result: "busy" })
        fireEvent.click(tool.getByRole("button", { name: "Reject" }))
        await act(async () => {})
        expect(tool.getByRole("alert")).toBeVisible()
        expect(tool.getByRole("textbox")).toHaveValue("Tool rejection note")
        fireEvent.click(tool.getByRole("button", { name: "Reject" }))
        await act(async () => {})
        expect(tool.getByText("Rejected")).toBeVisible()
        expect(requests(Action.REJECT)).toEqual([
            { id: "tool", action: Action.REJECT, text: "Tool rejection note" },
            { id: "tool", action: Action.REJECT, text: "Tool rejection note" },
        ])
        fireEvent.change(command.getByRole("textbox"), { target: { value: "Command approval note" } })
        fireEvent.click(command.getByRole("button", { name: "Approve" }))
        await act(async () => {})
        expect(command.getByText("Approved")).toBeVisible()
        expect(requests(Action.APPROVE)).toEqual([{ id: "command", action: Action.APPROVE, text: "Command approval note" }])
    })

    it.each([
        "stale_interaction",
        "duplicate_response",
        "missing_task",
        "task_read_only",
    ])("makes %s terminal without permitting another submission or replay", async (result) => {
        await mount()
        await emit(approval("terminal"))
        rpc.action.mockResolvedValueOnce({ accepted: false, result })
        fireEvent.click(screen.getByRole("button", { name: "Approve" }))
        await act(async () => {})
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
        await emit(approval("terminal"))
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
        expect(requests(Action.APPROVE)).toHaveLength(1)
        expect(requests(Action.RECEIVED)).toHaveLength(1)
    })

    it("does not auto-retry a timeout and dismisses only that notice while ignoring its late response", async () => {
        const timedOut = deferred()
        const late = deferred()
        await mount()
        await emit(approval("first"))
        await emit(card("second"))
        const second = within(screen.getByRole("article", { name: "Task second" }))
        fireEvent.change(second.getByRole("textbox"), { target: { value: "Unaffected draft" } })
        rpc.action.mockReturnValueOnce(timedOut.promise)
        fireEvent.click(screen.getByRole("button", { name: "Approve" }))
        await act(async () => {
            timedOut.reject(new Error("Unary RPC actOnTaskNotice timed out after 30s"))
        })
        await advance(60_000)
        expect(requests(Action.APPROVE)).toHaveLength(1)
        expect(screen.getByRole("alert")).toBeVisible()
        rpc.action.mockReturnValueOnce(late.promise)
        fireEvent.click(screen.getByRole("button", { name: "Approve" }))
        fireEvent.click(
            within(screen.getByRole("article", { name: "Task first" })).getByRole("button", { name: "Dismiss notification" }),
        )
        await act(async () => {
            late.resolve({ accepted: true, result: "" })
        })
        await emit(approval("first"))
        expect(screen.queryByRole("article", { name: "Task first" })).not.toBeInTheDocument()
        expect(second.getByRole("textbox")).toHaveValue("Unaffected draft")
        expect(requests(Action.DISMISS)).toEqual([{ id: "first", action: Action.DISMISS }])
        expect(requests(Action.REPLY)).toEqual([])
        fireEvent.click(second.getAllByRole("button", { name: "Same label" })[0])
        await act(async () => {})
        expect(requests(Action.REPLY)).toEqual([{ id: "second", action: Action.REPLY, option: 0, text: "Unaffected draft" }])
    })

    it.each([
        Mode.WITHDRAW,
        Mode.RESOLVED,
        Mode.EXPIRED,
    ])("closes the native banner and terminates only that card for host mode %s, ignoring late actions", async (mode) => {
        const pending = deferred()
        await mount()
        await emit(notice("native", Mode.DESKTOP))
        const native = DesktopNotice.instances[0]
        const lateClick = native.onclick
        await emit(notice("native", mode))
        lateClick?.()
        expect(native.close).toHaveBeenCalledTimes(1)
        expect(requests(Action.OPEN)).toEqual([])
        await emit(approval("card"))
        await emit(card("other"))
        const other = within(screen.getByRole("article", { name: "Task other" }))
        fireEvent.change(other.getByRole("textbox"), { target: { value: "Preserved" } })
        rpc.action.mockReturnValueOnce(pending.promise)
        fireEvent.click(screen.getByRole("button", { name: "Approve" }))
        await emit(notice("card", mode))
        await act(async () => {
            pending.resolve({ accepted: true, result: "" })
        })
        await emit(approval("card"))
        expect(screen.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
        if (mode === Mode.WITHDRAW) {
            expect(screen.queryByRole("article", { name: "Task card" })).not.toBeInTheDocument()
        } else {
            expect(
                within(screen.getByRole("article", { name: "Task card" })).getByText(
                    mode === Mode.RESOLVED ? "Handled elsewhere" : "Request expired",
                ),
            ).toBeVisible()
        }
        expect(other.getByRole("textbox")).toHaveValue("Preserved")
        expect(requests(Action.DISMISS)).toEqual([])
    })

    it("honors millisecond deadlines, leaves zero unlimited and rechecks expiration after hidden-view throttling", async () => {
        await mount()
        await emit(approval("expires", false, now + 250))
        await emit(approval("unlimited"))
        vi.setSystemTime(now + 251)
        visibility.mockReturnValue("visible")
        fireEvent(document, new Event("visibilitychange"))
        const expired = within(screen.getByRole("article", { name: "Task expires" }))
        expect(expired.getByText("Request expired")).toBeVisible()
        expect(expired.queryByRole("button", { name: "Approve" })).not.toBeInTheDocument()
        expect(
            within(screen.getByRole("article", { name: "Task unlimited" })).getByRole("button", { name: "Approve" }),
        ).toBeEnabled()
        expect(requests(Action.APPROVE)).toEqual([])
    })
})
