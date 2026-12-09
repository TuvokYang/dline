import { createHash } from "node:crypto"
import type { Stats } from "node:fs"
import { open, readdir, stat } from "node:fs/promises"
import { join } from "node:path"
import { getDlineDataDir } from "@/core/storage/disk"
import { fetch as configuredFetch } from "@/shared/net"
import type { OpenTelemetryClientValidConfig } from "@/shared/services/config/otel-config"
import { readJsonWithBackup, writeJsonAtomic } from "@/shared/storage/atomic-file"

/** Records replayed per cycle, so a failing collector retries a bounded batch. */
export const REPLAY_MAX_RECORDS_PER_CYCLE = 32
/** Physical bytes read per cycle, so a cold journal cannot stall or spike the reconciler. */
export const REPLAY_MAX_BYTES_PER_CYCLE = 256 * 1024
/** Upper bound on remembered cursor keys, so replay state cannot grow without limit. */
export const REPLAY_MAX_CURSOR_KEYS = 64

const READ_CHUNK_BYTES = 64 * 1024
const LINE_FEED = 0x0a
const JOURNAL_FILE_PATTERN = /^(usage|metrics|traces)-.+\.jsonl$/

/**
 * Bytes a single cycle may still physically read.
 *
 * There is no grace over-read: a line that does not fit is continued by the next
 * cycle from the bytes already paid for, so a strict bound never stalls a file.
 */
interface ReadBudget {
    remaining: number
}

/**
 * The organization collector is registered for the usage channel only, yet the
 * journal's usage file also holds error and runtime records, and its metrics
 * and traces files hold runtime signals. A journal line is replayed only when
 * every record in it names a channel the registration covers.
 */
const ORGANIZATION_REPLAY_CHANNELS: ReadonlySet<string> = new Set(["usage"])

export type JournalSignalKind = "usage" | "metrics" | "traces"

export interface RemoteJournalReplayOptions {
    /** Journal directory; defaults to the live `telemetry/sessions` directory. */
    readonly directory?: string
    /** Replay cursor document; defaults to the live `telemetry/remote-replay-state.json`. */
    readonly cursorPath?: string
    readonly fetchImpl?: typeof configuredFetch
    /**
     * Persists the cursor document. Injectable so a failed write is observable.
     *
     * The cycle's abort signal is handed over so the writer can refuse to publish a
     * retired cycle at its commit fence instead of landing the document anyway.
     */
    readonly cursorWriter?: (path: string, cursor: Record<string, number>, signal?: AbortSignal) => Promise<void>
    readonly maxRecordsPerCycle?: number
    readonly maxBytesPerCycle?: number
    readonly maxCursorKeys?: number
}

/**
 * In-memory position of one journal file.
 *
 * The persisted cursor keeps its historical shape: a `number` of complete lines
 * already replayed. Byte offsets and the observed size live in memory only, so
 * the on-disk document format never changes and older cursors stay readable.
 */
interface JournalPosition {
    /** Complete lines before `offset`; this is the value persisted in the cursor. */
    line: number
    /** Byte offset of the line that is being read. */
    offset: number
    /** Journal size when `offset` was recorded; a smaller file was rewritten in place. */
    size: number
    /**
     * Identity of the journal file that `offset` was recorded in.
     *
     * The writer's size rotation publishes a replacement through an atomic rename, and the
     * replacement can be the same size as the file it replaced, so the size alone cannot
     * tell the two apart. This is memory-only like the offset itself.
     */
    identity: number | undefined
    /**
     * Line number the persisted cursor still has to reach by counting newlines
     * from the file head. While it is set, `line` and `offset` are the seek cursor,
     * so a cold start continues in the next cycle instead of re-reading the prefix.
     */
    seekTarget: number | undefined
    /** Bytes of a long line already read, carried to the next cycle. */
    partial: PartialLine | undefined
}

/** What one `stat` of a journal file says about it. */
interface JournalFacts {
    readonly size: number
    readonly identity: number | undefined
}

/**
 * A line whose newline was not reached inside one cycle's byte budget.
 *
 * Its bytes are retained so the next cycle continues the same line instead of
 * restarting or dropping it. There is no line-size limit to enforce: the journal
 * owner keeps the newest record even when it alone exceeds the file budget, so a
 * large record is legal and must be delivered in full. Only one line is ever held,
 * and it is released as soon as it is consumed.
 */
interface PartialLine {
    readonly chunks: readonly Buffer[]
    /** Bytes of the line already read, which is also the read offset inside the line. */
    readonly readBytes: number
}

interface JournalLine {
    /** The record text, delivered as one payload. */
    readonly text: string
    /** Line index that becomes the persisted cursor once this line is consumed. */
    readonly line: number
    /** Byte offset of the following line. */
    readonly next: number
}

interface JournalWindow {
    readonly lines: readonly JournalLine[]
    /** Read position to adopt next; the caller stores it as the position offset. */
    readonly offset: number
    /** The line at `offset` is incomplete and continues in the next cycle. */
    readonly partial: PartialLine | undefined
}

type LineRead =
    | { readonly kind: "line"; readonly text: string; readonly next: number }
    /** End of file inside an unterminated line; the bytes read so far are retained. */
    | { readonly kind: "eof"; readonly partial: PartialLine | undefined }
    /** The cycle budget ran out inside the line; the bytes read so far are retained. */
    | { readonly kind: "pending"; readonly partial: PartialLine }

function clonePosition(position: JournalPosition | undefined): JournalPosition {
    return position ? { ...position } : headPosition()
}

/** `true` when `next` carries a value the persisted cursor does not have yet. */
function cursorDiffers(current: Record<string, number>, next: Record<string, number>): boolean {
    return Object.keys(next).some((key) => next[key] !== current[key]) || Object.keys(current).length !== Object.keys(next).length
}

interface ReplayRecord {
    readonly cursorKey: string
    readonly endpoint: string
    readonly line: number
    readonly payload: string | undefined
}

interface ReplayBatch {
    readonly records: readonly ReplayRecord[]
    /**
     * Cursor values of this cycle. They reach the shared cursor only as records are
     * delivered, so a failed or aborted cycle leaves the persisted value untouched.
     */
    readonly cursors: ReadonlyMap<string, number>
    /** Positions adopted only after the cycle's cursor was written durably. */
    readonly positions: ReadonlyMap<string, JournalPosition>
}

function headPosition(): JournalPosition {
    return { line: 0, offset: 0, size: 0, identity: undefined, seekTarget: undefined, partial: undefined }
}

/**
 * The filesystem identity of a journal file.
 *
 * An atomic replace publishes a temporary file, so the replacement carries a different
 * inode even when its size matches the file it replaced. `undefined` on filesystems that
 * report no usable number, where the size comparison stays the only guard available.
 */
function fileIdentity(stats: Stats): number | undefined {
    return Number.isFinite(stats.ino) && stats.ino > 0 ? stats.ino : undefined
}

/**
 * `true` when the remembered offset no longer addresses the same journal file.
 *
 * The writer truncates a partial tail in place, which only ever shrinks the file, but its
 * size rotation publishes through an atomic replace and deliberately keeps the newest
 * record even when that record alone exceeds the file budget. Such a replacement can
 * therefore be the same size as — or larger than — the file it replaced, so only the file
 * identity can catch it. At the head nothing has been consumed yet, so nothing is stale.
 */
function wasReplaced(position: JournalPosition, facts: JournalFacts): boolean {
    const atHead =
        position.line === 0 && position.offset === 0 && position.seekTarget === undefined && position.partial === undefined
    if (atHead) return false
    if (facts.size < position.size) return true
    // The identity can only speak when both sides know it; a filesystem that reports
    // nothing then falls back to the size, which is what the format always used.
    return facts.identity !== undefined && position.identity !== undefined && facts.identity !== position.identity
}

/**
 * Replays the local telemetry journal into the organization collector.
 *
 * Every cycle is bounded: it reads at most a byte budget, sends at most a
 * handful of records, and remembers its position so the next cycle continues
 * instead of re-reading the file. A cursor write failure is reported as a
 * failure (the caller backs off), and the in-memory cursor is rolled back so
 * the same batch is retried instead of being dropped.
 */
export class BoundedJournalReplay {
    private readonly directoryOption: string | undefined
    private readonly cursorPathOption: string | undefined
    private readonly fetchImpl: typeof configuredFetch
    private readonly cursorWriter: (path: string, cursor: Record<string, number>, signal?: AbortSignal) => Promise<void>
    private readonly maxRecordsPerCycle: number
    private readonly maxBytesPerCycle: number
    private readonly maxCursorKeys: number
    private directory: string | undefined
    private cursorPath: string | undefined
    private cursor: Record<string, number> | undefined
    private readonly positions = new Map<string, JournalPosition>()

    constructor(options: RemoteJournalReplayOptions = {}) {
        this.directoryOption = options.directory
        this.cursorPathOption = options.cursorPath
        this.fetchImpl = options.fetchImpl ?? configuredFetch
        this.cursorWriter =
            options.cursorWriter ?? ((path, cursor, signal) => writeJsonAtomic(path, cursor, { backup: true, signal }))
        this.maxRecordsPerCycle = options.maxRecordsPerCycle ?? REPLAY_MAX_RECORDS_PER_CYCLE
        this.maxBytesPerCycle = options.maxBytesPerCycle ?? REPLAY_MAX_BYTES_PER_CYCLE
        this.maxCursorKeys = options.maxCursorKeys ?? REPLAY_MAX_CURSOR_KEYS
    }

    /** One bounded cycle. Rejects on real failures so the caller can back off. */
    async replay(config: OpenTelemetryClientValidConfig, signal: AbortSignal): Promise<void> {
        if (!isHttpProtocol(config) || signal.aborted) return
        const cursor = await this.loadCursor()
        const files = await this.listJournal()
        if (!files || signal.aborted) return
        const batch = await this.collectBatch(config, files, cursor, { remaining: this.maxBytesPerCycle })
        await this.deliver(config, batch, signal, cursor)
    }

    /**
     * Reads one bounded window of the journal. It works on private copies of the
     * remembered positions and never touches the shared cursor, so a cycle that is
     * cancelled, fails to send or fails to persist adopts no progress at all.
     */
    private async collectBatch(
        config: OpenTelemetryClientValidConfig,
        files: readonly string[],
        cursor: Record<string, number>,
        budget: ReadBudget,
    ): Promise<ReplayBatch> {
        const records: ReplayRecord[] = []
        const cursors = new Map<string, number>()
        const positions = new Map<string, JournalPosition>()
        for (const file of files) {
            // A cycle that has run out of either bound stops here; what it read so far is
            // delivered, and the rest of the journal continues in the next cycle.
            if (records.length >= this.maxRecordsPerCycle || budget.remaining <= 0) break
            const endpoint = signalEndpoint(config, journalSignalKind(file))
            // A retired endpoint keeps its journal untouched: nothing to send, no progress.
            if (!endpoint) continue
            const cursorKey = `${endpointFingerprint(endpoint)}:${file}`
            const path = join(this.journalDirectory(), file)
            const facts = await this.journalFacts(path)
            if (!facts) continue
            const position = clonePosition(this.positions.get(cursorKey))
            if (wasReplaced(position, facts)) {
                // The journal is not the file the remembered offset belongs to, so its line
                // numbers and byte offsets address different records now. Replay resumes at
                // the head; the clamp is a candidate value that only reaches the cursor once
                // this cycle succeeds.
                Object.assign(position, headPosition())
                cursors.set(cursorKey, 0)
            }
            position.size = facts.size
            position.identity = facts.identity
            const recorded = cursors.get(cursorKey) ?? cursor[cursorKey] ?? 0
            if (recorded > 0 && position.line === 0 && position.offset === 0 && position.seekTarget === undefined) {
                // Cold start: the persisted line number has to be counted from the head again.
                position.seekTarget = recorded
            }
            if (position.seekTarget !== undefined && !(await this.seekToLine(path, position, budget))) {
                // The seek is resumable: its counted prefix carries into the next cycle.
                positions.set(cursorKey, position)
                continue
            }
            if (recorded > position.line) {
                // The journal lost lines: the persisted cursor cannot point past its end.
                cursors.set(cursorKey, position.line)
            }
            while (records.length < this.maxRecordsPerCycle && budget.remaining > 0) {
                const window = await this.readWindow(path, position, budget, this.maxRecordsPerCycle - records.length)
                for (const line of window.lines) {
                    records.push({
                        cursorKey,
                        endpoint,
                        line: line.line,
                        // Only the channel filter drops a payload; a legal record is always sent.
                        payload: replayable(line.text),
                    })
                    position.line = line.line
                }
                position.offset = window.offset
                position.partial = window.partial
                if (window.lines.length === 0) break
            }
            positions.set(cursorKey, position)
        }
        return { records, cursors, positions }
    }

    /**
     * Sends the cycle's records and commits their cursor values.
     *
     * The candidate cursor is assembled off to the side and written once; only a
     * durable write publishes it, so a cancelled, partially delivered or failed
     * cycle leaves the persisted position where it was. A record whose post
     * succeeded is never re-sent because its line was already counted here.
     */
    private async deliver(
        config: OpenTelemetryClientValidConfig,
        batch: ReplayBatch,
        signal: AbortSignal,
        cursor: Record<string, number>,
    ): Promise<void> {
        const next = new Map<string, number>(batch.cursors)
        for (const record of batch.records) {
            // Cancellation wins: a record that was not sent never moves the cursor, and
            // the cancelled cycle publishes nothing at all — not even the records that
            // were already accepted before the cancellation arrived.
            if (signal.aborted) return
            if (record.payload !== undefined) {
                const response = await this.fetchImpl(record.endpoint, {
                    method: "POST",
                    headers: { "content-type": "application/json", ...(config.otlpHeaders ?? {}) },
                    body: record.payload,
                    signal,
                })
                await response.body?.cancel().catch(() => undefined)
                if (!response.ok) throw new Error(`Collector replay failed with HTTP ${response.status}`)
            }
            next.set(record.cursorKey, record.line)
        }
        // A cycle that was cancelled after its last send is still not a completed cycle.
        if (signal.aborted) return
        const candidate: Record<string, number> = { ...cursor }
        for (const [key, value] of next) candidate[key] = value
        this.pruneCursor(candidate)
        if (!cursorDiffers(cursor, candidate)) {
            // Nothing durable to publish. A cycle retired by now adopts no read position
            // either, so it leaves the next generation to start from the same bytes.
            if (signal.aborted) return
            for (const [key, position] of batch.positions) this.positions.set(key, position)
            return
        }
        // Publishing the cursor is the one commit point of a cycle, so retirement is
        // honoured exactly there: the signal reaches the writer, which abandons the
        // document before its publish rename. A cycle retired earlier therefore lands
        // nothing, and the generation that replaced it decides what happens to the file.
        // A rename that has already started is not cancellable; this fence does not, and
        // does not claim to, undo a document that is already being published.
        try {
            await this.cursorWriter(this.cursorFilePath(), candidate, signal)
        } catch (error) {
            // Retired at the fence: nothing was published, so no progress is adopted and no
            // read position moves. The batch is retried by whichever generation runs next.
            if (signal.aborted) return
            throw error
        }
        // Past the fence the cursor is on disk. Memory follows disk even when the cycle was
        // retired meanwhile, because holding the older value back would re-send records the
        // collector has already accepted.
        for (const key of Object.keys(cursor)) delete cursor[key]
        Object.assign(cursor, candidate)
        // Read positions follow the durable cursor: a failed write keeps the old ones.
        for (const [key, position] of batch.positions) this.positions.set(key, position)
    }

    private async loadCursor(): Promise<Record<string, number>> {
        if (this.cursor) return this.cursor
        const read = await readJsonWithBackup(this.cursorFilePath(), parseReplayCursor)
        // Only a genuinely absent cursor means "start from the head". A corrupt or
        // unreadable document rejects, so the caller backs off instead of replaying
        // the whole journal again and overwriting whatever the position really was.
        if (read.status === "invalid") throw read.error
        this.cursor = read.status === "primary" || read.status === "backup" ? { ...read.value } : {}
        return this.cursor
    }

    private pruneCursor(cursor: Record<string, number>): void {
        const keys = Object.keys(cursor)
        if (keys.length <= this.maxCursorKeys) return
        for (const key of keys.slice(0, keys.length - this.maxCursorKeys)) delete cursor[key]
    }

    private async listJournal(): Promise<string[] | undefined> {
        try {
            return (await readdir(this.journalDirectory())).filter((file) => JOURNAL_FILE_PATTERN.test(file)).sort()
        } catch (error) {
            // An absent journal has nothing to replay; any other failure is a real error.
            if (isMissingFileError(error)) return undefined
            throw error
        }
    }

    private async journalFacts(path: string): Promise<JournalFacts | undefined> {
        try {
            const stats = await stat(path)
            return { size: stats.size, identity: fileIdentity(stats) }
        } catch (error) {
            if (isMissingFileError(error)) return undefined
            throw error
        }
    }

    /**
     * Counts forward to the persisted line number from the file head.
     *
     * Every physical read is charged to the cycle budget and the counted prefix is
     * kept, so a large cursor advances over several cycles instead of re-reading
     * from byte zero each time. Returns `false` when the budget ran out first.
     */
    private async seekToLine(path: string, position: JournalPosition, budget: ReadBudget): Promise<boolean> {
        const target = position.seekTarget ?? position.line
        while (position.line < target) {
            if (budget.remaining <= 0) return false
            const read = await this.readLine(path, position, budget)
            if (read.kind === "pending") {
                // The counted prefix and the half-read line travel to the next cycle.
                position.partial = read.partial
                return false
            }
            // A trailing incomplete line ends the seek exactly like the end of the file.
            if (read.kind === "eof") break
            position.offset = read.next
            position.line += 1
            position.partial = undefined
        }
        position.seekTarget = undefined
        position.partial = undefined
        return true
    }

    /** Reads whole lines from the current offset, never past the cycle budget. */
    private async readWindow(
        path: string,
        position: JournalPosition,
        budget: ReadBudget,
        maxLines: number,
    ): Promise<JournalWindow> {
        const lines: JournalLine[] = []
        let offset = position.offset
        let line = position.line
        let partial = position.partial
        while (lines.length < maxLines) {
            if (budget.remaining <= 0) return { lines, offset, partial }
            const read = await this.readLine(path, { offset, partial }, budget)
            if (read.kind === "pending") return { lines, offset, partial: read.partial }
            // An incomplete trailing line belongs to the writer: it is not consumed.
            if (read.kind === "eof") return { lines, offset, partial }
            lines.push({ text: read.text, line: line + 1, next: read.next })
            offset = read.next
            line += 1
            partial = undefined
        }
        return { lines, offset, partial }
    }

    /**
     * Reads one complete line, continuing a line that a previous cycle left
     * unfinished.
     *
     * Every physical read is charged to `budget` and no read may cross it, so a
     * cycle's I/O is bounded by the budget alone. A line that does not fit in one
     * cycle keeps the bytes already read and continues in the next cycle, so an
     * arbitrarily large but legal record is eventually delivered in full instead
     * of being skipped or stalling the file.
     */
    private async readLine(
        path: string,
        from: { readonly offset: number; readonly partial: PartialLine | undefined },
        budget: ReadBudget,
    ): Promise<LineRead> {
        const retained = [...(from.partial?.chunks ?? [])]
        let offsetInLine = from.partial?.readBytes ?? 0
        const pending = (): LineRead => ({ kind: "pending", partial: { chunks: retained, readBytes: offsetInLine } })
        const handle = await open(path, "r")
        try {
            for (;;) {
                const allowed = Math.min(READ_CHUNK_BYTES, budget.remaining)
                if (allowed <= 0) return pending()
                const chunk = Buffer.allocUnsafe(allowed)
                const chunkStart = from.offset + offsetInLine
                const { bytesRead } = await handle.read(chunk, 0, allowed, chunkStart)
                budget.remaining -= bytesRead
                // An unterminated tail is left for the writer. Nothing is retained, so a
                // crash-truncated file cannot grow memory and the tail is re-read within
                // the next cycle's budget.
                if (bytesRead === 0) return { kind: "eof", partial: undefined }
                offsetInLine += bytesRead
                const view = chunk.subarray(0, bytesRead)
                const newline = view.indexOf(LINE_FEED)
                if (newline >= 0) {
                    retained.push(view.subarray(0, newline))
                    return { kind: "line", text: Buffer.concat(retained).toString("utf8"), next: chunkStart + newline + 1 }
                }
                retained.push(view)
            }
        } finally {
            await handle.close().catch(() => undefined)
        }
    }

    private journalDirectory(): string {
        this.directory ??= this.directoryOption ?? join(getDlineDataDir(), "telemetry", "sessions")
        return this.directory
    }

    private cursorFilePath(): string {
        this.cursorPath ??= this.cursorPathOption ?? join(getDlineDataDir(), "telemetry", "remote-replay-state.json")
        return this.cursorPath
    }
}

function journalSignalKind(file: string): JournalSignalKind {
    return file.startsWith("metrics-") ? "metrics" : file.startsWith("traces-") ? "traces" : "usage"
}

/** A blank or foreign-channel line is skipped, and its cursor still advances. */
function replayable(text: string): string | undefined {
    if (text.trim().length === 0) return undefined
    return organizationMayReceive(text) ? text : undefined
}

export function organizationMayReceive(payload: string): boolean {
    let parsed: unknown
    try {
        parsed = JSON.parse(payload)
    } catch {
        return false
    }
    const channels = new Set<string>()
    collectChannels(parsed, channels)
    return channels.size > 0 && [...channels].every((channel) => ORGANIZATION_REPLAY_CHANNELS.has(channel))
}

function collectChannels(value: unknown, into: Set<string>): void {
    if (Array.isArray(value)) {
        for (const entry of value) collectChannels(entry, into)
        return
    }
    if (!value || typeof value !== "object") return
    const record = value as Record<string, unknown>
    if (record.key === "dline.channel") {
        const channel = (record.value as { stringValue?: unknown } | undefined)?.stringValue
        // A channel attribute that is not a string cannot be checked, so the line is not replayed.
        into.add(typeof channel === "string" ? channel : "")
    }
    for (const entry of Object.values(record)) collectChannels(entry, into)
}

/** Accepts the persisted shape only: `{ cursorKey: numberOfReplayedLines }`. */
function parseReplayCursor(value: unknown): Record<string, number> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new TypeError("Invalid OTEL replay cursor")
    return Object.fromEntries(
        Object.entries(value).filter(
            (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isInteger(entry[1]) && entry[1] >= 0,
        ),
    )
}

function endpointFingerprint(endpoint: string): string {
    return createHash("sha256").update(endpoint).digest("hex")
}

export function isHttpProtocol(config: OpenTelemetryClientValidConfig): boolean {
    return (config.otlpProtocol ?? "grpc").startsWith("http/")
}

export function signalEndpoint(config: OpenTelemetryClientValidConfig, kind: JournalSignalKind): string | undefined {
    const explicit = kind === "metrics" ? config.otlpMetricsEndpoint : kind === "traces" ? undefined : config.otlpLogsEndpoint
    const base = explicit ?? config.otlpEndpoint
    if (!base) return undefined
    const suffix = kind === "metrics" ? "/v1/metrics" : kind === "traces" ? "/v1/traces" : "/v1/logs"
    return base.endsWith(suffix) ? base : `${base.replace(/\/$/, "")}${suffix}`
}

function isMissingFileError(error: unknown): boolean {
    return (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
}

const defaultReplay = new BoundedJournalReplay()

/** Default replay implementation shared by reconciler instances. */
export function replayLocalJournal(config: OpenTelemetryClientValidConfig, signal: AbortSignal): Promise<void> {
    return defaultReplay.replay(config, signal)
}
