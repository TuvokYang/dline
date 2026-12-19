/**
 * StandaloneTerminalManager - Main terminal manager for standalone environments.
 *
 * This class provides the same interface as VSCode's TerminalManager but works
 * in CLI and JetBrains environments by using subprocess management instead of
 * VSCode's terminal API.
 *
 * Also handles background command tracking for "Proceed While Running" functionality:
 * - Logs output to temp files for later retrieval
 * - Tracks command status (running, completed, error, timed_out)
 * - Implements 10-minute hard timeout to prevent zombie processes
 * - Provides summary for environment details
 */

import { getShellForProfile } from "@utils/shell"
import * as fs from "fs"
import { Logger } from "@/shared/services/Logger"
import { isCommandCompletionSuccessful } from "../command-completion"
import { resolveCommandLogPath } from "../command-log-path"
import { DEFAULT_TERMINAL_OUTPUT_LINE_LIMIT, LOG_STREAM_FINALIZE_TIMEOUT_MS } from "../constants"
import { flushTerminalOutputStream, writeTerminalOutputFrame, writeTerminalOutputText } from "../output-stream"
import type { WindowsProcessTreeProvider } from "../process-tree"
import { TerminalOutputFrameScheduler } from "../TerminalOutputFrameScheduler"
import { terminalName } from "../terminal-name"
import type {
    BackgroundCommand,
    BackgroundCommandScope,
    BackgroundCommandSettlementListener,
    CommandCancellationOwner,
    CommandOrigin,
    ITerminalManager,
    TerminalAcquisition,
    TerminalInfo,
    TerminalLaunchConfiguration,
    TerminalManagerConfiguration,
    TerminalManagerConfigurationResult,
    TerminalOutputLine,
    TerminalOutputStream,
    TerminalProcessResultPromise,
} from "../types"
import type { BackgroundShellPool } from "./BackgroundShellPool"
import { StandaloneTerminal } from "./StandaloneTerminal"
import { StandaloneTerminalProcess } from "./StandaloneTerminalProcess"
import { StandaloneTerminalRegistry } from "./StandaloneTerminalRegistry"

// Re-export BackgroundCommand for backwards compatibility
export type { BackgroundCommand }

/**
 * Helper function to merge a process with a promise for the TerminalProcessResultPromise type.
 * This allows the returned object to be both awaitable and have event methods.
 */
function mergePromise(process: StandaloneTerminalProcess, promise: Promise<void>): TerminalProcessResultPromise {
    const nativePromisePrototype = (async () => {})().constructor.prototype
    const descriptors = ["then", "catch", "finally"].map((property) => [
        property,
        Reflect.getOwnPropertyDescriptor(nativePromisePrototype, property),
    ]) as [string, PropertyDescriptor][]

    for (const [property, descriptor] of descriptors) {
        if (descriptor) {
            const value = (descriptor.value as Function).bind(promise)
            Reflect.defineProperty(process, property, { ...descriptor, value })
        }
    }

    // Ensure terminate() is accessible on the merged promise
    // This allows Task.cancelBackgroundCommand() to kill the process
    if (process.terminate && typeof process.terminate === "function") {
        Object.defineProperty(process, "terminate", {
            value: process.terminate.bind(process),
            writable: false,
            enumerable: false,
            configurable: false,
        })
    }

    return process as unknown as TerminalProcessResultPromise
}

/**
 * Await an operation under a deadline without leaving a pending timer behind.
 *
 * @returns true when the operation settled first, false when the budget expired.
 */
async function settleWithinBudget(operation: Promise<unknown>, budgetMs: number): Promise<boolean> {
    let timer: NodeJS.Timeout | undefined
    const deadline = new Promise<false>((resolve) => {
        timer = setTimeout(() => resolve(false), budgetMs)
    })
    try {
        return await Promise.race([operation.then(() => true), deadline])
    } finally {
        if (timer) clearTimeout(timer)
    }
}

/**
 * Terminal manager for standalone (non-VSCode) environments.
 * Implements ITerminalManager for compatibility with the Task class.
 */
export class StandaloneTerminalManager implements ITerminalManager {
    private readonly owner = Symbol("background exec")
    private backgroundMode = false

    constructor(
        private readonly windowsProcessTreeProvider?: WindowsProcessTreeProvider,
        private readonly pool?: BackgroundShellPool,
    ) {}

    setBackgroundMode(enabled: boolean): void {
        this.backgroundMode = enabled
        this.updateStandby()
    }

    private updateStandby(): void {
        this.pool?.configure(
            this.owner,
            this.getConfiguredShellPath(this.defaultTerminalProfile),
            !this.disposal && this.backgroundMode && this.terminalReuseEnabled,
        )
    }

    /** Registry for tracking terminals */
    private registry: StandaloneTerminalRegistry = new StandaloneTerminalRegistry()

    /** Map of terminal ID to process */
    private processes: Map<number, StandaloneTerminalProcess> = new Map()

    /** Set of terminal IDs managed by this instance */
    private terminalIds: Set<number> = new Set()

    /** Timeout for shell integration wait */
    private shellIntegrationTimeout = 5000

    /** Whether terminal reuse is enabled */
    private terminalReuseEnabled = true

    /** Maximum output lines to keep */
    private terminalOutputLineLimit: number = DEFAULT_TERMINAL_OUTPUT_LINE_LIMIT

    /** Default terminal profile */
    private defaultTerminalProfile = "default"

    // =========================================================================
    // Background Command Tracking
    // =========================================================================

    /** Map of background command ID to command info */
    private backgroundCommands: Map<string, BackgroundCommand> = new Map()
    private backgroundCommandSettlement?: BackgroundCommandSettlementListener

    /** Map of background command ID to log file write stream */
    private logStreams: Map<string, fs.WriteStream> = new Map()

    /** Completion signal for asynchronously flushed log streams. */
    private logStreamCompletions: Map<string, Promise<void>> = new Map()

    /** Time-based output framing for detached commands. */
    private outputSchedulers: Map<string, TerminalOutputFrameScheduler> = new Map()

    /** Shared lifecycle close operation for each detached command. */
    private outputDrainCompletions: Map<string, Promise<void>> = new Map()

    /** Commands whose public status is terminal while their process can still emit close-tail output. */
    private terminatingBackgroundCommands: Set<string> = new Set()

    /** First log stream error observed for each detached command. */
    private logStreamErrors: Map<string, Error> = new Map()

    /** Project asynchronous output failures to the owning command activity. */
    private outputErrorHandlers: Map<string, (error: Error) => void> = new Map()

    /** Map of background command ID to timeout handle */
    private backgroundTimeouts: Map<string, NodeJS.Timeout> = new Map()

    /** The single teardown run, kept so repeated dispose calls await the same work. */
    private disposal?: Promise<void>

    /**
     * Run a command in the specified terminal.
     * @param terminalInfo The terminal to run the command in
     * @param command The command to execute
     * @returns A promise-like object that emits events and resolves on completion
     */
    runCommand(terminalInfo: TerminalInfo, command: string): TerminalProcessResultPromise {
        if (this.disposal) throw new Error("Terminal manager is closed")
        terminalInfo.busy = true
        terminalInfo.lastCommand = command

        const process = new StandaloneTerminalProcess(this.windowsProcessTreeProvider)
        this.processes.set(terminalInfo.id, process)

        process.once("completed", () => {
            terminalInfo.busy = false
        })

        process.once("error", (_error: Error) => {
            terminalInfo.busy = false
        })

        // Create promise for the process
        const promise = new Promise<void>((resolve, reject) => {
            process.once("continue", () => resolve())
            process.once("error", (error: Error) => reject(error))
        })

        void process.run(terminalInfo.terminal, command, (launch) => {
            const standby = this.pool?.take(this.owner, launch)
            terminalInfo.acquisitionSource = standby ? "warm_pool" : "cold_start"
            return standby
        })

        // Return merged promise/process object
        return mergePromise(process, promise)
    }

    /**
     * Get or create a terminal for the specified working directory.
     * @param cwd The working directory for the terminal
     * @returns The terminal info for an available terminal
     */
    async getOrCreateTerminal(
        cwd: string,
        launchConfiguration?: TerminalLaunchConfiguration,
        request?: TerminalAcquisition,
    ): Promise<TerminalInfo> {
        request?.signal.throwIfAborted()
        if (this.disposal) throw new Error("Terminal manager is closed")
        const shellPath = this.getConfiguredShellPath(this.defaultTerminalProfile)
        const configurationId = launchConfiguration?.configurationId
        const environment = launchConfiguration?.environment ?? {}
        const available = this.registry.getAllTerminals().filter((entry) => {
            if (entry.taskId !== request?.taskId || !this.terminalReuseEnabled) return false
            if (entry.busy || entry.shellPath !== shellPath || entry.configurationId !== configurationId) return false
            return entry.terminal instanceof StandaloneTerminal
        })
        const reused = available.find((entry) => entry.terminal.shellIntegration?.cwd?.fsPath === cwd) ?? available[0]
        const info =
            reused ??
            this.registry.createTerminal({
                cwd,
                taskId: request?.taskId,
                name: terminalName(request?.taskId),
                shellPath,
                environment,
                configurationId,
            })
        // Reserve the logical terminal before yielding. Each actual shell receives
        // cwd and environment at dispatch; a separate cd process cannot set either.
        info.busy = true
        if (info.terminal instanceof StandaloneTerminal) {
            info.terminal._cwd = cwd
            info.terminal.shellIntegration.cwd.fsPath = cwd
            info.terminal._environment = environment
            info.terminal.processId = Promise.resolve(undefined)
            info.terminal._processId = null
        }
        this.terminalIds.add(info.id)
        info.acquisitionSource = reused ? "registry_reuse" : "cold_start"
        return info
    }

    async releaseUnused(terminal: TerminalInfo): Promise<void> {
        terminal.busy = false
    }

    /**
     * Get terminals filtered by busy state.
     * @param busy Whether to get busy or idle terminals
     * @returns Array of terminal info with id and last command
     */
    getTerminals(busy: boolean): { id: number; lastCommand: string }[] {
        const allTerminalIds = Array.from(this.terminalIds)

        const terminals = allTerminalIds
            .map((id) => this.registry.getTerminal(id))
            .filter((t): t is TerminalInfo => {
                if (t === undefined) {
                    return false
                }
                return t.busy === busy
            })
            .map((t) => ({ id: t.id, lastCommand: t.lastCommand }))

        return terminals
    }

    /**
     * Get output that hasn't been retrieved yet from a terminal.
     * @param terminalId The terminal ID
     * @returns The unretrieved output string
     */
    getUnretrievedOutput(terminalId: number): string {
        if (!this.terminalIds.has(terminalId)) {
            return ""
        }
        const process = this.processes.get(terminalId)
        return process ? process.getUnretrievedOutput() : ""
    }

    /**
     * Check if a terminal's process is actively outputting.
     * @param terminalId The terminal ID
     * @returns Whether the process is hot
     */
    isProcessHot(terminalId: number): boolean {
        const process = this.processes.get(terminalId)
        return process ? process.isHot : false
    }

    /**
     * Process output lines, potentially truncating if over limit.
     * @param outputLines Array of output lines
     * @param overrideLimit Optional limit override
     * @returns Processed output string
     */
    processOutput(outputLines: string[], overrideLimit?: number): string {
        const limit = overrideLimit !== undefined ? overrideLimit : this.terminalOutputLineLimit
        if (outputLines.length > limit) {
            const halfLimit = Math.floor(limit / 2)
            const start = outputLines.slice(0, halfLimit)
            const end = outputLines.slice(outputLines.length - halfLimit)
            return `${start.join("\n")}\n... (output truncated) ...\n${end.join("\n")}`.trim()
        }
        return outputLines.join("\n").trim()
    }

    /**
     * Dispose of all terminals and clean up resources.
     */
    disposeAll(): void {
        // The synchronous contract cannot await, so callers that need the release to
        // be finished must use disposeAsync(). Consuming the rejection here keeps a
        // failing teardown from surfacing as an unhandled rejection.
        void this.disposeAsync().catch((error) => {
            Logger.warn(`[StandaloneTerminalManager] Dispose failed: ${error instanceof Error ? error.message : String(error)}`)
        })
    }

    /**
     * Release every terminal, process and background command owned by this manager.
     *
     * Termination and log finalization are asynchronous, so a caller that must know
     * the child processes and file descriptors are gone awaits this instead of
     * {@link disposeAll}. Repeated calls reuse the first run: teardown is a
     * one-way transition, and a second pass would race the first one's cleanup.
     */
    disposeAsync(): Promise<void> {
        this.disposal ??= this.performDisposal()
        return this.disposal
    }

    private async performDisposal(): Promise<void> {
        const releaseStandby = this.pool?.release(this.owner)
        const terminations = [...this.processes.values()]
            .filter((process) => process?.terminate)
            .map((process) => Promise.resolve(process.terminate?.()))

        // Clear all tracking
        this.terminalIds.clear()
        this.processes.clear()

        // Dispose all terminals
        for (const terminalInfo of this.registry.getAllTerminals()) {
            terminalInfo.terminal.dispose()
        }

        this.registry.clear()

        const results = await Promise.allSettled([releaseStandby, this.disposeBackgroundCommands(), ...terminations])
        for (const result of results) {
            if (result.status === "rejected") {
                const reason = result.reason
                Logger.warn(
                    `[StandaloneTerminalManager] Dispose step failed: ${reason instanceof Error ? reason.message : String(reason)}`,
                )
            }
        }
    }

    configure(configuration: TerminalManagerConfiguration): TerminalManagerConfigurationResult {
        this.shellIntegrationTimeout = configuration.shellIntegrationTimeout
        this.terminalReuseEnabled = configuration.terminalReuseEnabled
        this.terminalOutputLineLimit = configuration.terminalOutputLineLimit
        const result = this.configureDefaultTerminalProfile(configuration.defaultTerminalProfile)
        this.updateStandby()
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
        const busyTerminals = this.filterTerminals((terminal) => terminal.busy)
        const closedCount = this.closeTerminals((terminal) => !terminal.busy)
        return { closedCount, busyTerminals }
    }

    /**
     * Set the default terminal profile.
     * @param profile The profile identifier
     * @returns Object with information about closed terminals and remaining busy terminals
     */
    private configureDefaultTerminalProfile(profile: string): TerminalManagerConfigurationResult {
        const previousProfile = this.defaultTerminalProfile
        this.defaultTerminalProfile = profile

        // If profile changed, handle terminal cleanup like TerminalManager does
        if (previousProfile !== profile) {
            return this.handleTerminalProfileChange(this.getConfiguredShellPath(profile))
        }

        return { closedCount: 0, busyTerminals: [] }
    }

    private getConfiguredShellPath(profileId: string): string | undefined {
        return profileId === "default" && process.platform !== "win32" ? undefined : getShellForProfile(profileId)
    }

    // Additional methods required for TerminalManager compatibility

    /** Disposables array (for VSCode compatibility) */
    disposables: any[] = []

    /**
     * Find a TerminalInfo by its terminal instance.
     * @param terminal The terminal instance to find
     * @returns The terminal info or undefined
     */
    findTerminalInfoByTerminal(terminal: any): TerminalInfo | undefined {
        const terminals = this.registry.getAllTerminals()
        return terminals.find((t) => t.terminal === terminal)
    }

    /**
     * Check if a terminal's CWD matches its expected pending change.
     * @param terminalInfo The terminal info to check
     * @returns Whether the CWD matches
     */
    isCwdMatchingExpected(terminalInfo: TerminalInfo): boolean {
        if (!(terminalInfo as any).pendingCwdChange) {
            return false
        }
        const currentCwd = (terminalInfo.terminal as any)._cwd
        const targetCwd = (terminalInfo as any).pendingCwdChange
        return currentCwd === targetCwd
    }

    /**
     * Filter terminals based on a provided criteria function.
     * @param filterFn Function that accepts TerminalInfo and returns boolean
     * @returns Array of terminals that match the criteria
     */
    filterTerminals(filterFn: (terminal: TerminalInfo) => boolean): TerminalInfo[] {
        const terminals = this.registry.getAllTerminals()
        return terminals.filter(filterFn)
    }

    /**
     * Close terminals that match the provided criteria.
     * @param filterFn Function that accepts TerminalInfo and returns boolean for terminals to close
     * @param force If true, closes even busy terminals
     * @returns Number of terminals closed
     */
    closeTerminals(filterFn: (terminal: TerminalInfo) => boolean, force = false): number {
        const terminalsToClose = this.filterTerminals(filterFn)
        let closedCount = 0

        for (const terminalInfo of terminalsToClose) {
            if (terminalInfo.busy && !force) {
                continue
            }

            this.terminalIds.delete(terminalInfo.id)
            this.processes.delete(terminalInfo.id)
            terminalInfo.terminal.dispose()
            this.registry.removeTerminal(terminalInfo.id)
            closedCount++
        }

        return closedCount
    }

    /**
     * Handle terminal management when the terminal profile changes.
     * @param newShellPath New shell path to use
     * @returns Object with information about closed terminals and remaining busy terminals
     */
    handleTerminalProfileChange(newShellPath: string | undefined): {
        closedCount: number
        busyTerminals: TerminalInfo[]
    } {
        const closedCount = this.closeTerminals(
            (terminal) => !terminal.busy && (terminal as any).shellPath !== newShellPath,
            false,
        )
        const busyTerminals = this.filterTerminals((terminal) => terminal.busy && (terminal as any).shellPath !== newShellPath)
        return { closedCount, busyTerminals }
    }

    /**
     * Force closure of all terminals (including busy ones).
     * @returns Number of terminals closed
     */
    closeAllTerminals(): number {
        return this.closeTerminals(() => true, true)
    }

    // =========================================================================
    // Background Command Tracking Methods
    // =========================================================================

    bindBackgroundCommandSettlement(listener: BackgroundCommandSettlementListener): () => void {
        this.backgroundCommandSettlement = listener
        return () => {
            if (this.backgroundCommandSettlement === listener) this.backgroundCommandSettlement = undefined
        }
    }

    /**
     * Track a command that will continue running in the background.
     * Called when user clicks "Proceed While Running".
     * Creates an activity-owned log immediately and appends all output in event order.
     * Retains the command's original absolute deadline across the handoff.
     *
     * @param process The terminal process to track
     * @param command The command string being executed
     * @param activityId Stable command activity identity used by storage and presentation.
     * @param existingOutput Output lines already captured before tracking started
     * @returns The background command info with its durable log path.
     */
    trackBackgroundCommand(
        process: TerminalProcessResultPromise,
        command: string,
        activityId: string,
        existingOutput: TerminalOutputLine[] = [],
        ownership: {
            origin: CommandOrigin
            cancellationOwner: CommandCancellationOwner
            functionId?: string
            taskId?: string
            startedAt?: number
            deadlineAt?: number
            existingLogFilePath?: string
            existingLineCount?: number
        } = {
            origin: "foreground",
            cancellationOwner: "task",
        },
        callbacks?: {
            onOutputFrame?: (frame: readonly TerminalOutputLine[]) => void | Promise<void>
            onOutputLine?: (line: string, stream: TerminalOutputStream) => void
            onError?: (error: Error) => void
            onTimeout?: () => void
            onLogFileCreated?: (logFilePath: string) => void
        },
    ): BackgroundCommand {
        if (this.backgroundCommands.has(activityId)) {
            throw new Error(`Background command is already tracked: ${activityId}`)
        }

        const logFilePath = ownership.existingLogFilePath ?? resolveCommandLogPath(ownership.taskId, activityId)
        const logFlags = ownership.existingLogFilePath ? "a" : "w"
        const logFd = fs.openSync(logFilePath, logFlags)
        const logStream = fs.createWriteStream(logFilePath, { fd: logFd, flags: logFlags, autoClose: true })
        const logCompletion = new Promise<void>((resolve) => {
            logStream.once("finish", resolve)
            // A destroyed stream never emits "finish", so "close" is the only exit
            // left when the file descriptor is torn down without a normal end().
            logStream.once("close", resolve)
            logStream.once("error", (error) => {
                this.logStreamErrors.set(activityId, error)
                resolve()
            })
        })
        this.logStreams.set(activityId, logStream)
        this.logStreamCompletions.set(activityId, logCompletion)

        const backgroundCommand: BackgroundCommand = {
            id: activityId,
            functionId: ownership.functionId,
            taskId: ownership.taskId,
            command,
            startTime: ownership.startedAt ?? Date.now(),
            deadlineAt: ownership.deadlineAt,
            status: "running",
            origin: ownership.origin,
            cancellationOwner: ownership.cancellationOwner,
            logFilePath,
            lineCount: ownership.existingLineCount ?? existingOutput.length,
            lastApiSentLineCount: 0,
            process,
        }

        callbacks?.onLogFileCreated?.(logFilePath)
        let outputErrorHandled = false
        const handleOutputError = (error: Error) => {
            if (outputErrorHandled) return
            outputErrorHandled = true
            backgroundCommand.status = "error"
            callbacks?.onError?.(error)
            Logger.error(`[StandaloneTerminalManager] Failed to persist background output for ${activityId}:`, error)
            process.pauseOutput?.()
            void this.drainBackgroundOutput(activityId)
            if (process.terminate) void Promise.resolve(process.terminate())
        }
        this.outputErrorHandlers.set(activityId, handleOutputError)
        let retainedPrefixEntries = existingOutput.length
        const outputScheduler = new TerminalOutputFrameScheduler({
            sink: async (frame) => {
                await writeTerminalOutputFrame(logStream, frame)
                const retainedCount = Math.min(retainedPrefixEntries, frame.length)
                retainedPrefixEntries -= retainedCount
                const currentFrame = retainedCount === 0 ? frame : frame.slice(retainedCount)
                if (currentFrame.length === 0) return
                await callbacks?.onOutputFrame?.(currentFrame)
                if (!callbacks?.onOutputFrame && callbacks?.onOutputLine) {
                    for (const output of currentFrame) callbacks.onOutputLine(output.line, output.stream)
                }
            },
            onHighWater: () => process.pauseOutput?.(),
            onLowWater: () => process.resumeOutput?.(),
            onError: (error) => handleOutputError(error instanceof Error ? error : new Error(String(error))),
        })
        this.outputSchedulers.set(activityId, outputScheduler)
        for (const output of existingOutput) outputScheduler.enqueue(output)
        process.on("line", (line: string, stream: TerminalOutputStream = "combined") => {
            if (backgroundCommand.status !== "running" && !this.terminatingBackgroundCommands.has(activityId)) return
            backgroundCommand.lineCount += 1
            outputScheduler.enqueue({ line, stream })
        })

        if (ownership.deadlineAt !== undefined) {
            const remainingMs = Math.max(0, ownership.deadlineAt - Date.now())
            const timeoutId = setTimeout(() => {
                if (backgroundCommand.status === "running") {
                    backgroundCommand.status = "timed_out"
                    callbacks?.onTimeout?.()
                    void this.drainBackgroundOutput(activityId, ["[TIMEOUT] Process reached its command deadline"])

                    if (process.terminate) {
                        void Promise.resolve(process.terminate())
                    }
                }
            }, remainingMs)
            this.backgroundTimeouts.set(activityId, timeoutId)
        }

        // Listen for completion - clear timeout
        process.on("completed", (details) => {
            // Guard: Skip if already handled by timeout
            if (backgroundCommand.status !== "running") {
                return
            }
            const timeout = this.backgroundTimeouts.get(activityId)
            if (timeout) {
                clearTimeout(timeout)
                this.backgroundTimeouts.delete(activityId)
            }
            const exitCode = details?.exitCode
            const signal = details?.signal
            if (typeof exitCode === "number") {
                backgroundCommand.exitCode = exitCode
            }

            const notes: string[] = []
            if (isCommandCompletionSuccessful(details)) {
                backgroundCommand.status = "completed"
            } else {
                backgroundCommand.status = "error"
                if (typeof exitCode === "number" && exitCode !== 0) {
                    notes.push(`[EXIT_CODE] Process exited with code ${exitCode}`)
                }
                if (signal) {
                    notes.push(`[SIGNAL] Process terminated by signal ${signal}`)
                }
                if (typeof exitCode !== "number" && !signal) {
                    notes.push("[UNKNOWN_EXIT] Process completion did not include an exit code")
                }
            }
            void this.drainBackgroundOutput(activityId, notes)
        })

        // Listen for errors - clear timeout
        process.on("error", (error: Error) => {
            // Guard: Skip if already handled by timeout
            if (backgroundCommand.status !== "running") {
                return
            }
            const timeout = this.backgroundTimeouts.get(activityId)
            if (timeout) {
                clearTimeout(timeout)
                this.backgroundTimeouts.delete(activityId)
            }
            backgroundCommand.status = "error"
            // Try to extract exit code from error message if available
            const exitCodeMatch = error.message.match(/exit code (\d+)/)
            if (exitCodeMatch) {
                backgroundCommand.exitCode = Number.parseInt(exitCodeMatch[1], 10)
            }
            void this.drainBackgroundOutput(activityId)
        })

        this.backgroundCommands.set(activityId, backgroundCommand)
        return backgroundCommand
    }

    /** Read output from the activity-owned log after flushing all preceding writes. */
    async readBackgroundCommandOutput(id: string): Promise<string> {
        const command = this.backgroundCommands.get(id)
        if (!command) {
            return ""
        }

        const activeStream = this.logStreams.get(id)
        if (command.status === "running" && activeStream) {
            await this.outputSchedulers.get(id)?.drain()
            await flushTerminalOutputStream(activeStream)
        } else {
            await (this.outputDrainCompletions.get(id) ?? this.logStreamCompletions.get(id))
        }
        return command.logFilePath ? fs.promises.readFile(command.logFilePath, "utf8") : ""
    }

    private drainBackgroundOutput(id: string, notes: readonly string[] = []): Promise<void> {
        const existing = this.outputDrainCompletions.get(id)
        if (existing) return existing
        const operation = this.performBackgroundOutputDrain(id, notes)
        this.outputDrainCompletions.set(id, operation)
        return operation
    }

    private async performBackgroundOutputDrain(id: string, notes: readonly string[]): Promise<void> {
        const scheduler = this.outputSchedulers.get(id)
        const logStream = this.logStreams.get(id)
        try {
            await scheduler?.close()
            if (logStream && notes.length > 0) {
                await writeTerminalOutputText(logStream, notes.map((note) => `\n${note}\n`).join(""))
            }
            await this.finishBackgroundLog(id)
        } catch (error) {
            const normalizedError = error instanceof Error ? error : new Error(String(error))
            this.outputErrorHandlers.get(id)?.(normalizedError)
            try {
                await this.finishBackgroundLog(id)
            } catch (finishError) {
                const normalizedFinishError = finishError instanceof Error ? finishError : new Error(String(finishError))
                this.outputErrorHandlers.get(id)?.(normalizedFinishError)
            }
        } finally {
            this.outputSchedulers.delete(id)
            this.outputErrorHandlers.delete(id)
            this.releaseSettledBackgroundCommand(id)
        }
        const command = this.backgroundCommands.get(id)
        if (command && command.status !== "running") {
            try {
                await this.backgroundCommandSettlement?.settled(command)
            } catch (error) {
                Logger.warn(`[StandaloneTerminalManager] Background result delivery remains pending for ${id}`, error)
            }
        }
    }

    /**
     * Drop the runtime process from a settled tracking entry.
     *
     * The entry itself is retained because the UI and environment details still
     * report finished commands, but a terminal command has no further use for its
     * process object. Keeping it would pin the child process, its pipes and its
     * captured output for the entire task lifetime, since this map is only
     * cleared on disposal.
     */
    private releaseSettledBackgroundCommand(id: string): void {
        const command = this.backgroundCommands.get(id)
        if (!command || command.status === "running") return
        command.process = undefined
        this.logStreamCompletions.delete(id)
        this.logStreamErrors.delete(id)
    }

    private async finishBackgroundLog(id: string): Promise<void> {
        const logStream = this.logStreams.get(id)
        const completion = this.logStreamCompletions.get(id)
        if (logStream) {
            // End the stream before dropping it from the map so a failure below can
            // never leave a live handle that nothing owns.
            if (!logStream.destroyed && !logStream.writableEnded) logStream.end()
            this.logStreams.delete(id)
        }

        if (completion && !(await settleWithinBudget(completion, LOG_STREAM_FINALIZE_TIMEOUT_MS))) {
            // Disposal awaits this call, so a stream that never settles must not be
            // able to stall task teardown. Destroy the handle and report the failure.
            logStream?.destroy()
            // The budget is spent once per command: dropping the completion keeps a
            // best-effort retry from waiting out a second full timeout on a stream
            // that has already been given up on.
            this.logStreamCompletions.delete(id)
            Logger.warn(`[StandaloneTerminalManager] Timed out flushing background log for ${id}`)
            throw new Error(`Timed out flushing background command log after ${LOG_STREAM_FINALIZE_TIMEOUT_MS}ms`)
        }

        const error = this.logStreamErrors.get(id)
        if (error) throw error
    }

    /**
     * Get a specific background command by ID.
     */
    getBackgroundCommand(id: string): BackgroundCommand | undefined {
        return this.backgroundCommands.get(id)
    }

    /**
     * Get all tracked background commands.
     */
    getAllBackgroundCommands(): BackgroundCommand[] {
        return Array.from(this.backgroundCommands.values())
    }

    /** Advance output baselines to the line counts represented in a successful API request. */
    markBackgroundCommandOutputSent(snapshots: readonly { id: string; lineCount: number; settled?: boolean }[]): void {
        for (const snapshot of snapshots) {
            const command = this.backgroundCommands.get(snapshot.id)
            if (!command) continue
            const currentBaseline = command.lastApiSentLineCount ?? 0
            const sentLineCount = Math.max(0, Math.min(snapshot.lineCount, command.lineCount))
            command.lastApiSentLineCount = Math.max(currentBaseline, sentLineCount)
            if (snapshot.settled) command.finalStatusReported = true
        }
    }

    /**
     * Get only running background commands, optionally narrowed to one owner scope.
     *
     * Owner and task are independent dimensions: one manager instance can be shared
     * by several executors, so filtering by lifecycle owner alone would also select
     * commands belonging to another task.
     *
     * A task-scoped query requires an exact task match. An untagged command belongs
     * to no task, and claiming it for whichever task happens to ask would defeat the
     * isolation this scope exists for; pass the owner alone to query every task.
     */
    getRunningBackgroundCommands(scope?: CommandCancellationOwner | BackgroundCommandScope): BackgroundCommand[] {
        const { cancellationOwner, taskId } =
            typeof scope === "string" ? { cancellationOwner: scope, taskId: undefined } : (scope ?? {})
        return this.getAllBackgroundCommands().filter((command) => {
            if (command.status !== "running") return false
            if (cancellationOwner && command.cancellationOwner !== cancellationOwner) return false
            if (taskId && command.taskId !== taskId) return false
            return true
        })
    }

    /**
     * Check if there are any active background commands.
     */
    hasActiveBackgroundCommands(): boolean {
        return this.getRunningBackgroundCommands().length > 0
    }

    /**
     * Cancel/terminate a specific background command.
     * @param id The background command ID to cancel
     * @returns true after process termination and output drain complete, or false if the command is not running
     */
    async cancelBackgroundCommand(id: string): Promise<boolean> {
        const command = this.backgroundCommands.get(id)
        if (!command || command.status !== "running") {
            return false
        }

        // Capture the process before sealing the state: the drain below settles the
        // command, which releases the tracked process reference.
        const process = command.process

        // Seal the public terminal state before termination can emit a late completion or error,
        // while retaining line admission until the process-close boundary flushes every stdio tail.
        this.terminatingBackgroundCommands.add(id)
        command.status = "cancelled"

        const timeout = this.backgroundTimeouts.get(id)
        if (timeout) {
            clearTimeout(timeout)
            this.backgroundTimeouts.delete(id)
        }

        process?.resumeOutput?.()
        try {
            // terminate() resolves only after the child close event has flushed decoder and line buffers.
            // Closing the scheduler before this boundary would reject those final admitted lines.
            await Promise.resolve(process?.terminate?.())
        } finally {
            try {
                await this.drainBackgroundOutput(id, ["[CANCELLED] Command cancelled by user"])
            } finally {
                this.terminatingBackgroundCommands.delete(id)
            }
        }
        return true
    }

    /**
     * Get a summary string for environment details.
     * Shows running background commands with duration, line count, and log paths.
     */
    getBackgroundCommandsSummary(): string {
        const running = this.getRunningBackgroundCommands()
        if (running.length === 0) {
            return ""
        }

        const lines = [`# Background Commands (${running.length} running)`]
        for (const c of running) {
            const duration = Math.round((Date.now() - c.startTime) / 1000 / 60)
            const outputLocation = c.logFilePath ? `log: ${c.logFilePath}` : "log unavailable"
            lines.push(`- ${c.command} (running ${duration}m, ${c.lineCount} lines, ${outputLocation})`)
        }
        return lines.join("\n")
    }

    /**
     * Clean up all background command resources.
     * Called when disposing the manager.
     */
    async disposeBackgroundCommands(): Promise<void> {
        for (const [_id, timeout] of this.backgroundTimeouts) clearTimeout(timeout)
        this.backgroundTimeouts.clear()
        for (const command of this.backgroundCommands.values()) {
            if (command.status === "running") command.status = "cancelled"
        }
        const pendingIds = [...this.outputSchedulers.keys()].filter((id) => !this.outputDrainCompletions.has(id))
        const drains = pendingIds.map((id) => this.drainBackgroundOutput(id))
        await Promise.all([...this.outputDrainCompletions.values(), ...drains])
        this.outputDrainCompletions.clear()
        this.terminatingBackgroundCommands.clear()
        this.logStreams.clear()
        this.logStreamCompletions.clear()
        this.logStreamErrors.clear()
        this.outputErrorHandlers.clear()
        this.backgroundCommands.clear()
    }
}
