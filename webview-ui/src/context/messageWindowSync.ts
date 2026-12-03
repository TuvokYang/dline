import type { UiMessage } from "@shared/ExtensionMessage"
import { orderMessagesByTs } from "../../../src/shared/message-order"

/**
 * Reconciliation of the local message window against a fetched window.
 *
 * Merging by timestamp alone can only ever add or replace. When the backend
 * drops messages — a checkpoint restore truncating the chat tail, a cancel
 * discarding an empty placeholder — the local window keeps every timestamp it
 * has ever seen, so the removed rows stay on screen.
 *
 * A fetch answers with a contiguous slice of the conversation, so within the
 * absolute range it covers it is authoritative: a timestamp the backend did
 * not return in that range no longer exists. Outside the range the fetch says
 * nothing, and those messages must be preserved.
 */

/*
 * Which copy of one row (same `ts`) the Webview keeps.
 *
 * Rows arrive by two routes on one ordered channel. The realtime row stream
 * carries every change in the order the extension made it, so its latest frame
 * is the newest copy the Webview has seen. A window fetch is a snapshot: its
 * content dates from when the extension read it, which is earlier than when it
 * arrives, and every frame published before that read has already arrived ahead
 * of it. Two rules follow:
 *   - a row never returns from settled to partial;
 *   - a partial copy inside a fetch is never newer than the copy already held.
 */

/** Whether a realtime frame may replace the held copy of its row. */
export function realtimeFrameSupersedes(held: UiMessage, frame: UiMessage): boolean {
    return held.partial === true || frame.partial !== true
}

/** Whether a fetched copy may replace the held copy of its row. */
export function fetchedCopySupersedes(fetched: UiMessage): boolean {
    return fetched.partial !== true
}

/**
 * Apply one realtime frame to the rendered window.
 *
 * A streaming row repeats its `ts` for every frame, so the position of a frame
 * is already known and no row moves. The window is therefore rebuilt around the
 * touched position: every other row keeps its identity, which is what lets the
 * render layer skip work instead of re-deriving the whole window per frame.
 *
 * A frame may still arrive out of order, and a settled row must never regress to
 * a partial copy. Both cases are decided by position and by
 * {@link realtimeFrameSupersedes} alone: the window is only re-sorted when it was
 * already unordered, so the streaming path never pays a second full sort.
 *
 * @param window Rows currently rendered, ordered by timestamp.
 * @param frame Realtime frame to apply.
 * @param mayStartRow Window-membership policy for a frame that begins a new row.
 *   A settled row may only join a window that still reaches the live tail, and
 *   that rule belongs to the caller that tracks the tail. Deciding it here would
 *   duplicate the window contract in a helper that cannot see it.
 * @returns `window` itself when the frame may not replace what is held.
 */
export function applyRealtimeFrame(
    window: UiMessage[],
    frame: UiMessage,
    mayStartRow?: (window: readonly UiMessage[]) => boolean,
): UiMessage[] {
    if (window.length === 0) {
        if (mayStartRow && !mayStartRow(window)) return window
        return [frame]
    }

    // Streaming frames sit at or near the tail, so a backward scan finds the row
    // in constant time while still coping with an out-of-order arrival.
    let index = window.length - 1
    while (index >= 0 && window[index].ts > frame.ts) index--

    if (index >= 0 && window[index].ts === frame.ts) {
        if (!realtimeFrameSupersedes(window[index], frame)) return window
        const replaced = [...window]
        replaced[index] = frame
        return replaced
    }

    if (mayStartRow && !mayStartRow(window)) return window
    const placed = [...window]
    placed.splice(index + 1, 0, frame)
    // Placing the frame after every row that precedes it keeps an ordered window
    // ordered, and `orderMessagesByTs` only re-sorts one that was not: the
    // streaming path never reaches the sort comparator.
    return orderMessagesByTs(placed)
}

/**
 * Apply a batch of realtime frames in arrival order.
 *
 * The last compatible frame of a row wins, exactly as consecutive frames on the
 * stream would. A batch accumulated while the view was hidden is drained through
 * this helper so one commit renders the latest copy of every buffered row.
 *
 * @param window Rows currently rendered, ordered by timestamp.
 * @param frames Frames to apply, in arrival order.
 * @param mayStartRow Window-membership policy for a frame that begins a new row.
 * @returns `window` itself when no frame changed anything.
 */
export function mergeRealtimeFrames(
    window: UiMessage[],
    frames: readonly UiMessage[],
    mayStartRow?: (window: readonly UiMessage[]) => boolean,
): UiMessage[] {
    let merged = window
    for (const frame of frames) merged = applyRealtimeFrame(merged, frame, mayStartRow)
    return merged
}

/** `say` kinds that report a failure, which is current state wherever it lands. */
const TERMINAL_SAY_KINDS: ReadonlySet<UiMessage["say"] & string> = new Set([
    "error",
    "error_retry",
    "diff_error",
    "clineignore_error",
    "command_permission_denied",
])

/**
 * Whether a realtime frame must reach the window immediately, even while the
 * Webview is hidden.
 *
 * A settled row is what the conversation finally says, and an ask is what the
 * user is being asked, so neither may wait for a visibility change to become
 * current state. A failure is the same kind of news. Only content in progress
 * is safe to coalesce, and only a streaming partial is that.
 *
 * @param frame Realtime frame that arrived.
 * @returns True when the frame may not be withheld.
 */
export function isTerminalRealtimeFrame(frame: UiMessage): boolean {
    if (frame.partial !== true || frame.type === "ask") return true
    return frame.say !== undefined && TERMINAL_SAY_KINDS.has(frame.say)
}

/**
 * Frames withheld from the window while the Webview is hidden.
 *
 * One row streams many times but only its latest copy matters, so the buffer is
 * keyed by timestamp: repeated frames of a row replace each other instead of
 * accumulating. A settled frame is never held (see
 * {@link isTerminalRealtimeFrame}), so no buffered copy can outrank it.
 *
 * Keying by row is not by itself a bound. A long turn emits many rows, and the
 * sidebar can stay hidden for all of them, so the number of rows in flight is a
 * property of the conversation rather than of the buffer. A caller must therefore
 * watch {@link RealtimeFrameBuffer.overflowing} and commit the held rows when it
 * turns true: dropping a row would lose output, while holding past the bound is
 * exactly the accumulation this buffer exists to prevent.
 */
export interface RealtimeFrameBuffer {
    /** Number of distinct rows held. */
    readonly size: number
    /** Characters of row text currently retained by the held copies. */
    readonly retainedCharacters: number
    /**
     * Whether the held rows have reached a bound and must be committed now.
     *
     * Reaching a bound is a request to commit, never a reason to drop: a caller
     * that takes the held rows on this signal loses nothing, and one that keeps
     * holding past it grows without limit.
     */
    readonly overflowing: boolean
    /** Hold the latest copy of one row. */
    hold(frame: UiMessage): void
    /**
     * Forget one row.
     *
     * A row that settled, or whose task is no longer shown, must not be restored
     * from a copy buffered before that happened.
     */
    discard(ts: number): void
    /** Remove and return the held rows in timestamp order. */
    take(): UiMessage[]
    /** Drop every held row. */
    clear(): void
}

/** Bounds a {@link RealtimeFrameBuffer} holds itself to. */
export interface RealtimeFrameBufferBounds {
    /** Rows that may be withheld at once. */
    maxRows?: number
    /** Characters of held row text that may be retained at once. */
    maxRetainedCharacters?: number
}

/**
 * Rows a hidden view may withhold before it has to commit them.
 *
 * Far above the handful of rows an ordinary turn keeps in flight, and small
 * enough that a task streaming thousands of rows into a hidden sidebar commits
 * them in batches instead of accumulating the whole turn in a buffer nobody can
 * see.
 */
export const REALTIME_FRAME_BUFFER_MAX_ROWS = 200

/**
 * Characters of held text a hidden view may retain before it has to commit.
 *
 * Rows differ enormously in size — a command row can hold a whole build log, a
 * reasoning row a long transcript — so counting rows alone would let a few
 * frames retain megabytes. The bound is on the content; a single frame larger
 * than it is committed the moment it is held rather than dropped.
 */
export const REALTIME_FRAME_BUFFER_MAX_RETAINED_CHARACTERS = 256 * 1024

/**
 * Text a held copy keeps in memory.
 *
 * A withheld row is usually the growing one, so the text it carries is what the
 * buffer costs. Images and file references are covered by the row bound instead
 * of being guessed at here.
 *
 * @param frame Row about to be withheld.
 * @returns Length of the text the copy retains.
 */
function retainedTextCharacters(frame: UiMessage): number {
    let characters = 0
    if (frame.text) characters += frame.text.length
    if (frame.reasoning) characters += frame.reasoning.length
    if (frame.commandOutput) characters += frame.commandOutput.length
    return characters
}

/** Create an empty {@link RealtimeFrameBuffer}. */
export function createRealtimeFrameBuffer(bounds: RealtimeFrameBufferBounds = {}): RealtimeFrameBuffer {
    const maxRows = bounds.maxRows ?? REALTIME_FRAME_BUFFER_MAX_ROWS
    const maxRetainedCharacters = bounds.maxRetainedCharacters ?? REALTIME_FRAME_BUFFER_MAX_RETAINED_CHARACTERS
    // Each copy is stored with the size it costs, so replacing a row accounts for
    // the copy it displaces instead of counting the row twice.
    const frames = new Map<number, { frame: UiMessage; characters: number }>()
    let retainedCharacters = 0
    const forget = (ts: number) => {
        const held = frames.get(ts)
        if (!held) return
        retainedCharacters -= held.characters
        frames.delete(ts)
    }
    return {
        get size() {
            return frames.size
        },
        get retainedCharacters() {
            return retainedCharacters
        },
        get overflowing() {
            return frames.size >= maxRows || retainedCharacters >= maxRetainedCharacters
        },
        hold(frame) {
            forget(frame.ts)
            const characters = retainedTextCharacters(frame)
            frames.set(frame.ts, { frame, characters })
            retainedCharacters += characters
        },
        discard(ts) {
            forget(ts)
        },
        take() {
            const held = [...frames.values()].map((entry) => entry.frame).sort((left, right) => left.ts - right.ts)
            frames.clear()
            retainedCharacters = 0
            return held
        },
        clear() {
            frames.clear()
            retainedCharacters = 0
        },
    }
}

/**
 * Swap each fetched row the fetch may not replace for the copy already held.
 *
 * @param held Rows currently rendered.
 * @param fetched Rows a fetch returned.
 * @returns `fetched`, with held copies kept where they take precedence.
 */
export function preferHeldCopies(held: readonly UiMessage[], fetched: UiMessage[]): UiMessage[] {
    const heldByTs = new Map(held.map((message) => [message.ts, message]))
    return fetched.map((message) => {
        const current = heldByTs.get(message.ts)
        return current && !fetchedCopySupersedes(message) ? current : message
    })
}

/**
 * Carry realtime rows that landed after a reconciliation into its result.
 *
 * A fetch is reconciled against the rows as last rendered, but realtime frames
 * queued since then are not rendered yet. Committing the reconciled rows as-is
 * would discard them, a settled row among them. Rows the reconciliation saw keep
 * its verdict; a row whose copy changed since then keeps the realtime copy when
 * that copy takes precedence; a row appended after the reconciled tail since
 * then is kept. Rows that appeared ahead of the tail are left out, as before,
 * because keeping them would shift the window start the reconciliation chose.
 *
 * @param current Rows as they stand now, including queued realtime frames.
 * @param base Rows the reconciliation was computed from.
 * @param reconciled Result of that reconciliation.
 * @returns `reconciled` with the later realtime rows applied.
 */
export function rebaseMessageWindow(
    current: readonly UiMessage[],
    base: readonly UiMessage[],
    reconciled: UiMessage[],
): UiMessage[] {
    if (current === base) return reconciled
    const baseByTs = new Map(base.map((message) => [message.ts, message]))
    const currentByTs = new Map(current.map((message) => [message.ts, message]))
    const kept = reconciled.map((message) => {
        const live = currentByTs.get(message.ts)
        const changedSince = live !== undefined && live !== baseByTs.get(message.ts)
        return changedSince && realtimeFrameSupersedes(message, live) ? live : message
    })
    const tailTs = reconciled.at(-1)?.ts ?? Number.NEGATIVE_INFINITY
    const appended = current.filter((message) => message.ts > tailTs && !baseByTs.has(message.ts))
    if (appended.length === 0) return kept
    return [...kept, ...appended].sort((left, right) => left.ts - right.ts)
}

/** A fetched window together with the absolute range it covers. */
export interface FetchedMessageWindow {
    /** Messages returned by the backend, ordered by timestamp. */
    messages: UiMessage[]
    /** Absolute index of the first returned message. */
    startIndex: number
    /** Total messages the backend holds, when reported. */
    total?: number
}

/** The local window, described the same way. */
export interface LocalMessageWindow {
    messages: UiMessage[]
    startIndex: number
}

/** Result of reconciling the local window against a fetched one. */
export interface ReconciledMessageWindow {
    messages: UiMessage[]
    startIndex: number
    /** True when the reconciliation dropped locally held messages. */
    removed: boolean
}

export interface MessageWindowReconciliationOptions {
    /**
     * Local timestamps present when the fetch started. A timestamp absent from
     * this set arrived after the backend snapshot began and must survive an
     * omission from that older snapshot.
     */
    localTimestampsAtFetchStart?: ReadonlySet<number>
    /** Keep in-flight rows while the task is actively streaming. */
    preserveOmittedPartials?: boolean
    /** The backend explicitly changed window membership, so omissions are deletions. */
    authoritativeOmissions?: boolean
    /**
     * The backend renumbered the conversation, so no local position addresses
     * the same row any more. The fetch becomes the window instead of merging
     * into it.
     */
    replaceWindow?: boolean
}

/**
 * Merge a fetched window into the local one, honouring backend deletions.
 *
 * @param local Currently rendered window.
 * @param fetched Window just returned by the backend.
 * @returns Reconciled window and whether messages were dropped.
 */
export function reconcileMessageWindow(
    local: LocalMessageWindow,
    fetched: FetchedMessageWindow,
    options: MessageWindowReconciliationOptions = {},
): ReconciledMessageWindow {
    if (fetched.messages.length === 0) {
        // An empty answer proves deletion only when the backend also reports an
        // empty conversation. Otherwise it is a range that holds nothing yet.
        if (fetched.total === 0) {
            return { messages: [], startIndex: 0, removed: local.messages.length > 0 }
        }
        return { messages: local.messages, startIndex: local.startIndex, removed: false }
    }

    if (local.messages.length === 0) {
        return { messages: fetched.messages, startIndex: fetched.startIndex, removed: false }
    }

    if (options.replaceWindow === true) {
        return replaceMessageWindow(local, fetched, options)
    }

    const coveredFrom = fetched.startIndex
    const coveredTo = fetched.startIndex + fetched.messages.length - 1
    const localEndExclusive = local.startIndex + local.messages.length
    const fetchedEndExclusive = fetched.startIndex + fetched.messages.length
    const windowsTouch = fetched.startIndex <= localEndExclusive && fetchedEndExclusive >= local.startIndex
    if (local.messages.length > 0 && !windowsTouch) {
        // A disjoint fetch cannot be represented by the contiguous-window contract.
        // Keeping the current window is safer than inventing absolute indexes for
        // the gap; callers that intend a jump must replace the window explicitly.
        return { messages: local.messages, startIndex: local.startIndex, removed: false }
    }

    const authoritativeTs = new Set(fetched.messages.map((message) => message.ts))
    const oldestFetchedTs = fetched.messages[0].ts
    const newestFetchedTs = fetched.messages[fetched.messages.length - 1].ts
    const fetchedReachesBackendTail = fetched.total !== undefined && fetchedEndExclusive >= fetched.total

    // The fetch reports absolute indexes, but the local window indexes its own
    // slice. Timestamps are the only identity shared by both, so the covered
    // span is expressed as the timestamp interval the fetch actually returned.
    //
    // Two different questions are settled here, and conflating them is what
    // broke either deletion or ordering in the past:
    //   - which timestamps still exist: the fetch is authoritative inside its
    //     span, so a local message it omits has been deleted;
    //   - what a surviving timestamp contains: the fetch is not authoritative,
    //     because a slow response can carry an older snapshot than a realtime
    //     event that already arrived.
    const survivors: UiMessage[] = []
    const localByTs = new Map(local.messages.map((message) => [message.ts, message]))
    let removed = false

    for (const message of local.messages) {
        const withinFetchedSpan = message.ts >= oldestFetchedTs && message.ts <= newestFetchedTs
        // A latest-window fetch is also authoritative after its newest timestamp:
        // when it reaches the reported backend tail, a locally held later row is a
        // deleted tail row rather than content outside the fetched range.
        const beyondFetchedTail = fetchedReachesBackendTail && message.ts > newestFetchedTs
        const arrivedAfterFetchStarted = options.localTimestampsAtFetchStart?.has(message.ts) === false
        const preserveOmittedMessage =
            arrivedAfterFetchStarted ||
            (options.authoritativeOmissions !== true && message.partial === true && options.preserveOmittedPartials === true)
        if ((withinFetchedSpan || beyondFetchedTail) && !authoritativeTs.has(message.ts) && !preserveOmittedMessage) {
            removed = true
            continue
        }
        if (authoritativeTs.has(message.ts)) {
            continue
        }
        survivors.push(message)
    }

    const resolved = fetched.messages.map((fetchedMessage) =>
        resolveFetchedCopy(fetchedMessage, localByTs.get(fetchedMessage.ts)),
    )

    const merged = [...survivors, ...resolved].sort((left, right) => left.ts - right.ts)

    // A survivor older than the fetched span still sits before it, so the window
    // start moves back to whichever of the two is lower.
    const leadingSurvivors = survivors.filter((message) => message.ts < oldestFetchedTs).length
    const startIndex = Math.max(0, Math.min(local.startIndex, coveredFrom - leadingSurvivors))

    // Keep the covered bound referenced so the intent of the range stays visible
    // to readers of this contract.
    void coveredTo

    return { messages: merged, startIndex, removed }
}

/**
 * Replace a local window whose positions no longer address the backend's rows.
 *
 * Only a row that reached the window after the fetch started survives, after
 * the page's tail: the page is an older snapshot than that row.
 */
function replaceMessageWindow(
    local: LocalMessageWindow,
    fetched: FetchedMessageWindow,
    options: MessageWindowReconciliationOptions,
): ReconciledMessageWindow {
    const fetchedTs = new Set(fetched.messages.map((message) => message.ts))
    const newestFetchedTs = fetched.messages[fetched.messages.length - 1].ts
    const localByTs = new Map(local.messages.map((message) => [message.ts, message]))
    const arrivedLater = local.messages.filter(
        (message) =>
            options.localTimestampsAtFetchStart?.has(message.ts) === false &&
            !fetchedTs.has(message.ts) &&
            message.ts > newestFetchedTs,
    )
    const resolved = fetched.messages.map((fetchedMessage) =>
        resolveFetchedCopy(fetchedMessage, localByTs.get(fetchedMessage.ts)),
    )
    const keptCount = resolved.filter((message) => localByTs.has(message.ts)).length + arrivedLater.length
    return {
        messages: [...resolved, ...arrivedLater],
        startIndex: fetched.startIndex,
        removed: keptCount < local.messages.length,
    }
}

/**
 * Choose which copy of a row both windows hold.
 *
 * A settled fetch supersedes a local in-flight frame. Any other local copy is at
 * least as recent as the response, which may have been in flight while a newer
 * realtime frame arrived.
 */
function resolveFetchedCopy(fetchedMessage: UiMessage, localMessage: UiMessage | undefined): UiMessage {
    if (!localMessage || (localMessage.partial === true && fetchedCopySupersedes(fetchedMessage))) return fetchedMessage
    if (localMessage.messageIndex === fetchedMessage.messageIndex) return localMessage
    // Content precedence does not freeze a position that a committed rewrite moved.
    const projected = { ...localMessage }
    delete projected.messageIndex
    if (fetchedMessage.messageIndex !== undefined) projected.messageIndex = fetchedMessage.messageIndex
    return projected
}

/**
 * Decide whether the local window can still be trusted against a total.
 *
 * @param localLength Number of locally held messages.
 * @param localStartIndex Absolute index of the first local message.
 * @param total Total messages reported by the backend.
 * @returns True when the local window claims more messages than exist.
 */
export function isMessageWindowOverfull(localLength: number, localStartIndex: number, total: number): boolean {
    return localStartIndex + localLength > total
}

/**
 * Report whether a realtime tail message may be appended to the current window.
 *
 * State and partial-message streams can arrive in either order, so a window that
 * ends one item before the reported total is still the live tail. A window with
 * a larger gap is an older browsing slice and must not receive a tail message.
 */
export function canAppendRealtimeMessage(localLength: number, localStartIndex: number, total: number): boolean {
    const localEndExclusive = localStartIndex + localLength
    return localEndExclusive >= Math.max(0, total - 1)
}
