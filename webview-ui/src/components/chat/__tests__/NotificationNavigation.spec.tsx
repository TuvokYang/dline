import type { TaskFocusRequest, UiMessage } from "@shared/ExtensionMessage"
import { act, renderHook } from "@testing-library/react"
import { expect, it, vi } from "vitest"
import { type AnchoredPage, useJumpToMessage } from "../chat-view/components/layout/useJumpToMessage"
import { useTaskFocus } from "../chat-view/hooks/useTaskFocus"
import { createMessageWindowGeneration } from "../chat-view/utils/messageWindowGeneration"

const opening = { taskId: "source", taskInstanceId: "first" }
const click: TaskFocusRequest = { ...opening, messageTs: 42, requestId: "click-1" }
const message: UiMessage = { type: "say", say: "completion_result", text: "done", ts: 42 }

function navigation() {
    const showChat = vi.fn()
    const scroll = vi.fn()
    const fetchPage = vi.fn<() => Promise<AnchoredPage>>()
    const generation = createMessageWindowGeneration()
    const replace = vi.fn()
    const initialProps = { request: click, view: opening, hidden: true, loaded: 0 }
    const hook = renderHook(
        ({ request, view, hidden, loaded }) => {
            const take = useTaskFocus(request, view, showChat, hidden)
            const jump = useJumpToMessage({
                taskKey: view.taskInstanceId,
                generation,
                enterBrowsing: vi.fn(),
                isLoaded: (target) => target === loaded,
                fetchAnchoredPage: fetchPage,
                replaceWindow: replace,
                scrollToMessage: scroll,
            })
            return async () => {
                const ts = take()
                if (ts !== undefined) await jump(ts, "focus")
            }
        },
        { initialProps },
    )
    const update = (changes: Partial<typeof initialProps>) => hook.rerender({ ...initialProps, hidden: false, ...changes })
    return { showChat, scroll, fetchPage, replace, update, take: () => hook.result.current() }
}

it("reveals the source chat, waits for visibility and consumes each notification click once", async () => {
    const h = navigation()
    expect(h.showChat).toHaveBeenCalledOnce()
    await h.take()
    expect(h.fetchPage).not.toHaveBeenCalled()
    h.update({ loaded: 42 })
    await h.take()
    h.update({ loaded: 42, request: { ...click } })
    await h.take()
    expect(h.scroll).toHaveBeenCalledExactlyOnceWith(42, "smooth", "focus", expect.any(Function))
    h.update({ loaded: 42, request: { ...click, requestId: "click-2" } })
    await h.take()
    expect(h.scroll).toHaveBeenCalledTimes(2)
    expect(h.showChat).toHaveBeenCalledTimes(2)
})

it("lands on the exact offscreen message only after its anchored page renders", async () => {
    const h = navigation()
    h.update({ loaded: 15 })
    h.fetchPage.mockResolvedValue({ messages: [message], startIndex: 12, anchorFound: true })
    await h.take()
    expect(h.fetchPage).toHaveBeenCalledWith(42)
    expect(h.replace).toHaveBeenCalledWith(expect.objectContaining({ startIndex: 12 }), 42)
    expect(h.scroll).not.toHaveBeenCalled()
    h.update({ loaded: 42 })
    expect(h.scroll).toHaveBeenCalledExactlyOnceWith(42, "auto", "focus", expect.any(Function))
})

it("ignores a missing position, a late page and a click intended for another opening", async () => {
    const h = navigation()
    h.update({})
    h.fetchPage.mockResolvedValueOnce({ messages: [{ ...message, ts: 43 }], startIndex: 0, anchorFound: true })
    await h.take()
    const pending = Promise.withResolvers<AnchoredPage>()
    h.fetchPage.mockReturnValueOnce(pending.promise)
    h.update({ request: { ...click, requestId: "click-2" } })
    const jump = h.take()
    h.update({ view: { ...opening, taskInstanceId: "new" }, request: { ...click, requestId: "stale" }, loaded: 42 })
    await act(async () => {
        pending.resolve({ messages: [message], startIndex: 0, anchorFound: true })
        await jump
        await h.take()
    })
    expect(h.showChat).toHaveBeenCalledTimes(2)
    expect(h.replace).not.toHaveBeenCalled()
    expect(h.scroll).not.toHaveBeenCalled()
})
