import type { UiMessage } from "@shared/ExtensionMessage"
import { describe, expect, it, vi } from "vitest"

import {
    applyRealtimeFrame,
    canAppendRealtimeMessage,
    createRealtimeFrameBuffer,
    isMessageWindowOverfull,
    isTerminalRealtimeFrame,
    mergeRealtimeFrames,
    preferHeldCopies,
    REALTIME_FRAME_BUFFER_MAX_ROWS,
    rebaseMessageWindow,
    reconcileMessageWindow,
} from "./messageWindowSync"

/**
 * Build a minimal message identified by its timestamp.
 *
 * @param ts Message timestamp.
 * @param partial Whether the message is a streaming frame.
 * @returns Message usable by the reconciliation contract.
 */
function message(ts: number, partial?: boolean): UiMessage {
    return { ts, type: "say", say: "text", text: `m${ts}`, partial } as UiMessage
}

/** A copy of row `ts` carrying `text`, as one frame or snapshot would. */
function copy(ts: number, text: string, partial: boolean): UiMessage {
    return { ts, type: "say", say: "text", text, partial } as UiMessage
}

// A fetch is a snapshot read before it arrives; every stream frame published
// before that read arrived ahead of it. Its partial copy is therefore never
// newer than the held one, and a row never returns from settled to partial.
describe("row copy precedence", () => {
    it("keeps the held partial when a fetch carries an older partial of the row", () => {
        const newer = copy(2, "abcdef", true)

        const result = reconcileMessageWindow(
            { messages: [message(1), newer], startIndex: 0 },
            { messages: [message(1), copy(2, "abc", true)], startIndex: 0, total: 2 },
        )

        expect(result.messages[1]).toBe(newer)
    })

    it("lets a settled fetched copy replace a held partial", () => {
        const settled = copy(2, "abcdef!", false)

        const result = reconcileMessageWindow(
            { messages: [message(1), copy(2, "abc", true)], startIndex: 0 },
            { messages: [message(1), settled], startIndex: 0, total: 2 },
        )

        expect(result.messages[1]).toBe(settled)
    })

    it("keeps held copies over partial rows of a replacing page", () => {
        const settled = copy(2, "final", false)
        const fetched = [message(1), copy(2, "draft", true), copy(3, "new", true)]

        expect(preferHeldCopies([settled], fetched)).toEqual([message(1), settled, copy(3, "new", true)])
    })
})

describe("source-index projection metadata", () => {
    it.each([false, true])("refreshes moved source indices without regressing settled bodies (replace=%s)", (replaceWindow) => {
        const held = [100, 200, 300, 400, 500].map((ts, messageIndex) => ({
            ...message(ts),
            messageIndex,
            text: `live-${ts}`,
        }))
        const fetched = [100, 300, 400, 500].map((ts, messageIndex) => ({
            ...message(ts),
            messageIndex,
            text: `snapshot-${ts}`,
        }))
        const result = reconcileMessageWindow(
            { messages: held, startIndex: 0 },
            { messages: fetched, startIndex: 0, total: 4 },
            { replaceWindow },
        )
        expect(result.messages.map(({ ts, messageIndex, text }) => [ts, messageIndex, text])).toEqual([
            [100, 0, "live-100"],
            [300, 1, "live-300"],
            [400, 2, "live-400"],
            [500, 3, "live-500"],
        ])
        expect(held.map(({ messageIndex }) => messageIndex)).toEqual([0, 1, 2, 3, 4])
        expect(fetched[1].text).toBe("snapshot-300")
    })

    it.each([0, undefined])("preserves source index %s from the accepted page without inventing a default", (messageIndex) => {
        const held = { ...message(100), text: "live", messageIndex: 7 }
        const result = reconcileMessageWindow(
            { messages: [held], startIndex: 0 },
            { messages: [{ ...message(100), messageIndex }], startIndex: 0, total: 1 },
        )
        expect(result.messages[0].text).toBe("live")
        expect(result.messages[0].messageIndex).toBe(messageIndex)
        if (messageIndex === undefined) expect(result.messages[0]).not.toHaveProperty("messageIndex")
        expect(held.messageIndex).toBe(7)
    })
})

describe("rebaseMessageWindow", () => {
    it("returns the reconciled rows when nothing arrived since the base", () => {
        const base = [message(1)]
        const reconciled = [message(1), message(2)]

        expect(rebaseMessageWindow(base, base, reconciled)).toBe(reconciled)
    })

    // The fetch was reconciled before the settle frame was rendered; committing
    // its stale partial would drop the settled row the stream already delivered.
    it("keeps a settle frame that landed after the base was read", () => {
        const draft = copy(2, "draft", true)
        const settled = copy(2, "final", false)

        const result = rebaseMessageWindow([message(1), settled], [message(1), draft], [message(1), draft])

        expect(result).toEqual([message(1), settled])
    })

    it("keeps the reconciled copy when a later frame would regress it", () => {
        const settled = copy(2, "final", false)

        const result = rebaseMessageWindow([copy(2, "late", true)], [copy(2, "draft", true)], [settled])

        expect(result).toEqual([settled])
    })

    it("keeps rows appended after the reconciled tail and leaves deletions deleted", () => {
        const result = rebaseMessageWindow([message(1), message(2), message(3)], [message(1), message(2)], [message(1)])

        expect(result.map((row) => row.ts)).toEqual([1, 3])
    })
})

describe("reconcileMessageWindow", () => {
    it("adopts the fetched absolute start when the local window is empty", () => {
        const fetchedMessages = [message(1001), message(1002)]

        const result = reconcileMessageWindow(
            { messages: [], startIndex: 0 },
            { messages: fetchedMessages, startIndex: 1001, total: 1201 },
        )

        expect(result.messages).toBe(fetchedMessages)
        expect(result.startIndex).toBe(1001)
        expect(result.removed).toBe(false)
    })

    it("drops a message the backend removed inside the fetched span", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3)], startIndex: 0 },
            { messages: [message(1), message(3)], startIndex: 0, total: 2 },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 3])
        expect(result.removed).toBe(true)
    })

    it("drops deleted local tail rows when the fetched window reaches the backend tail", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3), message(4)], startIndex: 0 },
            { messages: [message(1), message(2)], startIndex: 0, total: 2 },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 2])
        expect(result.removed).toBe(true)
    })

    it("preserves a durable row that arrived after the fetched snapshot started", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3)], startIndex: 0 },
            { messages: [message(1), message(2)], startIndex: 0, total: 2 },
            { localTimestampsAtFetchStart: new Set([1, 2]) },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 2, 3])
        expect(result.removed).toBe(false)
    })

    it("preserves a partial that arrived after the fetched snapshot started", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3, true)], startIndex: 0 },
            { messages: [message(1), message(4)], startIndex: 0, total: 2 },
            { localTimestampsAtFetchStart: new Set([1, 2]) },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 3, 4])
        expect(result.removed).toBe(true)
    })

    it("preserves an already visible partial while the task is still streaming", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3, true)], startIndex: 0 },
            { messages: [message(1), message(4)], startIndex: 0, total: 2 },
            { localTimestampsAtFetchStart: new Set([1, 2, 3]), preserveOmittedPartials: true },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 3, 4])
    })

    it("drops an omitted partial when a window invalidation makes backend deletion authoritative", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3, true)], startIndex: 0 },
            { messages: [message(1), message(4)], startIndex: 0, total: 2 },
            {
                localTimestampsAtFetchStart: new Set([1, 2, 3]),
                preserveOmittedPartials: true,
                authoritativeOmissions: true,
            } as Parameters<typeof reconcileMessageWindow>[2] & { authoritativeOmissions: true },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 4])
        expect(result.removed).toBe(true)
    })

    it("keeps a restore that truncated the tail and appended a new message", () => {
        // Restore removed ts=3 and appended ts=4, so the total is unchanged and
        // only the fetched span can reveal the deletion.
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3)], startIndex: 0 },
            { messages: [message(1), message(2), message(4)], startIndex: 0, total: 3 },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 2, 4])
        expect(result.removed).toBe(true)
    })

    it("preserves local messages older than the fetched span", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(5)], startIndex: 10 },
            { messages: [message(5), message(6)], startIndex: 12, total: 14 },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([1, 2, 5, 6])
        expect(result.removed).toBe(false)
    })

    it("refuses to merge disjoint windows into a fake contiguous slice", () => {
        const local = { messages: [message(1), message(2)], startIndex: 0 }

        const result = reconcileMessageWindow(local, {
            messages: [message(900), message(901)],
            startIndex: 900,
            total: 1_000,
        })

        expect(result.messages).toBe(local.messages)
        expect(result.startIndex).toBe(0)
        expect(result.removed).toBe(false)
    })

    // Importing a legacy history renumbers its rows, so the positions of a window
    // read before the import address different rows afterwards.
    it("replaces a renumbered window with a page that does not touch it", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2)], startIndex: 0 },
            { messages: [message(900), message(901)], startIndex: 900, total: 1_000 },
            { replaceWindow: true },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([900, 901])
        expect(result.startIndex).toBe(900)
        expect(result.removed).toBe(true)
    })

    it("does not merge renumbered rows that only appear to touch the page", () => {
        // A merge would keep rows 1 and 2 and move the start back to 8, claiming
        // positions the renumbered conversation gives to other rows.
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(3), message(4), message(5)], startIndex: 0 },
            { messages: [message(3), message(4), message(5), message(6)], startIndex: 10, total: 14 },
            { replaceWindow: true },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([3, 4, 5, 6])
        expect(result.startIndex).toBe(10)
    })

    it("keeps a row that arrived while the replacing page was in flight", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(7, true)], startIndex: 0 },
            { messages: [message(5), message(6)], startIndex: 50, total: 52 },
            { replaceWindow: true, localTimestampsAtFetchStart: new Set([1, 2]) },
        )

        expect(result.messages.map((entry) => entry.ts)).toEqual([5, 6, 7])
        expect(result.startIndex).toBe(50)
    })

    it("moves the window start back to cover preserved leading messages", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2), message(5)], startIndex: 10 },
            { messages: [message(5), message(6)], startIndex: 12, total: 14 },
        )

        expect(result.startIndex).toBe(10)
    })

    it("replaces a local partial with the durable fetched message", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1), message(2, true)], startIndex: 0 },
            { messages: [message(1), message(2)], startIndex: 0, total: 2 },
        )

        expect(result.messages.map((entry) => entry.partial)).toEqual([undefined, undefined])
    })

    it("does not let a slow response overwrite a newer durable local message", () => {
        // The realtime stream already upgraded ts=2 to an ask; a fetch that was
        // in flight before that must not push the older say back on screen.
        const durableAsk = { ts: 2, type: "ask", ask: "completion_result", text: "Completed" } as UiMessage
        const staleSay = { ts: 2, type: "say", say: "completion_result", text: "Completed" } as UiMessage

        const result = reconcileMessageWindow(
            { messages: [message(1), durableAsk], startIndex: 0 },
            { messages: [message(1), staleSay], startIndex: 0, total: 2 },
        )

        expect(result.messages[1]).toBe(durableAsk)
        expect(result.removed).toBe(false)
    })

    it("clears the window when the backend reports an empty conversation", () => {
        const result = reconcileMessageWindow(
            { messages: [message(1)], startIndex: 0 },
            { messages: [], startIndex: 0, total: 0 },
        )

        expect(result.messages).toEqual([])
        expect(result.startIndex).toBe(0)
        expect(result.removed).toBe(true)
    })

    it("treats an empty answer for a non-empty conversation as no information", () => {
        const local = { messages: [message(1), message(2)], startIndex: 0 }

        const result = reconcileMessageWindow(local, { messages: [], startIndex: 40, total: 40 })

        expect(result.messages).toBe(local.messages)
        expect(result.removed).toBe(false)
    })
})

// A streaming row repeats its `ts` for every frame, so the window position of a
// frame is already known. Touching only that position keeps every other row's
// identity, which is what lets the render layer skip the whole window.
describe("applyRealtimeFrame", () => {
    it("replaces the row in place without touching its neighbours", () => {
        const a = message(1)
        const b = copy(2, "abc", true)
        const c = message(3)

        const result = applyRealtimeFrame([a, b, c], copy(2, "abcdef", true))

        expect(result[1].text).toBe("abcdef")
        expect(result[0]).toBe(a)
        expect(result[2]).toBe(c)
        expect(result.map((row) => row.ts)).toEqual([1, 2, 3])
    })

    it("returns the same window when a partial may not replace a settled row", () => {
        const held = [message(1), copy(2, "final", false)]
        const settled = held[1]

        const laterPartial = applyRealtimeFrame(held, copy(2, "stale", true))

        expect(laterPartial).toBe(held)
        expect(held[1]).toBe(settled)
    })

    // A settled frame is authoritative even when the held copy is settled too:
    // a command row changes execution mode after its first durable copy.
    it("applies a settled frame over a settled row and leaves neighbours alone", () => {
        const first = message(1)
        const running = copy(2, "running", false)
        const last = message(3)

        const result = applyRealtimeFrame([first, running, last], copy(2, "background", false))

        expect(result.map((row) => row.text)).toEqual(["m1", "background", "m3"])
        expect(result[0]).toBe(first)
        expect(result[2]).toBe(last)
    })

    it("appends a newer tail row without re-sorting the window", () => {
        const window = [message(1), message(2)]
        const sortSpy = vi.spyOn(Array.prototype, "sort")
        try {
            const result = applyRealtimeFrame(window, message(3))

            expect(result.map((row) => row.ts)).toEqual([1, 2, 3])
            expect(result[0]).toBe(window[0])
            expect(result[1]).toBe(window[1])
            expect(sortSpy).not.toHaveBeenCalled()
        } finally {
            sortSpy.mockRestore()
        }
    })

    it("inserts an out-of-order row at its ordered position", () => {
        const window = [message(1), message(3), message(4)]

        const result = applyRealtimeFrame(window, message(2))

        expect(result.map((row) => row.ts)).toEqual([1, 2, 3, 4])
        expect(result[0]).toBe(window[0])
        expect(result[2]).toBe(window[1])
        expect(result[3]).toBe(window[2])
    })

    it("falls back to an ordered merge when the window arrives unordered", () => {
        const unordered = [message(3), message(1)]

        const result = applyRealtimeFrame(unordered, message(2))

        expect(result.map((row) => row.ts)).toEqual([1, 2, 3])
    })

    it("keeps an empty window working", () => {
        const frame = message(5)

        expect(applyRealtimeFrame([], frame)).toEqual([frame])
    })
})

describe("mergeRealtimeFrames", () => {
    it("folds frames in arrival order so the last compatible frame wins", () => {
        const window = [message(1)]
        const frames = [copy(2, "draft", true), copy(2, "draft longer", true), message(3)]

        const result = mergeRealtimeFrames(window, frames)

        expect(result.map((row) => [row.ts, row.text])).toEqual([
            [1, "m1"],
            [2, "draft longer"],
            [3, "m3"],
        ])
    })

    it("never lets a buffered partial run past a terminal row", () => {
        const settled = copy(2, "final", false)

        const result = mergeRealtimeFrames([message(1), settled], [copy(2, "late draft", true)])

        expect(result[1]).toBe(settled)
    })

    it("returns the same window for an empty batch", () => {
        const window = [message(1)]

        expect(mergeRealtimeFrames(window, [])).toBe(window)
    })
})

describe("canAppendRealtimeMessage", () => {
    it("accepts the live tail when state is current or one message ahead", () => {
        expect(canAppendRealtimeMessage(200, 800, 1_000)).toBe(true)
        expect(canAppendRealtimeMessage(200, 800, 1_001)).toBe(true)
    })

    it("rejects a realtime tail append into an older browsing window", () => {
        expect(canAppendRealtimeMessage(200, 0, 1_000)).toBe(false)
    })
})

describe("isMessageWindowOverfull", () => {
    it("detects a window claiming more messages than the backend holds", () => {
        expect(isMessageWindowOverfull(10, 0, 9)).toBe(true)
    })

    it("accepts a window that fits the reported total", () => {
        expect(isMessageWindowOverfull(10, 0, 10)).toBe(false)
        expect(isMessageWindowOverfull(10, 30, 40)).toBe(false)
    })
})

// Withholding a frame while the view is hidden is only safe for content that is
// still being written. Everything else is current state and must not wait.
describe("isTerminalRealtimeFrame", () => {
    it("treats a settled row as current state", () => {
        expect(isTerminalRealtimeFrame(copy(2, "final", false))).toBe(true)
    })

    it("treats a streaming ask as current state", () => {
        const ask = { ts: 2, type: "ask", ask: "command", text: "run?", partial: true } as UiMessage

        expect(isTerminalRealtimeFrame(ask)).toBe(true)
    })

    it("treats a streaming failure as current state", () => {
        const failure = { ts: 2, type: "say", say: "error", text: "boom", partial: true } as UiMessage

        expect(isTerminalRealtimeFrame(failure)).toBe(true)
    })

    it("treats a streaming body as content that may be coalesced", () => {
        expect(isTerminalRealtimeFrame(copy(2, "half a sen", true))).toBe(false)
    })
})

describe("createRealtimeFrameBuffer", () => {
    it("keeps one copy per row instead of growing with the number of frames", () => {
        const buffer = createRealtimeFrameBuffer()
        for (let frame = 0; frame < 500; frame++) {
            buffer.hold(copy(7, `chunk ${frame}`, true))
        }

        expect(buffer.size).toBe(1)
        expect(buffer.take()).toEqual([copy(7, "chunk 499", true)])
        expect(buffer.size).toBe(0)
    })

    it("drains held rows in timestamp order regardless of arrival order", () => {
        const buffer = createRealtimeFrameBuffer()
        buffer.hold(copy(30, "third", true))
        buffer.hold(copy(10, "first", true))
        buffer.hold(copy(20, "second", true))

        expect(buffer.take().map((row) => row.ts)).toEqual([10, 20, 30])
    })

    it("does not restore a row that settled before the drain", () => {
        const buffer = createRealtimeFrameBuffer()
        buffer.hold(copy(7, "draft", true))
        buffer.discard(7)

        expect(buffer.take()).toEqual([])
    })
})

// Keying by row dedupes one row's frames but says nothing about how many rows a
// turn emits, and the sidebar can stay hidden for all of them. The bound is
// therefore on real rows and real text, and reaching it asks the owner to commit
// the held batch rather than letting the buffer grow.
describe("createRealtimeFrameBuffer bounds", () => {
    it("reports the rows and text it retains as one copy of each row", () => {
        const buffer = createRealtimeFrameBuffer()

        buffer.hold(copy(7, "abc", true))
        buffer.hold(copy(8, "de", true))

        expect(buffer.size).toBe(2)
        expect(buffer.retainedCharacters).toBe(5)
    })

    it("counts a replaced row once instead of adding its frames together", () => {
        const buffer = createRealtimeFrameBuffer()

        for (const text of ["a", "abcdefgh", "xy"]) buffer.hold(copy(7, text, true))

        expect(buffer.size).toBe(1)
        expect(buffer.retainedCharacters).toBe(2)
    })

    it("subtracts a discarded row from the text it retains", () => {
        const buffer = createRealtimeFrameBuffer()
        buffer.hold(copy(7, "abc", true))
        buffer.hold(copy(8, "de", true))

        buffer.discard(7)

        expect(buffer.retainedCharacters).toBe(2)
    })

    it("asks for a commit once it holds the rows it was allowed", () => {
        const buffer = createRealtimeFrameBuffer({ maxRows: 2 })

        buffer.hold(copy(1, "a", true))
        expect(buffer.overflowing).toBe(false)
        buffer.hold(copy(2, "b", true))

        // Held, not dropped: the owner commits these rows and loses nothing.
        expect(buffer.overflowing).toBe(true)
        expect(buffer.size).toBe(2)
        expect(buffer.take().map((row) => row.ts)).toEqual([1, 2])
        expect(buffer.overflowing).toBe(false)
    })

    it("asks for a commit on retained text even when every row is distinct and small", () => {
        const buffer = createRealtimeFrameBuffer({ maxRows: 1_000, maxRetainedCharacters: 10 })

        buffer.hold(copy(1, "12345", true))
        expect(buffer.overflowing).toBe(false)
        buffer.hold(copy(2, "123456", true))

        expect(buffer.overflowing).toBe(true)
        expect(buffer.size).toBe(2)
    })

    it("asks for a commit on a single frame larger than the whole text bound", () => {
        const buffer = createRealtimeFrameBuffer({ maxRetainedCharacters: 16 })

        buffer.hold(copy(1, "x".repeat(4_096), true))

        // One oversized row still arrives; the buffer asks for the commit rather
        // than refusing the row, so no output is lost.
        expect(buffer.overflowing).toBe(true)
        expect(buffer.take()).toHaveLength(1)
    })

    it("counts command output and reasoning against the text bound", () => {
        const buffer = createRealtimeFrameBuffer({ maxRetainedCharacters: 10 })

        buffer.hold({ ts: 1, type: "say", say: "command_output", commandOutput: "123456", partial: true } as UiMessage)
        buffer.hold({ ts: 2, type: "say", say: "reasoning", reasoning: "123456", partial: true } as UiMessage)

        expect(buffer.overflowing).toBe(true)
    })

    it("does not ask for a commit within the default bounds", () => {
        const buffer = createRealtimeFrameBuffer()

        for (let row = 0; row < REALTIME_FRAME_BUFFER_MAX_ROWS - 1; row++) buffer.hold(copy(row + 1, "chunk", true))

        expect(buffer.overflowing).toBe(false)
    })
})

// A row that begins while the reader is in history belongs to that history, not
// to the tail, so accepting it is the caller's decision.
describe("applyRealtimeFrame row membership", () => {
    it("leaves the window untouched when the caller refuses a new row", () => {
        const window = [message(1), message(2)]

        expect(applyRealtimeFrame(window, message(9), () => false)).toBe(window)
    })

    it("still replaces a held row when the caller refuses new rows", () => {
        const window = [message(1), copy(2, "abc", true)]

        const result = applyRealtimeFrame(window, copy(2, "abcdef", true), () => false)

        expect(result[1].text).toBe("abcdef")
        expect(result[0]).toBe(window[0])
    })

    it("applies the same rule to a drained batch", () => {
        const window = [message(1), message(2)]

        expect(mergeRealtimeFrames(window, [message(9)], () => false)).toBe(window)
    })
})
