import { createHash, randomUUID } from "node:crypto"
import { availableParallelism } from "node:os"
import path from "node:path"
import type { TerminalAcquisition, TerminalLaunchConfiguration } from "@/integrations/terminal/types"
import { DiagnosticDomain, DiagnosticOutcome } from "@/services/telemetry/instrumentation/diagnostic-events"
import { recordDiagnostic } from "@/services/telemetry/instrumentation/diagnostic-recorder"
import { Logger } from "@/shared/services/Logger"
import { arePathsEqual } from "@/utils/path"
import { hasTerminalHistory, type TerminalInfo } from "./VscodeTerminalRegistry"

/** A visible shell is created only for actual demand, then kept for reuse. */
export const DEFAULT_TERMINAL_STANDBY_COUNT = 0

/** Limits apply to managed terminals and concurrent leases, not retained user tabs. */
export function terminalLimits(cores = availableParallelism()) {
    return { host: Math.min(64, cores * 4), task: Math.min(32, cores * 2) }
}

/**
 * Why the pool could not hand out a warm terminal.
 *
 * A bounded set, because the caller reports it as a metric dimension. It is
 * carried on the error itself rather than parsed back out of the message:
 * message text is free to change, and a reworded error would otherwise
 * silently collapse every reason to `unknown`.
 */
export type WarmAcquireFailureReason =
    /** The partition already has as many leases as it is allowed to hand out. */
    | "capacity_reached"
    /** The bounded wait for a warming terminal expired. */
    | "warm_timeout"
    /** A previous warm attempt failed and the backoff has not elapsed yet. */
    | "retry_pending"
    /** Nothing is ready and nothing is warming, so waiting would be pointless. */
    | "none_ready"
    /** Initialization may have run a startup script; retrying could replay it. */
    | "initialization_failed"
    /** The partition is shutting down. */
    | "partition_draining"
    /** The pool itself has been disposed. */
    | "pool_disposed"

/** An acquire failure that names its own reason. */
export class WarmAcquireFailure extends Error {
    constructor(
        readonly reason: WarmAcquireFailureReason,
        message: string,
        options?: ErrorOptions,
    ) {
        super(message, options)
        this.name = "WarmAcquireFailure"
    }
}

/**
 * Why a terminal that could have been reused was retired instead.
 *
 * A bounded set, because these values become metric labels. Callers supply the
 * release reason as free text, so it is mapped onto this set rather than
 * reported directly.
 */
type TerminalReuseRejectionReason =
    /** The terminal window was closed while the command was running. */
    | "terminal_disposed"
    /** The process raised an error before it completed. */
    | "process_error"
    /** The command ended without an authoritative native execution boundary. */
    | "completion_unverified"
    /** The caller reported the terminal as unhealthy without a known reason. */
    | "unhealthy"
    /** The partition was draining, so nothing may return to standby. */
    | "partition_draining"
    /** The terminal had already been closed by the time it was released. */
    | "terminal_closed"

const KNOWN_REUSE_REJECTION_REASONS = new Set<TerminalReuseRejectionReason>([
    "terminal_disposed",
    "process_error",
    "completion_unverified",
])

function classifyReuseRejection(
    result: VscodeTerminalReleaseResult,
    draining: boolean,
    closed: boolean,
): TerminalReuseRejectionReason {
    // Ordered to match the disposal decision, so the reported reason is the one
    // that actually retired the terminal rather than a later coincidence.
    if (!result.healthy) {
        const reported = result.reason as TerminalReuseRejectionReason | undefined
        return reported !== undefined && KNOWN_REUSE_REJECTION_REASONS.has(reported) ? reported : "unhealthy"
    }
    if (draining) return "partition_draining"
    if (closed) return "terminal_closed"
    return "unhealthy"
}

export type VscodeTerminalPoolState = "warming" | "ready" | "leased" | "retiring" | "invalid" | "disposed"
export type VscodeTerminalReusePolicy = "reusable" | "consume"

export interface VscodeTerminalPoolPreparation {
    readonly taskId?: string
    readonly cwd: string
    readonly workspaceRoot: string
    readonly profileId: string
    readonly shellPath?: string
    readonly configurationId?: string
    readonly environmentFingerprint: string
    readonly createLaunchConfiguration: () => TerminalLaunchConfiguration
}

export interface VscodeTerminalLease {
    readonly leaseId: string
    readonly partitionKey: string
    readonly terminalInfo: TerminalInfo
    readonly reusePolicy: VscodeTerminalReusePolicy
    readonly acquiredAt: number
}

interface PendingLease extends TerminalAcquisition {
    readonly deadline: number
}

interface ActiveLease extends VscodeTerminalLease {
    readonly taskId: string
    /** Cold one-shot terminals belong to the host but have no reusable partition. */
    readonly entry?: PooledTerminal
}

export interface VscodeTerminalReleaseResult {
    readonly healthy: boolean
    readonly reason?: string
    /** Relinquish automation ownership; never close a possibly still running shell. */
    readonly preserveTerminal?: boolean
}

export interface VscodeTerminalPoolSnapshot {
    warming: number
    ready: number
    leased: number
    draining: boolean
}

interface TerminalProcessCompletionSink {
    notifyTerminalClosed(): void
    dispose?(): void
}

export interface VscodeTerminalPoolRuntime {
    createTerminal(
        cwd: string,
        shellPath: string | undefined,
        launchConfiguration: TerminalLaunchConfiguration | undefined,
        taskId?: string,
    ): TerminalInfo
    prepareTerminal?(
        terminal: TerminalInfo,
        preparation: VscodeTerminalPoolPreparation,
        launchConfiguration: TerminalLaunchConfiguration,
        signal?: AbortSignal,
        activation?: "standby" | "on_demand",
    ): Promise<void>
    initializeTerminal?(terminal: TerminalInfo, configuration: TerminalLaunchConfiguration, signal?: AbortSignal): Promise<void>
    prepareCwd?(terminal: TerminalInfo, cwd: string, signal?: AbortSignal): Promise<void>
    disposeTerminal(terminal: TerminalInfo): void
    isTerminalClosed(terminal: TerminalInfo): boolean
    onDidCloseTerminal(listener: (terminal: TerminalInfo["terminal"]) => void): { dispose(): void }
    setShellIntegrationTimeout?(timeoutMs: number): void
}

interface PooledTerminal {
    readonly terminalInfo: TerminalInfo
    readonly partitionKey: string
    readonly partition: TerminalPartition
    state: VscodeTerminalPoolState
    currentCwd: string
    initialization?: TerminalLaunchConfiguration
    initializing?: boolean
    readonly preparationAbort: AbortController
    userCommandCount: number
    createdAt: number
    activeLeaseId?: string
}

interface TerminalPartition {
    readonly key: string
    readonly scopeKey: string
    preparation: VscodeTerminalPoolPreparation
    readonly entries: Map<number, PooledTerminal>
    draining: boolean
    lastActiveAt: number
    retryAttempt: number
    failures: number
    /** Suspend automatic warming after a submitted initialization fails. */
    initializationFailed?: boolean
    initializationFailures: number
    retryTimer?: NodeJS.Timeout
    ensurePromise?: Promise<void>
    pendingAcquires: number
}

export interface VscodeTerminalPoolOptions {
    readonly targetStandby?: number
    /** Optional tighter ceilings, never a way to exceed the host's hardware limits. */
    readonly maxConcurrentLeases?: number
    readonly maxGlobalTerminals?: number
    readonly idlePartitionTtlMs?: number
    readonly cleanupIntervalMs?: number
    readonly retryDelaysMs?: readonly number[]
    /** Maximum time one acquire may wait for the first terminal in a warm batch to become ready. */
    readonly acquireWaitTimeoutMs?: number
}

export class VscodeTerminalPool {
    private readonly targetStandby: number
    private readonly maxTaskLeases: number
    private readonly maxGlobalTerminals: number
    private readonly idlePartitionTtlMs: number
    private readonly retryDelaysMs: readonly number[]
    private readonly hasExplicitAcquireWaitTimeout: boolean
    private acquireWaitTimeoutMs: number
    private readonly partitions = new Map<string, TerminalPartition>()
    private readonly leases = new Map<string, ActiveLease>()
    private readonly pending = new Set<PendingLease>()
    // A release in a different partition can free either a host slot or a task lease.
    private readonly waiters = new Set<() => void>()
    private readonly processByTerminal = new Map<TerminalInfo["terminal"], TerminalProcessCompletionSink>()
    private readonly disposables: Array<{ dispose(): void }> = []
    private readonly cleanupTimer: NodeJS.Timeout
    private disposed = false

    constructor(
        private readonly runtime: VscodeTerminalPoolRuntime,
        options: VscodeTerminalPoolOptions = {},
    ) {
        this.targetStandby = options.targetStandby ?? DEFAULT_TERMINAL_STANDBY_COUNT
        const limits = terminalLimits()
        this.maxTaskLeases = Math.min(limits.task, options.maxConcurrentLeases ?? limits.task)
        this.maxGlobalTerminals = Math.min(limits.host, options.maxGlobalTerminals ?? limits.host)
        this.idlePartitionTtlMs = options.idlePartitionTtlMs ?? 10 * 60_000
        this.retryDelaysMs = options.retryDelaysMs ?? [1_000, 5_000, 30_000]
        this.hasExplicitAcquireWaitTimeout = options.acquireWaitTimeoutMs !== undefined
        this.acquireWaitTimeoutMs = options.acquireWaitTimeoutMs ?? 250
        this.disposables.push(runtime.onDidCloseTerminal((terminal) => this.handleTerminalClosed(terminal)))
        this.cleanupTimer = setInterval(() => this.pruneIdlePartitions(), options.cleanupIntervalMs ?? 60_000)
        this.cleanupTimer.unref?.()
    }

    configureShellIntegrationTimeout(timeoutMs: number): void {
        this.runtime.setShellIntegrationTimeout?.(timeoutMs)
        if (!this.hasExplicitAcquireWaitTimeout) {
            this.acquireWaitTimeoutMs = Math.max(0, timeoutMs)
        }
    }

    registerProcess(terminalInfo: TerminalInfo, process: TerminalProcessCompletionSink): void {
        const existing = this.processByTerminal.get(terminalInfo.terminal)
        if (existing && existing !== process) throw new Error("Terminal already has an active command owner")
        this.processByTerminal.set(terminalInfo.terminal, process)
    }

    unregisterProcess(terminalInfo: TerminalInfo, process: TerminalProcessCompletionSink): void {
        if (this.processByTerminal.get(terminalInfo.terminal) === process) this.processByTerminal.delete(terminalInfo.terminal)
    }

    ownsTerminal(terminalInfo: TerminalInfo): boolean {
        for (const partition of this.partitions.values()) {
            for (const entry of partition.entries.values()) {
                if (entry.terminalInfo === terminalInfo) return true
            }
        }
        return [...this.leases.values()].some((entry) => entry.terminalInfo === terminalInfo)
    }

    getPartitionScopeKey(preparation: VscodeTerminalPoolPreparation): string {
        return createHash("sha256")
            .update(
                JSON.stringify({
                    taskId: preparation.taskId,
                    workspaceRoot: path.resolve(preparation.workspaceRoot),
                    profileId: preparation.profileId,
                    shellPath: preparation.shellPath ?? "",
                }),
            )
            .digest("hex")
            .slice(0, 16)
    }

    getPartitionKey(preparation: VscodeTerminalPoolPreparation): string {
        return createHash("sha256")
            .update(
                JSON.stringify({
                    taskId: preparation.taskId,
                    workspaceRoot: path.resolve(preparation.workspaceRoot),
                    profileId: preparation.profileId,
                    shellPath: preparation.shellPath ?? "",
                    configurationId: preparation.configurationId ?? "",
                    environmentFingerprint: preparation.environmentFingerprint,
                }),
            )
            .digest("hex")
            .slice(0, 16)
    }

    getPartitionSnapshot(preparation: VscodeTerminalPoolPreparation): VscodeTerminalPoolSnapshot {
        const partition = this.partitions.get(this.getPartitionKey(preparation))
        if (!partition) return { warming: 0, ready: 0, leased: 0, draining: false }
        return this.snapshot(partition)
    }

    ensureWarm(preparation: VscodeTerminalPoolPreparation): Promise<void> {
        if (this.disposed) return Promise.resolve()
        const partition = this.getOrCreatePartition(preparation)
        partition.lastActiveAt = Date.now()
        if (partition.retryTimer || partition.draining || partition.initializationFailed)
            return partition.ensurePromise ?? Promise.resolve()
        const desired = Math.max(this.targetStandby, this.countLeased(partition) + partition.pendingAcquires)
        const available = this.maxGlobalTerminals - this.countGlobalTerminals()
        const deficit = Math.min(desired - partition.entries.size, available)
        if (deficit <= 0) return partition.ensurePromise ?? Promise.resolve()

        const startedAt = performance.now()
        const warming = Array.from({ length: deficit }, () => this.warmOne(partition))
        const pending = Promise.allSettled(warming).then((results) => {
            if (partition.ensurePromise === pending) {
                partition.ensurePromise = undefined
            }
            const snapshot = this.snapshot(partition)
            const hadFailure = results.some((result) => result.status === "rejected")
            if (hadFailure) {
                partition.failures++
                this.scheduleWarmRetry(partition)
            } else partition.retryAttempt = 0
            this.notifyWaiters()
            Logger.debug(
                `[TerminalPool] operation=ensureWarm partition=${partition.key} target=${this.targetStandby} durationMs=${Math.round(performance.now() - startedAt)} ready=${snapshot.ready} warming=${snapshot.warming}`,
            )
        })
        partition.ensurePromise = pending
        return pending
    }

    acquire(
        preparation: VscodeTerminalPoolPreparation,
        cwd: string,
        reusePolicy: VscodeTerminalReusePolicy,
        request: TerminalAcquisition,
    ): Promise<VscodeTerminalLease> {
        // Shell state and scrollback belong to the creating task for the terminal's entire lifetime.
        const owned = { ...preparation, taskId: request.taskId }
        return this.withTaskSlot(request, (pending) => this.acquireWarm(owned, cwd, reusePolicy, pending))
    }

    private async acquireWarm(
        preparation: VscodeTerminalPoolPreparation,
        cwd: string,
        reusePolicy: VscodeTerminalReusePolicy,
        request: PendingLease,
    ): Promise<VscodeTerminalLease> {
        const startedAt = performance.now()
        const partition = this.getOrCreatePartition(preparation)
        const failures = partition.failures
        const initializationFailures = partition.initializationFailures
        // A new acquisition is new demand, not a retry of the failed submission. It may
        // create a fresh shell; existing waiters still fail on the generation change.
        partition.initializationFailed = false
        let entry: PooledTerminal | undefined
        while (!entry) {
            this.checkRequest(request)
            if (partition.draining) throw new WarmAcquireFailure("partition_draining", "Terminal partition is draining")
            if (partition.initializationFailures !== initializationFailures) {
                throw new WarmAcquireFailure("initialization_failed", "Terminal initialization failed")
            }
            entry = this.selectReadyTerminal(partition, cwd, reusePolicy)
            if (entry) break
            if (partition.failures !== failures && this.targetStandby === 0) {
                throw new WarmAcquireFailure("none_ready", "Terminal activation failed")
            }
            if (partition.retryTimer && !partition.ensurePromise) {
                throw new WarmAcquireFailure("retry_pending", `Terminal warming retry pending: ${partition.key}`)
            }
            partition.pendingAcquires++
            try {
                const warming = this.snapshot(partition).warming
                if (warming < partition.pendingAcquires && (warming > 0 || !partition.ensurePromise)) {
                    // A one-shot request cannot use a previously leased idle shell.
                    // Retire it rather than blocking the only slot after reuse is disabled.
                    if (reusePolicy === "consume") {
                        const used = [...partition.entries.values()].find(
                            (item) => item.state === "ready" && !item.terminalInfo.busy && item.userCommandCount > 0,
                        )
                        if (used) this.disposeEntry(used)
                    }
                    this.makeRoom(partition)
                    void this.ensureWarm(preparation)
                }
                if (this.snapshot(partition).warming > 0 || partition.ensurePromise) {
                    await this.waitForChange(request, "warm_timeout")
                } else if (this.countGlobalTerminals() >= this.maxGlobalTerminals) {
                    await this.waitForChange(request, "capacity_reached")
                } else {
                    throw new WarmAcquireFailure("none_ready", `No ready terminal available for partition ${partition.key}`)
                }
            } catch (error) {
                // No background launch may outlive the last cancelled or timed-out waiter.
                if (this.targetStandby === 0 && partition.pendingAcquires === 1) {
                    partition.ensurePromise = undefined
                    for (const candidate of partition.entries.values()) {
                        if (candidate.state === "warming") this.disposeEntry(candidate)
                    }
                }
                throw error
            } finally {
                partition.pendingAcquires--
            }
        }

        const lease = this.claim(request, entry.terminalInfo, reusePolicy, entry)
        if (entry.initialization) {
            // History isolation and startup belong to the first lease, not the shell activation timeout.
            try {
                entry.initializing = true
                await this.runtime.initializeTerminal?.(
                    entry.terminalInfo,
                    entry.initialization,
                    AbortSignal.any([request.signal, entry.preparationAbort.signal]),
                )
                entry.initialization = undefined
                this.checkRequest(request)
                if (!this.leases.has(lease.leaseId)) throw new Error("Terminal closed during initialization")
                entry.currentCwd = entry.terminalInfo.terminal.shellIntegration?.cwd?.fsPath ?? entry.currentCwd
            } catch (error) {
                partition.initializationFailed = true
                partition.initializationFailures++
                this.detachEntry(entry)
                request.signal.throwIfAborted()
                throw new WarmAcquireFailure("initialization_failed", "Terminal initialization failed", { cause: error })
            } finally {
                entry.initializing = false
            }
        }
        const sameCwd = arePathsEqual(entry.currentCwd, cwd)
        if (!sameCwd) {
            try {
                await this.runtime.prepareCwd?.(
                    entry.terminalInfo,
                    cwd,
                    AbortSignal.any([request.signal, entry.preparationAbort.signal]),
                )
                this.checkRequest(request)
                if (!this.leases.has(lease.leaseId)) throw new Error("Terminal closed during directory change")
                entry.currentCwd = cwd
            } catch (error) {
                this.detachEntry(entry)
                throw error
            }
        }

        Logger.debug(
            `[TerminalPool] operation=acquire partition=${partition.key} terminalId=${entry.terminalInfo.id} policy=${reusePolicy} sameCwd=${sameCwd} durationMs=${Math.round(performance.now() - startedAt)} readyAfter=${this.snapshot(partition).ready}`,
        )
        return lease
    }

    /** A cold fallback also occupies a host automation slot and a task lease. */
    acquireCold(
        cwd: string,
        shellPath: string | undefined,
        configuration: TerminalLaunchConfiguration | undefined,
        request: TerminalAcquisition,
    ): Promise<VscodeTerminalLease> {
        return this.withTaskSlot(request, async (pending) => {
            while (!this.makeRoom()) {
                await this.waitForChange(pending, "capacity_reached")
                this.checkRequest(pending)
            }
            const terminal = this.runtime.createTerminal(cwd, shellPath, configuration, pending.taskId)
            return this.claim(pending, terminal, "consume")
        })
    }

    /** Reserve in arrival order, including the interval while the shell is warming. */
    private async withTaskSlot(
        request: TerminalAcquisition,
        acquire: (pending: PendingLease) => Promise<VscodeTerminalLease>,
    ): Promise<VscodeTerminalLease> {
        this.checkRequest(request)
        const pending = { ...request, deadline: Date.now() + this.acquireWaitTimeoutMs }
        this.pending.add(pending)
        try {
            while (!this.hasTaskSlot(pending)) {
                await this.waitForChange(pending, "capacity_reached")
                this.checkRequest(pending)
            }
            return await acquire(pending)
        } finally {
            // A successful claim has already converted the reservation into a lease.
            if (this.pending.delete(pending)) this.notifyWaiters()
        }
    }

    private claim(
        request: PendingLease,
        terminalInfo: TerminalInfo,
        reusePolicy: VscodeTerminalReusePolicy,
        entry?: PooledTerminal,
    ): VscodeTerminalLease {
        const leaseId = randomUUID()
        if (entry) {
            entry.state = "leased"
            entry.activeLeaseId = leaseId
            entry.userCommandCount++
        }
        terminalInfo.busy = true
        const lease = { leaseId, partitionKey: entry?.partitionKey ?? "cold", terminalInfo, reusePolicy, acquiredAt: Date.now() }
        this.pending.delete(request)
        this.leases.set(leaseId, { ...lease, taskId: request.taskId, entry })
        return lease
    }

    async release(lease: VscodeTerminalLease, result: VscodeTerminalReleaseResult): Promise<void> {
        const startedAt = performance.now()
        const active = this.leases.get(lease.leaseId)
        if (!active) return
        this.leases.delete(lease.leaseId)
        const { entry } = active
        if (!entry) {
            active.terminalInfo.busy = false
            if (result.preserveTerminal ?? !result.healthy) this.detachTerminal(active.terminalInfo)
            else this.retireTerminal(active.terminalInfo)
            return
        }
        entry.activeLeaseId = undefined
        entry.terminalInfo.busy = false
        const partition = entry.partition
        partition.lastActiveAt = Date.now()
        const draining = partition?.draining === true
        const closed = this.runtime.isTerminalClosed(entry.terminalInfo)
        const retiring = lease.reusePolicy === "consume" || draining
        const preserve =
            !closed &&
            ((retiring && hasTerminalHistory(entry.terminalInfo)) ||
                (result.preserveTerminal ?? (!result.healthy || entry.terminalInfo.automationRetired)))
        const shouldDispose = !result.healthy || preserve || retiring || closed
        if (shouldDispose) {
            // Healthy consume leases retire normally. Unknown results only relinquish
            // automation ownership, so the user can still inspect the running shell.
            if (lease.reusePolicy === "reusable") {
                recordDiagnostic(DiagnosticDomain.Terminal, "reuse_rejected", DiagnosticOutcome.Degraded, {
                    reason: classifyReuseRejection(result, draining, closed),
                })
            }
            if (preserve) this.detachEntry(entry)
            else await this.invalidateEntry(entry, result.reason ?? (lease.reusePolicy === "consume" ? "consumed" : "unhealthy"))
        } else {
            entry.state = "ready"
            entry.terminalInfo.lastActive = Date.now()
            this.trimExcessStandby(partition)
            this.notifyWaiters()
        }
        if (!partition.draining && !preserve) void this.ensureWarm(partition.preparation)
        Logger.debug(
            `[TerminalPool] operation=release partition=${entry.partitionKey} terminalId=${entry.terminalInfo.id} disposition=${preserve ? "detached" : shouldDispose ? "disposed" : "reusable"} durationMs=${Math.round(performance.now() - startedAt)} ready=${this.snapshot(partition).ready}`,
        )
    }

    drainAll(reason: string): { closedCount: number; busyTerminals: TerminalInfo[] } {
        let closedCount = 0
        const busyTerminals: TerminalInfo[] = []
        for (const partition of [...this.partitions.values()]) {
            const result = this.drainPartition(partition)
            closedCount += result.closedCount
            busyTerminals.push(...result.busyTerminals)
        }
        Logger.debug(`[TerminalPool] operation=drain reason=${reason} closed=${closedCount} leased=${busyTerminals.length}`)
        return { closedCount, busyTerminals }
    }

    pruneIdlePartitions(now = Date.now()): number {
        let closedCount = 0
        for (const partition of [...this.partitions.values()]) {
            if (this.countLeased(partition) > 0 || now - partition.lastActiveAt < this.idlePartitionTtlMs) continue
            // Keep a healthy interactive session reusable across long pauses in the same task.
            if ([...partition.entries.values()].some((entry) => entry.terminalInfo.commandOwner)) continue
            closedCount += this.drainPartition(partition).closedCount
        }
        if (closedCount > 0) Logger.debug(`[TerminalPool] operation=pruneIdle closed=${closedCount}`)
        return closedCount
    }

    dispose(): void {
        if (this.disposed) return
        this.disposed = true
        clearInterval(this.cleanupTimer)
        for (const process of this.processByTerminal.values()) process.dispose?.()
        for (const disposable of this.disposables.splice(0)) disposable.dispose()
        const entries = new Set<PooledTerminal>()
        for (const partition of this.partitions.values()) {
            if (partition.retryTimer) clearTimeout(partition.retryTimer)
            for (const entry of partition.entries.values()) entries.add(entry)
        }
        for (const lease of this.leases.values()) {
            if (lease.entry) entries.add(lease.entry)
            else this.detachTerminal(lease.terminalInfo)
        }
        for (const entry of entries) this.disposeEntry(entry)
        this.notifyWaiters()
        this.partitions.clear()
        this.leases.clear()
        this.processByTerminal.clear()
    }

    private getOrCreatePartition(preparation: VscodeTerminalPoolPreparation): TerminalPartition {
        const key = this.getPartitionKey(preparation)
        const scopeKey = this.getPartitionScopeKey(preparation)
        let partition = this.partitions.get(key)
        if (!partition) {
            for (const existing of [...this.partitions.values()]) {
                if (existing.scopeKey === scopeKey && existing.key !== key) this.drainPartition(existing)
            }
            partition = {
                key,
                scopeKey,
                preparation,
                entries: new Map(),
                draining: false,
                lastActiveAt: Date.now(),
                retryAttempt: 0,
                failures: 0,
                initializationFailures: 0,
                pendingAcquires: 0,
            }
            this.partitions.set(key, partition)
        } else {
            partition.preparation = preparation
            partition.lastActiveAt = Date.now()
        }
        return partition
    }

    private async warmOne(partition: TerminalPartition): Promise<void> {
        const startedAt = performance.now()
        const preparation = partition.preparation
        const launchConfiguration = preparation.createLaunchConfiguration()
        const terminalInfo = this.runtime.createTerminal(
            preparation.cwd,
            preparation.shellPath,
            launchConfiguration,
            preparation.taskId,
        )
        Logger.debug(`[TerminalPool] operation=warm_start partition=${partition.key} terminalId=${terminalInfo.id}`)
        const entry: PooledTerminal = {
            terminalInfo,
            partitionKey: partition.key,
            partition,
            state: "warming",
            currentCwd: preparation.cwd,
            userCommandCount: 0,
            preparationAbort: new AbortController(),
            createdAt: Date.now(),
        }
        partition.entries.set(terminalInfo.id, entry)
        try {
            await this.runtime.prepareTerminal?.(
                terminalInfo,
                preparation,
                launchConfiguration,
                entry.preparationAbort.signal,
                this.targetStandby > 0 ? "standby" : "on_demand",
            )
            if (entry.state === "disposed") return
            if (this.targetStandby > 0) {
                entry.initializing = true
                await this.runtime.initializeTerminal?.(terminalInfo, launchConfiguration, entry.preparationAbort.signal)
                entry.initializing = false
            } else if (this.runtime.initializeTerminal) entry.initialization = launchConfiguration
            if (this.disposed || partition.draining || this.runtime.isTerminalClosed(terminalInfo)) {
                this.disposeEntry(entry)
                return
            }
            entry.state = "ready"
            terminalInfo.busy = false
            terminalInfo.lastCommand = ""
            this.trimExcessStandby(partition)
            this.notifyWaiters()
            Logger.debug(
                `[TerminalPool] operation=warm partition=${partition.key} terminalId=${terminalInfo.id} state=ready durationMs=${Math.round(performance.now() - startedAt)}`,
            )
        } catch (error) {
            if (!partition.entries.has(terminalInfo.id)) return
            if (entry.initializing || terminalInfo.automationRetired) {
                partition.initializationFailed = true
                partition.initializationFailures++
                this.detachEntry(entry)
            } else await this.invalidateEntry(entry, error instanceof Error ? error.message : String(error))
            throw error
        }
    }

    private async invalidateEntry(entry: PooledTerminal, reason: string): Promise<void> {
        if (entry.state === "disposed") return
        entry.state = "invalid"
        Logger.debug(
            `[TerminalPool] operation=invalidate partition=${entry.partitionKey} terminalId=${entry.terminalInfo.id} reason=${reason}`,
        )
        this.disposeEntry(entry)
    }

    /** Return true only when this release actually closes a native tab. */
    private disposeEntry(entry: PooledTerminal, preserve = false): boolean {
        if (entry.state === "disposed") return false
        entry.state = "disposed"
        entry.preparationAbort.abort(new Error("Terminal automation released"))
        if (entry.activeLeaseId) this.leases.delete(entry.activeLeaseId)
        entry.activeLeaseId = undefined
        entry.partition.entries.delete(entry.terminalInfo.id)
        const info = entry.terminalInfo
        if (preserve || entry.initializing || info.busy || info.automationRetired) {
            this.detachTerminal(info)
            return false
        }
        return this.retireTerminal(info)
    }

    private detachEntry(entry: PooledTerminal): void {
        this.disposeEntry(entry, true)
    }

    private detachTerminal(terminal: TerminalInfo): void {
        terminal.automationRetired = true
        terminal.busy = false
        this.notifyWaiters()
    }

    private retireTerminal(terminal: TerminalInfo): boolean {
        if (this.runtime.isTerminalClosed(terminal)) {
            this.notifyWaiters()
            return false
        }
        if (hasTerminalHistory(terminal)) {
            this.detachTerminal(terminal)
            return false
        }
        this.runtime.disposeTerminal(terminal)
        this.notifyWaiters()
        return true
    }

    private handleTerminalClosed(terminal: TerminalInfo["terminal"]): void {
        this.processByTerminal.get(terminal)?.notifyTerminalClosed()
        this.processByTerminal.delete(terminal)
        const activeEntry = [...this.partitions.values()]
            .flatMap((partition) => [...partition.entries.values()])
            .find((candidate) => candidate.terminalInfo.terminal === terminal)
        const lease = [...this.leases.values()].find((candidate) => candidate.terminalInfo.terminal === terminal)
        const entry = activeEntry ?? lease?.entry
        if (!entry) {
            if (lease && this.leases.delete(lease.leaseId)) this.notifyWaiters()
            return
        }
        const partition = entry.partition
        this.disposeEntry(entry)
        if (!partition.draining) void this.ensureWarm(partition.preparation)
    }

    private trimExcessStandby(partition: TerminalPartition): void {
        const requiredCapacity = Math.max(this.targetStandby, partition.pendingAcquires)
        let excess = this.countStandby(partition) - requiredCapacity
        if (excess <= 0) return
        const candidates = [...partition.entries.values()]
            .filter((entry) => entry.state === "ready" && entry.userCommandCount === 0)
            .sort((left, right) => right.createdAt - left.createdAt)
        for (const candidate of candidates) {
            if (excess <= 0) break
            this.disposeEntry(candidate)
            excess--
        }
    }

    private drainPartition(partition: TerminalPartition): { closedCount: number; busyTerminals: TerminalInfo[] } {
        partition.draining = true
        this.notifyWaiters()
        this.partitions.delete(partition.key)
        if (partition.retryTimer) clearTimeout(partition.retryTimer)
        let closedCount = 0
        const busyTerminals: TerminalInfo[] = []
        for (const entry of [...partition.entries.values()]) {
            if (entry.state === "leased") {
                busyTerminals.push(entry.terminalInfo)
                continue
            }
            if (this.disposeEntry(entry)) closedCount++
        }
        return { closedCount, busyTerminals }
    }

    private scheduleWarmRetry(partition: TerminalPartition): void {
        if (
            this.disposed ||
            partition.draining ||
            partition.initializationFailed ||
            partition.retryTimer ||
            this.countStandby(partition) >= this.targetStandby
        )
            return
        const delay = this.retryDelaysMs[Math.min(partition.retryAttempt, this.retryDelaysMs.length - 1)] ?? 30_000
        partition.retryAttempt++
        Logger.debug(
            `[TerminalPool] operation=retry partition=${partition.key} delayMs=${delay} attempt=${partition.retryAttempt}`,
        )
        partition.retryTimer = setTimeout(() => {
            partition.retryTimer = undefined
            void this.ensureWarm(partition.preparation)
        }, delay)
        partition.retryTimer.unref?.()
    }

    private selectReadyTerminal(
        partition: TerminalPartition,
        cwd: string,
        reusePolicy: VscodeTerminalReusePolicy,
    ): PooledTerminal | undefined {
        const ready = [...partition.entries.values()].filter(
            (entry) =>
                entry.state === "ready" &&
                !entry.terminalInfo.busy &&
                !entry.terminalInfo.automationRetired &&
                !entry.terminalInfo.executionOwner &&
                (reusePolicy === "reusable" || entry.userCommandCount === 0) &&
                !this.runtime.isTerminalClosed(entry.terminalInfo),
        )
        // A command may have changed directory since the last acquisition.
        for (const candidate of ready) {
            const observed = candidate.terminalInfo.terminal.shellIntegration?.cwd?.fsPath
            if (observed) candidate.currentCwd = observed
        }
        const matching = ready.filter((candidate) => arePathsEqual(candidate.currentCwd, cwd))
        const candidates = matching.length ? matching : ready
        return candidates.find((candidate) => candidate.userCommandCount > 0) ?? candidates[0]
    }

    private checkRequest(request: TerminalAcquisition): void {
        request.signal.throwIfAborted()
        if (this.disposed) throw new WarmAcquireFailure("pool_disposed", "Terminal pool is disposed")
    }

    private hasTaskSlot(request: PendingLease): boolean {
        let occupied = 0
        for (const lease of this.leases.values()) {
            if (lease.taskId === request.taskId) occupied++
        }
        for (const earlier of this.pending) {
            if (earlier === request) break
            if (earlier.taskId === request.taskId) occupied++
        }
        return occupied < this.maxTaskLeases
    }

    /** Real work may displace an idle spare, never another request's shell. */
    private makeRoom(target?: TerminalPartition): boolean {
        if (this.countGlobalTerminals() < this.maxGlobalTerminals) return true
        let oldest: PooledTerminal | undefined
        for (const partition of this.partitions.values()) {
            if (partition === target || partition.pendingAcquires) continue
            for (const entry of partition.entries.values()) {
                if (entry.state !== "ready" || entry.terminalInfo.busy) continue
                if (!oldest || entry.terminalInfo.lastActive < oldest.terminalInfo.lastActive) oldest = entry
            }
        }
        if (!oldest) return false
        this.disposeEntry(oldest)
        return true
    }

    private waitForChange(request: PendingLease, reason: "capacity_reached" | "warm_timeout"): Promise<void> {
        const remaining = request.deadline - Date.now()
        const expired = () => new WarmAcquireFailure(reason, `Terminal acquisition timed out: ${reason}`)
        if (remaining <= 0) return Promise.reject(expired())
        return new Promise((resolve, reject) => {
            const finish = (error?: unknown) => {
                if (!this.waiters.delete(wake)) return
                clearTimeout(timer)
                request.signal.removeEventListener("abort", abort)
                if (error !== undefined) reject(error)
                else resolve()
            }
            const abort = () => finish(request.signal.reason)
            const wake = () => finish()
            const timer = setTimeout(() => finish(expired()), remaining)
            timer.unref?.()
            this.waiters.add(wake)
            request.signal.addEventListener("abort", abort, { once: true })
        })
    }

    private notifyWaiters(): void {
        for (const wake of this.waiters) wake()
    }

    private countGlobalTerminals(): number {
        // Leases include cold starts and shells still running in a draining partition.
        const terminals = new Set<TerminalInfo>()
        for (const partition of this.partitions.values()) {
            for (const entry of partition.entries.values()) terminals.add(entry.terminalInfo)
        }
        for (const lease of this.leases.values()) terminals.add(lease.terminalInfo)
        return terminals.size
    }

    private countLeased(partition: TerminalPartition): number {
        return [...partition.entries.values()].filter((entry) => entry.state === "leased").length
    }

    private countStandby(partition: TerminalPartition): number {
        return [...partition.entries.values()].filter((entry) => entry.state === "ready" || entry.state === "warming").length
    }

    private snapshot(partition: TerminalPartition): VscodeTerminalPoolSnapshot {
        const entries = [...partition.entries.values()]
        return {
            warming: entries.filter((entry) => entry.state === "warming").length,
            ready: entries.filter((entry) => entry.state === "ready").length,
            leased: entries.filter((entry) => entry.state === "leased").length,
            draining: partition.draining,
        }
    }
}
