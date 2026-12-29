import { arePathsEqual } from "@utils/path"
import { getShellForProfile } from "@utils/shell"
import * as vscode from "vscode"
import {
    TerminalInfo as ITerminalInfo,
    ITerminalManager,
    TerminalProcessResultPromise as ITerminalProcessResultPromise,
    TerminalAcquisition,
    TerminalLaunchConfiguration,
    TerminalManagerConfiguration,
    TerminalManagerConfigurationResult,
} from "@/integrations/terminal/types"
import { DiagnosticDomain, DiagnosticOutcome } from "@/services/telemetry/instrumentation/diagnostic-events"
import { recordDiagnostic } from "@/services/telemetry/instrumentation/diagnostic-recorder"
import { recordPerfPhase } from "@/services/telemetry/instrumentation/duration-recorder"
import { PerfDomain } from "@/services/telemetry/instrumentation/perf-domains"
import { Logger } from "@/shared/services/Logger"
import { prepareTerminalCwd } from "./ShellSetup"
import { prepareTerminal } from "./VscodeTerminalHistory"
import {
    type VscodeTerminalLease,
    VscodeTerminalPool,
    type VscodeTerminalPoolPreparation,
    WarmAcquireFailure,
    type WarmAcquireFailureReason,
} from "./VscodeTerminalPool"
import { mergePromise, VscodeTerminalProcess } from "./VscodeTerminalProcess"
import { hasTerminalHistory, TerminalInfo, TerminalRegistry } from "./VscodeTerminalRegistry"

/**
 * Map an acquire rejection onto a bounded reason.
 *
 * The reason travels on the error itself. Anything else reaching this layer is
 * an unexpected failure whose message is unbounded and must not become a
 * metric label, so it collapses to a single bucket.
 */
function classifyWarmAcquireFailure(error: unknown): WarmAcquireFailureReason | "unknown" {
    return error instanceof WarmAcquireFailure ? error.reason : "unknown"
}

/** Task-owned command lifecycle over host-owned native VS Code terminals. */
export class VscodeTerminalManager implements ITerminalManager {
    private terminalIds: Set<number> = new Set()
    private processes: Map<number, VscodeTerminalProcess> = new Map()
    private processesByTerminal = new Map<vscode.Terminal, VscodeTerminalProcess>()
    private shellIntegrationTimeout = 4000
    private terminalReuseEnabled = true
    private terminalOutputLineLimit = 500
    private defaultTerminalProfile = "default"
    private hasAppliedConfiguration = false
    private readonly shellPathsByProfile = new Map<string, string | undefined>()
    private readonly leases = new Map<number, VscodeTerminalLease>()

    constructor(private readonly pool?: VscodeTerminalPool) {}

    private readonly commandOwner = Symbol("terminal manager")

    runCommand(terminalInfo: ITerminalInfo, command: string): ITerminalProcessResultPromise {
        const info = terminalInfo as unknown as TerminalInfo
        if (info.executionOwner || this.processesByTerminal.has(info.terminal)) {
            throw new Error("Terminal already has a pending command")
        }
        const requestedAt = performance.now()
        const process = new VscodeTerminalProcess(info.shellPath ?? vscode.env.shell, {
            timeoutMs: this.shellIntegrationTimeout,
            onSubmitted: () => {
                info.commandOwner = this.commandOwner
            },
            prepare: async (signal) => {
                if (!(await prepareTerminal(info, undefined, signal))) return false
                if (info.pendingCwdChange) {
                    const cwd = info.pendingCwdChange
                    if (!(await prepareTerminalCwd(info, cwd, signal))) return false
                    info.pendingCwdChange = undefined
                }
                return true
            },
        })
        info.busy = true
        info.lastCommand = command
        info.executionOwner = this.commandOwner
        this.terminalIds.add(info.id)
        this.processes.set(info.id, process)
        this.processesByTerminal.set(info.terminal, process)
        this.pool?.registerProcess(info, process)

        const release = () => {
            if (this.processesByTerminal.get(info.terminal) === process) {
                if (info.executionOwner === this.commandOwner) info.executionOwner = undefined
                info.busy = false
                this.processesByTerminal.delete(info.terminal)
            }
            this.pool?.unregisterProcess(info, process)
        }
        process.once("completed", (details) => {
            recordPerfPhase(PerfDomain.Terminal, "process_complete", performance.now() - requestedAt, {
                terminalId: info.id,
                capability: details?.disposition ?? "shell_integration",
            })
            release()
            const closed = process.wasTerminalDisposed()
            const healthy = process.isCompletionVerified() && !closed
            const unused = details?.disposition === "not_started" && !hasTerminalHistory(info)
            const preserve = !healthy && !closed && !unused
            if (preserve) info.automationRetired = true
            if (unused || closed) {
                this.terminalIds.delete(info.id)
                this.processes.delete(info.id)
                if (unused && !this.pool && !closed) info.terminal.dispose()
            }
            const reason = closed ? "terminal_disposed" : unused ? "no_shell_integration" : "completion_unverified"
            void this.releaseLease(info.id, healthy, healthy ? undefined : reason, preserve)
        })
        const promise = new Promise<void>((resolve, reject) => {
            process.once("continue", resolve)
            process.once("error", (error) => {
                Logger.debug(`[TerminalManager] Terminal ${info.id} preparation failed: ${error}`)
                release()
                info.automationRetired = true
                void this.releaseLease(info.id, false, "process_error", true)
                reject(error)
            })
        })
        // Defer the whole launch, including preparation, until consumers have attached listeners.
        queueMicrotask(() => {
            void process.run(info.terminal, command).catch((error) => process.emit("error", error))
        })
        return mergePromise(process, promise)
    }

    async getOrCreateTerminal(
        cwd: string,
        launchConfiguration?: TerminalLaunchConfiguration,
        request?: TerminalAcquisition,
    ): Promise<ITerminalInfo> {
        const expectedShellPath = this.getConfiguredShellPath(this.defaultTerminalProfile)
        if (this.pool) {
            if (!request) throw new Error("A pooled terminal requires a task identity")
            const preparation = this.createPoolPreparation(cwd, launchConfiguration)
            if (preparation) {
                try {
                    const reuse = this.terminalReuseEnabled ? "reusable" : "consume"
                    const lease = await this.pool.acquire(preparation, cwd, reuse, request)
                    return this.bindLease(lease, "warm_pool")
                } catch (error) {
                    request.signal.throwIfAborted()
                    const reason = classifyWarmAcquireFailure(error)
                    recordDiagnostic(DiagnosticDomain.Terminal, "warm_pool_miss", DiagnosticOutcome.Degraded, { reason })
                    if (
                        reason === "capacity_reached" ||
                        reason === "pool_disposed" ||
                        reason === "partition_draining" ||
                        reason === "initialization_failed"
                    ) {
                        throw error
                    }
                    Logger.debug("[TerminalPool] operation=fallback reason=warm_acquire_failed")
                }
            }
            const lease = await this.pool.acquireCold(cwd, expectedShellPath, launchConfiguration, request)
            if (request.signal.aborted) {
                await this.pool.release(lease, { healthy: true })
                request.signal.throwIfAborted()
            }
            // Cold setup belongs to runCommand, after its integration wait. Nothing is sent here.
            return this.bindLease(lease, "cold_start")
        }

        const terminals = TerminalRegistry.getAllTerminals().filter(
            (entry) => entry.taskId === request?.taskId && (request !== undefined || this.terminalIds.has(entry.id)),
        )
        if (this.terminalReuseEnabled) {
            const available = terminals.filter(
                (entry) =>
                    !entry.busy &&
                    !entry.executionOwner &&
                    !entry.automationRetired &&
                    entry.shellPath === expectedShellPath &&
                    entry.configurationId === launchConfiguration?.configurationId &&
                    entry.terminal.shellIntegration?.executeCommand !== undefined,
            )
            const expectedCwd = vscode.Uri.file(cwd).fsPath
            const matching = available.find((entry) => {
                const current = entry.terminal.shellIntegration?.cwd?.fsPath
                return current !== undefined && arePathsEqual(current, expectedCwd)
            })
            const reusable = matching ?? available[0]
            if (reusable) {
                request?.signal.throwIfAborted()
                if (!matching) reusable.pendingCwdChange = cwd
                reusable.busy = true
                this.terminalIds.add(reusable.id)
                reusable.acquisitionSource = "registry_reuse"
                return reusable as unknown as ITerminalInfo
            }
        }
        request?.signal.throwIfAborted()
        const info = TerminalRegistry.createTerminal(cwd, expectedShellPath, launchConfiguration, request?.taskId)
        info.busy = true
        info.acquisitionSource = "cold_start"
        this.terminalIds.add(info.id)
        return info as unknown as ITerminalInfo
    }

    private bindLease(lease: VscodeTerminalLease, source: "warm_pool" | "cold_start"): ITerminalInfo {
        this.leases.set(lease.terminalInfo.id, lease)
        this.terminalIds.add(lease.terminalInfo.id)
        lease.terminalInfo.acquisitionSource = source
        return lease.terminalInfo as unknown as ITerminalInfo
    }

    async releaseUnused(terminal: ITerminalInfo): Promise<void> {
        const info = terminal as unknown as TerminalInfo
        if (info.executionOwner) return
        info.busy = false
        await this.releaseLease(terminal.id, true)
    }

    async ensureWarm(cwd: string, launchConfiguration?: TerminalLaunchConfiguration, taskId?: string): Promise<void> {
        const preparation = this.createPoolPreparation(cwd, launchConfiguration)
        if (this.pool && preparation) await this.pool.ensureWarm({ ...preparation, taskId })
    }

    getTerminals(busy: boolean): { id: number; lastCommand: string }[] {
        return Array.from(this.terminalIds)
            .map((id) => TerminalRegistry.getTerminal(id))
            .filter(
                (info): info is TerminalInfo =>
                    info !== undefined &&
                    info.busy === busy &&
                    !info.automationRetired &&
                    (!this.pool || info.commandOwner === this.commandOwner || this.leases.has(info.id)),
            )
            .map(({ id, lastCommand }) => ({ id, lastCommand }))
    }

    getUnretrievedOutput(terminalId: number): string {
        if (!this.terminalIds.has(terminalId)) {
            return ""
        }
        const process = this.processes.get(terminalId)
        return process ? process.getUnretrievedOutput() : ""
    }

    isProcessHot(terminalId: number): boolean {
        const process = this.processes.get(terminalId)
        return process ? process.isHot : false
    }

    disposeAll() {
        for (const process of this.processes.values()) process.dispose()
        for (const id of this.leases.keys()) void this.releaseLease(id, false, "completion_unverified", true)
        this.terminalIds.clear()
        this.processes.clear()
        this.processesByTerminal.clear()
    }

    configure(configuration: TerminalManagerConfiguration): TerminalManagerConfigurationResult {
        const isInitialConfiguration = !this.hasAppliedConfiguration && this.terminalIds.size === 0 && this.leases.size === 0
        this.shellIntegrationTimeout = configuration.shellIntegrationTimeout
        this.pool?.configureShellIntegrationTimeout(configuration.shellIntegrationTimeout)
        this.terminalReuseEnabled = configuration.terminalReuseEnabled
        this.terminalOutputLineLimit = configuration.terminalOutputLineLimit
        const result = isInitialConfiguration
            ? this.applyInitialTerminalProfile(configuration.defaultTerminalProfile)
            : this.configureDefaultTerminalProfile(configuration.defaultTerminalProfile)
        this.hasAppliedConfiguration = true
        return result
    }

    getConfiguration(): TerminalManagerConfiguration {
        return Object.freeze({
            shellIntegrationTimeout: this.shellIntegrationTimeout,
            terminalReuseEnabled: this.terminalReuseEnabled,
            terminalOutputLineLimit: this.terminalOutputLineLimit,
            defaultTerminalProfile: this.defaultTerminalProfile,
        })
    }

    reinitializeTerminals(): TerminalManagerConfigurationResult {
        if (this.pool) {
            const result = this.pool.drainAll("manual_reinitialize")
            return { closedCount: result.closedCount, busyTerminals: result.busyTerminals as unknown as ITerminalInfo[] }
        }
        const busyTerminals = this.filterTerminals((terminal) => terminal.busy)
        const closedCount = this.closeTerminals((terminal) => !terminal.busy)
        return { closedCount, busyTerminals: busyTerminals as unknown as ITerminalInfo[] }
    }

    public processOutput(outputLines: string[], overrideLimit?: number): string {
        const limit = overrideLimit !== undefined ? overrideLimit : this.terminalOutputLineLimit
        if (outputLines.length > limit) {
            const halfLimit = Math.floor(limit / 2)
            const start = outputLines.slice(0, halfLimit)
            const end = outputLines.slice(outputLines.length - halfLimit)
            return `${start.join("\n")}\n... (output truncated) ...\n${end.join("\n")}`.trim()
        }
        return outputLines.join("\n").trim()
    }

    private configureDefaultTerminalProfile(profileId: string): TerminalManagerConfigurationResult {
        // Only handle terminal change if profile actually changed
        if (this.defaultTerminalProfile === profileId) {
            return { closedCount: 0, busyTerminals: [] }
        }

        const _oldProfileId = this.defaultTerminalProfile
        this.defaultTerminalProfile = profileId
        if (this.pool) {
            const result = this.pool.drainAll("profile_changed")
            return { closedCount: result.closedCount, busyTerminals: result.busyTerminals }
        }

        // Get the shell path for the new profile
        const newShellPath = this.getConfiguredShellPath(profileId)

        // Handle terminal management for the profile change
        const result = this.handleTerminalProfileChange(newShellPath)

        // Update lastActive for any remaining terminals
        const allTerminals = this.filterTerminals(() => true)
        allTerminals.forEach((terminal) => {
            if (terminal.shellPath !== newShellPath) {
                TerminalRegistry.updateTerminal(terminal.id, { lastActive: Date.now() })
            }
        })

        return result
    }

    private applyInitialTerminalProfile(profileId: string): TerminalManagerConfigurationResult {
        this.defaultTerminalProfile = profileId
        return { closedCount: 0, busyTerminals: [] }
    }

    private createPoolPreparation(
        cwd: string,
        launchConfiguration?: TerminalLaunchConfiguration,
    ): VscodeTerminalPoolPreparation | undefined {
        if (
            !launchConfiguration?.workspaceRoot ||
            !launchConfiguration.profileId ||
            !launchConfiguration.environmentFingerprint
        ) {
            return undefined
        }
        return {
            cwd,
            workspaceRoot: launchConfiguration.workspaceRoot,
            profileId: launchConfiguration.profileId,
            shellPath: this.getConfiguredShellPath(launchConfiguration.profileId),
            configurationId: launchConfiguration.configurationId,
            environmentFingerprint: launchConfiguration.environmentFingerprint,
            createLaunchConfiguration: () => {
                const initialization = launchConfiguration.createInitialization?.()
                return {
                    ...launchConfiguration,
                    createInitialization: undefined,
                    initializationCommand: initialization?.command ?? launchConfiguration.initializationCommand,
                    initializationDiagnosticsPath:
                        initialization?.diagnosticsPath ?? launchConfiguration.initializationDiagnosticsPath,
                }
            },
        }
    }

    private async releaseLease(terminalId: number, healthy: boolean, reason?: string, preserveTerminal = false): Promise<void> {
        const lease = this.leases.get(terminalId)
        if (!lease || !this.pool) return
        this.leases.delete(terminalId)
        await this.pool.release(lease, { healthy, reason, preserveTerminal })
    }

    /** Resolve the shell path Dline owns for a profile without changing non-Windows default behavior. */
    private getConfiguredShellPath(profileId: string): string | undefined {
        if (this.shellPathsByProfile.has(profileId)) return this.shellPathsByProfile.get(profileId)
        const shellPath = profileId === "default" && process.platform !== "win32" ? undefined : getShellForProfile(profileId)
        this.shellPathsByProfile.set(profileId, shellPath)
        return shellPath
    }

    /**
     * Filters terminals based on a provided criteria function
     * @param filterFn Function that accepts TerminalInfo and returns boolean
     * @returns Array of terminals that match the criteria
     */
    filterTerminals(filterFn: (terminal: TerminalInfo) => boolean): TerminalInfo[] {
        const terminals = TerminalRegistry.getAllTerminals()
        return terminals.filter((terminal) => this.terminalIds.has(terminal.id) && filterFn(terminal))
    }

    /**
     * Closes terminals that match the provided criteria
     * @param filterFn Function that accepts TerminalInfo and returns boolean for terminals to close
     * @param force If true, closes even busy terminals (with warning)
     * @returns Number of terminals closed
     */
    closeTerminals(filterFn: (terminal: TerminalInfo) => boolean, force = false): number {
        const terminalsToClose = this.filterTerminals(filterFn)
        let closedCount = 0

        for (const terminalInfo of terminalsToClose) {
            // Skip busy terminals unless force is true
            if ((terminalInfo.busy || terminalInfo.automationRetired) && !force) {
                continue
            }

            if (!force && hasTerminalHistory(terminalInfo)) {
                // Reinitialization changes the next automation target, not the user's open tab.
                terminalInfo.automationRetired = true
                this.terminalIds.delete(terminalInfo.id)
                this.processes.delete(terminalInfo.id)
                continue
            }
            // Only an actual close, not an uncertain command result, interrupts its process.
            terminalInfo.terminal.dispose()
            this.processes.get(terminalInfo.id)?.notifyTerminalClosed()
            this.terminalIds.delete(terminalInfo.id)
            this.processes.delete(terminalInfo.id)
            this.processesByTerminal.delete(terminalInfo.terminal)

            // Remove from registry
            TerminalRegistry.removeTerminal(terminalInfo.id)

            closedCount++
        }

        return closedCount
    }

    /**
     * Handles terminal management when the terminal profile changes
     * @param newShellPath New shell path to use
     * @returns Object with information about closed terminals and remaining busy terminals
     */
    handleTerminalProfileChange(newShellPath: string | undefined): {
        closedCount: number
        busyTerminals: TerminalInfo[]
    } {
        // Close non-busy terminals with different shell path
        const closedCount = this.closeTerminals((terminal) => !terminal.busy && terminal.shellPath !== newShellPath, false)

        // Get remaining busy terminals with different shell path
        const busyTerminals = this.filterTerminals((terminal) => terminal.busy && terminal.shellPath !== newShellPath)

        return {
            closedCount,
            busyTerminals,
        }
    }

    /**
     * Forces closure of all terminals (including busy ones)
     * @returns Number of terminals closed
     */
    closeAllTerminals(): number {
        return this.closeTerminals(() => true, true)
    }
}
