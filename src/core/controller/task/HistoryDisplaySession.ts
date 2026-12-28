import { randomUUID } from "node:crypto"
import { setTimeout as delay } from "node:timers/promises"
import type { ContextWindowIndicatorSnapshot } from "@shared/context-window-indicator"
import type { TaskViewState, UiMessage } from "@shared/ExtensionMessage"
import type { HistoryItem } from "@shared/HistoryItem"
import type { QueuedInputEntry } from "@shared/InputQueue"
import type { DispatchInteractionRequest } from "@shared/proto/dline/task"
import { Logger } from "@shared/services/Logger"
import type { TaskActivityRecord } from "@shared/task-activity"
import type { TaskLockStatus as CoreTaskLockStatus } from "@/core/locks/TaskLockService"
import { InstanceDatabase, instanceDatabaseExists, openInstanceStorage, resolveInstanceLayout } from "@/core/storage/instance"
import { UIMessage } from "@/core/storage/UIMessage"
import { centredPageStart, type UIMessageWindowPage, type UIMessageWindowReader } from "@/core/storage/UIMessageWindowReader"
import { isInterruptedCommandRow } from "@/core/task/activity/interruptedCommandRows"
import { TaskActivityPersistence } from "@/core/task/activity/TaskActivityPersistence"
import { TaskActivityStore } from "@/core/task/activity/TaskActivityStore"
import { automaticCompactionFailureAwaitsRecovery } from "@/core/task/compaction/CompactionRecovery"
import { ChecklistSession } from "@/core/task/focus-chain/ChecklistSession"
import { readChecklistDocument, readFocusChainHistoryFile } from "@/core/task/focus-chain/file-utils"
import { listTiming } from "@/core/task/focus-chain/ItemClock"
import { readHistoryContextWindowIndicator } from "@/core/task/HistoryContextWindow"
import { getInteraction } from "@/core/task/interaction/InteractionRegistry"
import { createInitialTaskState, type TaskState } from "@/core/task/kernel"
import { settleRestoredApprovals } from "@/core/task/kernel/recovery"
import { restoreExplicitApprovals } from "@/core/task/new-task/restored-new-task-approval"
import type { ApiRateSnapshot } from "@/core/task/performance/api-rate-tracker"
import { TaskPerformanceOwner } from "@/core/task/performance/TaskPerformanceOwner"
import type { TaskRateMetricsQuery, TaskRateMetricsQueryResult } from "@/core/task/performance/task-rate-metrics-types"
import { FileTaskStateVault, openTaskJournalStores, openTaskPayloadStore } from "@/core/task/stores"
import { TaskPhase } from "@/core/task/TaskPhase"
import { projectCanonicalTaskView } from "@/core/task/view/canonical/projectCanonicalTaskView"
import { type HistoryDisplayProjection, projectHistoryDisplayState } from "@/core/task/view/canonical/projectHistoryDisplayState"
import { historyDisplayAnchorRow } from "@/core/task/view/historyDisplayAnchorRow"
import { materializeCanonicalInputQueue } from "@/core/task/view/materializeCanonicalInputQueue"
import { HistoryActivityGate } from "./HistoryActivityGate"
import { projectHistoryPreparingView } from "./history-task-readiness"
import { readOnlyTaskView } from "./readOnlyTaskView"
import { adaptCanonicalTaskView, anchoredInteractionId } from "./TaskViewMessageAdapter"

/**
 * Lightweight owner for a historical surface before the user resumes execution.
 *
 * It deliberately owns only the durable UI history and activity snapshot needed
 * to render the panel, plus a snapshot-derived interaction projection. API
 * history, Task runtime services, locks, terminals, browser sessions, and
 * orchestrator registration are created only when the user dispatches an action
 * and the Controller promotes the session into a real Task.
 */
const HISTORY_MESSAGE_WINDOW_SIZE = 200
const HISTORY_INPUT_QUEUE_READER = "history-input-queue-reader"
/** Give an immediately resumed task priority over low-priority orphan recovery. */
const HISTORY_MAINTENANCE_PROMOTION_GRACE_MS = 1_000

export interface HistoryDisplayLoadOptions {
    /**
     * Resolves true once the lock check shows no other instance holds the task.
     *
     * Work the task left running then has no owner left to finish it, so the
     * display records it as interrupted, as opening a task did before the
     * display existed. A task another instance holds keeps its running work.
     */
    readonly ownerless?: Promise<boolean>
    readonly stillOwnerless?: () => Promise<boolean>
    /**
     * Told which window rows the background maintenance settled, after the
     * surface was already shown, so the chat can redraw them.
     */
    readonly onMaintained?: (rows: readonly UiMessage[]) => Promise<void> | void
}

export class HistoryDisplaySession {
    /**
     * The opening the Webview echoes as `task_instance_id`.
     *
     * A display is one opening; reopening the task, or promoting it into a
     * runtime, mints a different identity, so requests from the earlier surface
     * are recognised as stale.
     */
    readonly taskInstanceId = randomUUID()
    readonly activityStore: TaskActivityStore
    /** The occupancy the task last showed, drawn by the header until the task runs again. */
    private readonly contextWindowIndicator: ContextWindowIndicatorSnapshot | undefined
    /**
     * `activities.db` admits one writer, and opening it is what claims that
     * role. A display only reads, so it releases the database as soon as the
     * snapshot is hydrated: holding it would refuse the Task this display is
     * promoted into, and any other window opening the same task.
     */
    private readonly activityPersistence: TaskActivityPersistence
    /** Every activities.db read waits until the first message window is out. */
    private readonly activityGate = new HistoryActivityGate()
    private messageReader?: UIMessageWindowReader
    /** The metrics a past run recorded, read so the header and chart show them before resume. */
    private performance?: TaskPerformanceOwner
    /** In-flight metrics hydration, awaited by rate-history queries arriving before maintenance finishes. */
    private metricsReady?: Promise<TaskPerformanceOwner | undefined>
    private focusChainHistory: string | null = null
    private checklist?: Pick<Awaited<ReturnType<typeof readChecklistDocument>>, "checklist" | "timing">
    private messages: UiMessage[] = []
    private durableMessageCount = 0
    private syntheticMessage?: UiMessage
    private taskTitleMessage?: UiMessage
    private inputQueue: QueuedInputEntry[] = []
    private viewState: TaskViewState
    private locked = false
    private lockStatus?: CoreTaskLockStatus
    private loaded = false
    private disposed = false
    private readonly lifetime = new AbortController()
    readonly openingSignal = this.lifetime.signal
    /** Activity hydration and orphan recovery, which run after the first message window is out. */
    private maintenance: Promise<void> = Promise.resolve()
    /** The maintenance phase that may write activities.db or messages.db. */
    private maintenanceWriter: Promise<void> = Promise.resolve()
    private disposal?: Promise<void>

    constructor(readonly historyItem: HistoryItem) {
        this.activityPersistence = new TaskActivityPersistence(historyItem.id)
        // The activity subscription hydrates the store as well as the
        // maintenance, so the gate sits in front of the store's only read.
        this.activityStore = new TaskActivityStore(historyItem.id, {
            load: () => this.loadActivitiesOnceServed(),
            upsert: (activities) => this.activityPersistence.upsert(activities),
        })
        this.viewState = projectHistoryPreparingView({ taskId: historyItem.id, phase: TaskPhase.IDLE, revision: 0 })
        this.contextWindowIndicator = readHistoryContextWindowIndicator(historyItem.contextWindowIndicator, historyItem.id)
    }

    get taskId(): string {
        return this.historyItem.id
    }

    get isLoaded(): boolean {
        return this.loaded
    }

    async load(options?: HistoryDisplayLoadOptions): Promise<void> {
        if (this.loaded || this.disposed) return

        const reader = await UIMessage.openWindow(this.taskId)
        if (this.disposed) {
            await reader.close()
            return
        }
        this.messageReader = reader
        try {
            // Metrics are the only input here whose read is proportional to the
            // task's whole request history, so they must not hold the first frame.
            // The surface is drawn from the snapshot, the latest window and the
            // activity gate; `maintain` loads the metrics once it is out.
            const [latestMessages, snapshot, taskTitle, focusChainHistory, current] = await Promise.all([
                reader.getLatest(HISTORY_MESSAGE_WINDOW_SIZE),
                this.readSnapshot(),
                reader.getTaskTitle(),
                this.readFocusChainHistory(),
                readChecklistDocument(this.taskId).catch((error) => {
                    Logger.warn(`[HistoryDisplaySession] ${this.taskId}: checklist unreadable`, error)
                    return undefined
                }),
            ])
            this.checklist = current && { checklist: current.checklist, timing: current.timing }
            this.focusChainHistory = focusChainHistory
            if (this.disposed) {
                await this.releaseMetrics()
                return
            }
            const inputQueue = await this.readInputQueue(snapshot)
            if (this.disposed) return
            const projected = await this.projectSnapshot(reader, snapshot, latestMessages)
            if (this.disposed) return
            this.durableMessageCount = reader.count
            this.syntheticMessage = projected.syntheticMessage
            this.messages = projected.messages
            this.taskTitleMessage = taskTitle
            this.inputQueue = [...inputQueue]
            this.viewState = projected.view
            this.loaded = true
            this.maintenance = this.maintain(options)
        } catch (error) {
            if (this.messageReader === reader) this.messageReader = undefined
            await reader.close().catch(() => undefined)
            if (this.disposed) return
            throw error
        }
    }

    /**
     * The surface reached the Webview. Activity IO starts once its first message
     * window was served, at once when there is no message to serve, and after a
     * bounded wait when the Webview never asks for one.
     */
    surfacePublished(): void {
        if (this.getMessageCount() === 0) this.activityGate.open()
        else this.activityGate.armFallback()
    }

    /**
     * Resolves once the activity hydration and orphan recovery that follow `load`
     * finished. They wait for the first message window, like every activity read.
     */
    whenMaintained(): Promise<void> {
        return this.maintenance
    }

    getChecklist() {
        return this.checklist
    }

    /** The focusChain history the task recorded, or null when it never recorded one. */
    getFocusChainHistory(): string | null {
        return this.focusChainHistory
    }

    /** Rates the task last recorded, or undefined when it never recorded any. */
    getRateSnapshot(): ApiRateSnapshot | undefined {
        return this.performance?.getSnapshot()
    }

    /** Query the recorded rate history, or undefined when the task never recorded any. */
    queryRateMetrics(query: TaskRateMetricsQuery): Promise<TaskRateMetricsQueryResult> | undefined {
        if (this.disposed) return undefined
        if (this.performance) return this.performance.query(query)
        const pending = this.metricsReady
        if (!pending) return undefined
        return pending.then((performance) => {
            if (this.disposed || !performance) {
                throw new Error("Task has no recorded rate metrics")
            }
            return performance.query(query)
        })
    }

    getMessages(): readonly UiMessage[] {
        return this.messages
    }

    getMessageCount(): number {
        return this.durableMessageCount + (this.syntheticMessage ? 1 : 0)
    }

    /**
     * Whether the positions this display serves stay valid in the task's runtime.
     * A display that has served nothing yet has no positions to invalidate.
     */
    hasCanonicalMessageIndexes(): boolean {
        return this.messageReader?.canonicalIndexes ?? true
    }

    getTaskTitleMessage(): UiMessage | undefined {
        return this.taskTitleMessage
    }

    getContextWindowIndicator(): ContextWindowIndicatorSnapshot | undefined {
        return this.contextWindowIndicator
    }

    /** Retained input projected from the same immutable snapshot as the history interaction. */
    getInputQueue(): readonly QueuedInputEntry[] {
        return this.inputQueue
    }

    /**
     * The page of `count` messages centred on the one with `anchorTs`, located in
     * the very sequence {@link fetchMessages} serves; an absent anchor yields an empty page.
     */
    async fetchAnchoredPage(anchorTs: number, count: number): Promise<UIMessageWindowPage & { anchorFound: boolean }> {
        const totalCount = this.getMessageCount()
        const anchor =
            this.syntheticMessage?.ts === anchorTs
                ? this.durableMessageCount
                : await this.messageReader?.ordinalOfTimestamp(anchorTs)
        if (anchor === undefined) return { messages: [], totalCount, startIndex: 0, anchorFound: false }
        const start = centredPageStart(anchor, Math.max(0, Math.trunc(count)), totalCount)
        return { ...(await this.fetchMessages(start, count)), anchorFound: true }
    }

    /** Resolve a source ordinal first; a stale index/identity pair ends only this request. */
    async fetchSourceIndexedPage(
        anchorIndex: number,
        count: number,
        anchorTs?: number,
    ): Promise<UIMessageWindowPage & { anchorFound: boolean }> {
        const reader = this.messageReader
        const totalCount = this.getMessageCount()
        const missing = { messages: [], totalCount, startIndex: 0, anchorFound: false }
        const target = await reader?.getBySourceIndex(anchorIndex)
        if (!target || target.messageIndex !== anchorIndex || (anchorTs !== undefined && target.ts !== anchorTs)) return missing

        // Canonical reader positions include task0 and match its physical ordinals;
        // the bounded loaded window and the Webview body offset are not used here.
        const start = centredPageStart(anchorIndex, Math.max(0, Math.trunc(count)), totalCount)
        const page = await this.fetchMessages(start, count)
        if (!page.messages.some((message) => message.messageIndex === anchorIndex && message.ts === target.ts)) return missing
        const current = await reader?.getBySourceIndex(anchorIndex)
        if (current?.ts !== target.ts) return missing
        return { ...page, anchorFound: true }
    }

    /** Metadata for a maintained partial row, including one outside the loaded history window. */
    async projectMessageSourceIndex(ts: number): Promise<number | undefined> {
        if (this.syntheticMessage?.ts === ts) return undefined
        return (await this.messageReader?.getByTimestamp(ts))?.messageIndex
    }

    async fetchMessages(referenceIndex: number, count: number): Promise<UIMessageWindowPage> {
        const reader = this.messageReader
        if (!reader) return { messages: [], totalCount: 0, startIndex: 0 }
        const page = await reader.getPage(referenceIndex, count, this.syntheticMessage)
        if (this.disposed || reader !== this.messageReader) return { messages: [], totalCount: 0, startIndex: 0 }
        this.durableMessageCount = reader.count
        this.activityGate.openAfterServing()
        return page
    }

    getViewState(): TaskViewState {
        return this.locked ? readOnlyTaskView(this.viewState) : this.viewState
    }

    markLocked(status: CoreTaskLockStatus): void {
        this.locked = true
        this.lockStatus = status
    }

    /** Restore the writable projection once this window owns the task lock. */
    markUnlocked(): void {
        this.locked = false
        this.lockStatus = undefined
    }

    isLocked(): boolean {
        return this.locked
    }

    getLockStatus(): CoreTaskLockStatus | undefined {
        return this.lockStatus
    }

    accepts(request: DispatchInteractionRequest): boolean {
        if (this.locked) return false
        const interaction = this.viewState.activeInteraction
        if (
            !interaction ||
            request.taskId !== interaction.taskId ||
            // A reply rendered by an earlier opening of this task is stale even
            // when its dialog identity still matches.
            request.taskInstanceId !== this.taskInstanceId ||
            request.turnId !== interaction.turnId ||
            request.interactionId !== interaction.interactionId ||
            request.stateRevision !== interaction.stateRevision
        ) {
            return false
        }
        const definition = getInteraction(interaction.kind as Parameters<typeof getInteraction>[0])
        return (
            definition.actions.some((action) => action.type === request.actionId) ||
            definition.input.enterAction === request.actionId
        )
    }

    async dispose(): Promise<void> {
        this.beginDispose()
        await this.finishDisposal()
    }

    /**
     * Hand the display to an active Task without waiting for read-only history IO.
     *
     * Promotion waits only for maintenance that already crossed into a database
     * writer. A hydration still in flight observes `disposed` before orphan
     * recovery and can finish in the background without competing with the Task.
     */
    async disposeForPromotion(): Promise<void> {
        this.beginDispose()
        await this.maintenanceWriter
        this.detachViewState()
        void this.finishDisposal().catch((error) =>
            Logger.warn(`[HistoryDisplay] Background promotion cleanup failed for task ${this.taskId}:`, error),
        )
    }

    private beginDispose(): void {
        if (this.disposed) return
        this.disposed = true
        this.lifetime.abort()
        // A gated read resolves empty once disposed, so nothing waits on a
        // window that will never be served.
        this.activityGate.open()
        this.activityStore.dispose()
    }

    private finishDisposal(): Promise<void> {
        this.disposal ??= (async () => {
            await this.maintenance
            this.detachViewState()
            const reader = this.messageReader
            this.messageReader = undefined
            await Promise.all([reader?.close(), this.releaseActivities(), this.releaseMetrics()])
        })()
        return this.disposal
    }

    private detachViewState(): void {
        this.messages = []
        this.syntheticMessage = undefined
        this.taskTitleMessage = undefined
        this.inputQueue = []
        this.durableMessageCount = 0
    }

    /**
     * Hydrate activities and settle orphaned work once the surface is shown.
     *
     * Recovery waits on the lock check and rewrites the message store, which
     * held the first frame of a long task for seconds. Nothing the surface
     * draws first depends on it, so it runs afterwards and reports the rows it
     * settled so the chat can redraw them.
     */
    private async maintain(options?: HistoryDisplayLoadOptions): Promise<void> {
        try {
            // Metrics are loaded here, after the first frame, because their read is
            // proportional to the task's whole request history. A resumed surface
            // redraws once they arrive; nothing the first frame draws needs them.
            const loadingMetrics = this.openMetrics().then(async (performance) => {
                if (this.disposed) {
                    await performance?.release()
                    return undefined
                }
                this.performance = performance
                return performance
            })
            this.metricsReady = loadingMetrics
            const performance = await loadingMetrics.finally(() => {
                if (this.metricsReady === loadingMetrics) this.metricsReady = undefined
            })
            if (this.disposed) return
            if (performance) await options?.onMaintained?.([])

            // Give an immediate Resume priority before any large activity query can
            // occupy the extension host. The active Task hydrates the same durable
            // history after its provider request reaches the wire.
            await delay(HISTORY_MAINTENANCE_PROMOTION_GRACE_MS, undefined, { signal: this.openingSignal })
            if (this.disposed) return

            // Hydration is read-only. Keep it outside the promotion writer fence so
            // a slow history read cannot delay the active Task taking over.
            await this.hydrateActivities()
            if (this.disposed) return
            const saved = await ChecklistSession.readOnlyPage(this.taskId, 0, this.openingSignal).catch((error) => {
                if (!this.disposed) Logger.warn(`[HistoryDisplay] Failed to load TODO state:`, error)
                return undefined
            })
            if (this.disposed) return
            if (saved?.current) {
                this.checklist = { checklist: saved.current.markdown, timing: listTiming(saved.current) }
                await options?.onMaintained?.([])
            }

            await this.recoverAndSettle(options)
        } catch (error) {
            if (this.disposed && error instanceof Error && error.name === "AbortError") return
            Logger.warn(`[HistoryDisplay] Background maintenance failed for task ${this.taskId}:`, error)
        }
    }

    /** Read persisted activities without claiming a durable writer. */
    private async hydrateActivities(): Promise<void> {
        try {
            await this.activityStore.hydrate()
        } finally {
            await this.releaseActivities()
        }
    }

    /** Fence the write and release only. A slow reader must not hold a promotion. */
    private async maintainWrite(write: () => Promise<void>): Promise<void> {
        const writer = Promise.resolve().then(() => (this.disposed ? undefined : write()))
        this.maintenanceWriter = writer.catch(() => undefined)
        await writer
    }

    private async recoverAndSettle(options?: HistoryDisplayLoadOptions): Promise<void> {
        if (!(await options?.ownerless) || this.disposed || this.locked) return
        if (options?.stillOwnerless && !(await options.stillOwnerless())) return
        if (this.disposed) return
        await this.maintainWrite(async () => {
            try {
                await this.activityStore.recoverInterruptedActivities()
            } finally {
                await this.releaseActivities()
            }
        })
        const interrupted = this.activityStore.interruptedIds()
        const reader = this.messageReader
        if (!reader || this.disposed || interrupted.size === 0) return
        for await (const batch of reader.pendingCommands(interrupted, this.openingSignal)) {
            if (options?.stillOwnerless && !(await options.stillOwnerless())) return
            if (this.disposed || this.locked) return
            reader.invalidateTail()
            await this.maintainWrite(() => UIMessage.settleCommands(this.taskId, batch, this.openingSignal))
        }
        if (this.disposed) return
        const settled: UiMessage[] = []
        this.messages = this.messages.map((message) => {
            if (!isInterruptedCommandRow(message, interrupted)) return message
            const row: UiMessage = { ...message, commandStatus: "interrupted" }
            settled.push(row)
            return row
        })
        if (settled.length > 0) await options?.onMaintained?.(settled)
    }

    /** Read activities.db once the first message window is out, and never after dispose. */
    private async loadActivitiesOnceServed(): Promise<TaskActivityRecord[]> {
        await this.activityGate.whenOpen()
        return this.disposed ? [] : await this.activityPersistence.loadIncrementally(() => !this.disposed)
    }

    private async openMetrics(): Promise<TaskPerformanceOwner | undefined> {
        try {
            return await TaskPerformanceOwner.openExisting({
                taskId: this.taskId,
                // A display never runs a provider round, so no live state is ever read.
                readState: () => createInitialTaskState(this.taskId),
                legacyMessages: () => this.messages,
            })
        } catch (error) {
            Logger.warn(
                `[HistoryDisplaySession] Could not read metrics for ${this.taskId}: ${error instanceof Error ? error.message : String(error)}`,
            )
            return undefined
        }
    }

    private async releaseMetrics(): Promise<void> {
        const performance = this.performance
        this.performance = undefined
        await performance?.release()
    }

    private async releaseActivities(): Promise<void> {
        try {
            await this.activityPersistence.close()
        } catch (error) {
            Logger.warn(`[HistoryDisplay] Failed to release activities for task ${this.taskId}:`, error)
        }
    }

    /** A history the view cannot read only loses its focusChain panel, never the task. */
    private async readFocusChainHistory(): Promise<string | null> {
        try {
            return await readFocusChainHistoryFile(this.taskId)
        } catch (error) {
            Logger.warn(
                `[HistoryDisplaySession] ${this.taskId}: focus chain history unreadable: ${error instanceof Error ? error.message : String(error)}`,
            )
            return null
        }
    }

    private async readSnapshot(): Promise<TaskState | undefined> {
        try {
            // Reading a historical snapshot must not create directories for a task being viewed.
            const layout = await resolveInstanceLayout({ taskId: this.taskId })
            const snapshot = (await new FileTaskStateVault(layout.stateFile).load(this.taskId))?.state
            if (!snapshot?.turn.manualApprovalBlockIds.length) return snapshot
            // History cannot mint authority. Verify pending proposals against the same evidence as promotion.
            if (!(await instanceDatabaseExists(layout, InstanceDatabase.Journal))) {
                return settleRestoredApprovals(snapshot, new Set(snapshot.turn.manualApprovalBlockIds))
            }
            const storage = openInstanceStorage(layout.root)
            try {
                const database = await storage.openDatabase(InstanceDatabase.Journal, "history-approval-reader")
                const stores = await openTaskJournalStores(database)
                return await restoreExplicitApprovals(snapshot, stores)
            } finally {
                await storage.close()
            }
        } catch {
            return undefined
        }
    }

    private async readInputQueue(snapshot: TaskState | undefined): Promise<readonly QueuedInputEntry[]> {
        const hasVisibleInput = snapshot?.intake.queued.some(
            (entry) =>
                entry.source === "user" &&
                entry.queue !== undefined &&
                (entry.state === "accepted" || entry.state === "released"),
        )
        if (!snapshot || !hasVisibleInput) return []

        const layout = await resolveInstanceLayout({ taskId: this.taskId })
        if (!(await instanceDatabaseExists(layout, InstanceDatabase.Journal))) return []
        const storage = openInstanceStorage(layout.root)
        try {
            const database = await storage.openDatabase(InstanceDatabase.Journal, HISTORY_INPUT_QUEUE_READER)
            return await materializeCanonicalInputQueue(snapshot, await openTaskPayloadStore(database))
        } catch (error) {
            Logger.warn(`[HistoryDisplay] Failed to read retained input for task ${this.taskId}:`, error)
            return []
        } finally {
            await storage.close()
        }
    }

    /**
     * Render the stopped task from its durable state. A snapshot that never
     * reached an interaction still owes the user a way back in, so the display
     * projection synthesizes one and this method supplies its anchor row.
     *
     * A durable dialog whose ask row is missing, still partial, or duplicated
     * cannot be presented, so it falls back to the same recovery interaction
     * rather than leaving the task without a way to continue.
     */
    private async projectSnapshot(
        reader: UIMessageWindowReader,
        snapshot: TaskState | undefined,
        durableMessages: UiMessage[],
    ): Promise<{ messages: UiMessage[]; view: TaskViewState; syntheticMessage?: UiMessage }> {
        const display = projectHistoryDisplayState(this.taskId, snapshot)
        if (!display.synthetic) {
            const view = projectCanonicalTaskView(display.state)
            const owningInteractionId = anchoredInteractionId(view)
            const anchor = await this.findAnchorOutsideWindow(reader, owningInteractionId, durableMessages)
            // The anchor only proves the dialog is answerable; the retained window
            // stays the latest page, and the surface pages back to the row itself.
            const evidence = anchor ? [...durableMessages, anchor] : durableMessages
            const adapted = adaptCanonicalTaskView(
                view,
                evidence,
                undefined,
                "idle",
                automaticCompactionFailureAwaitsRecovery(display.state),
            )
            if (adapted.activeInteraction || owningInteractionId === undefined) {
                return { messages: durableMessages, view: adapted }
            }
            return this.projectRecovery(projectHistoryDisplayState(this.taskId, snapshot, { unanchored: true }), durableMessages)
        }
        return this.projectRecovery(display, durableMessages)
    }

    private projectRecovery(
        display: HistoryDisplayProjection,
        durableMessages: UiMessage[],
    ): { messages: UiMessage[]; view: TaskViewState; syntheticMessage?: UiMessage } {
        if (!display.synthetic) return { messages: durableMessages, view: this.projectView(display.state, durableMessages) }
        const syntheticAnchor = historyDisplayAnchorRow(display.synthetic, durableMessages)
        // The synthetic row is interaction evidence, not conversation history. It
        // must not enter paging or rendering, where its empty text becomes a blank row.
        const view = this.projectView(display.state, [...durableMessages, syntheticAnchor])
        const interaction = view.activeInteraction
        // Marked so the Webview does not page through the whole history looking
        // for a row that no page will ever contain.
        if (interaction?.askMessageTs !== syntheticAnchor.ts) return { messages: durableMessages, view }
        return { messages: durableMessages, view: { ...view, activeInteraction: { ...interaction, anchorSynthetic: true } } }
    }

    private projectView(state: TaskState, messages: readonly UiMessage[]): TaskViewState {
        return adaptCanonicalTaskView(
            projectCanonicalTaskView(state),
            messages,
            undefined,
            "idle",
            automaticCompactionFailureAwaitsRecovery(state),
        )
    }

    /**
     * Find the ask row a stopped dialog anchors to when later rows have pushed it
     * out of the latest window. Rows inside the window always win, including a
     * still-partial one, so a reveal that never finished keeps failing closed.
     */
    private async findAnchorOutsideWindow(
        reader: UIMessageWindowReader,
        interactionId: string | undefined,
        windowMessages: readonly UiMessage[],
    ): Promise<UiMessage | undefined> {
        if (!interactionId) return undefined
        if (windowMessages.some((message) => message.type === "ask" && message.interactionId === interactionId)) return undefined
        try {
            const anchor = await reader.getLastAsk(interactionId)
            return anchor?.type === "ask" && anchor.interactionId === interactionId && !anchor.partial ? anchor : undefined
        } catch (error) {
            Logger.warn(`[HistoryDisplay] Failed to read the interaction anchor for task ${this.taskId}:`, error)
            return undefined
        }
    }
}
