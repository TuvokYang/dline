import * as vscode from "vscode"
import type { TerminalCompletionDetails } from "@/integrations/terminal/types"
import { Logger } from "@/shared/services/Logger"

// This is a failure bound, not a completion delay. Matching end + EOF settle immediately.
const SETTLEMENT_TIMEOUT_MS = 2_000
const owners = new WeakSet<vscode.Terminal>()

export interface ShellExecutionResult extends TerminalCompletionDetails {
    submitted: boolean
    ended: boolean
    terminalClosed: boolean
}

interface ExecutionReader {
    readonly execution: vscode.TerminalShellExecution
    readonly ownership: Promise<boolean>
    readonly resolveOwnership: (owned: boolean) => void
    reader?: AsyncIterator<string>
    ended: boolean
    streamDone: boolean
    reading: boolean
    failed: boolean
    exitCode?: number
}

/** Own exactly the object returned by executeCommand, including synchronous start/end events. */
export class ShellExecution {
    private active?: ExecutionReader
    private submitting = false
    private submitted = false
    private settled = false
    private readonly candidates = new Map<vscode.TerminalShellExecution, ExecutionReader>()
    private readonly subscriptions: vscode.Disposable[] = []
    private timer?: NodeJS.Timeout
    private resolveResult?: (result: ShellExecutionResult) => void
    private stopReading?: () => void
    private readonly stopped = new Promise<void>((resolve) => {
        this.stopReading = resolve
    })

    constructor(
        private readonly terminal: vscode.Terminal,
        private readonly onOutput: (chunk: string) => void | Promise<void> = () => {},
        private readonly onSubmitted: () => void = () => {},
    ) {}

    async run(command: string, signal?: AbortSignal): Promise<ShellExecutionResult> {
        if (owners.has(this.terminal)) throw new Error("Terminal already has an active shell execution")
        owners.add(this.terminal)
        const abort = () => this.finish({ disposition: "interrupted", signal: "SIGINT", outputIncomplete: this.submitted })
        try {
            return await new Promise<ShellExecutionResult>((resolve) => {
                this.resolveResult = resolve
                const start = vscode.window.onDidStartTerminalShellExecution?.((event) => {
                    if (event.terminal !== this.terminal) return
                    Logger.debug(
                        `[TerminalExecution] start matched=${event.execution === this.active?.execution} submittedLength=${command.length} reportedLength=${event.execution.commandLine?.value.length}`,
                    )
                    this.observeShellExecution(event.execution)
                })
                if (start) this.subscriptions.push(start)
                const end = vscode.window.onDidEndTerminalShellExecution?.((event) => {
                    if (event.terminal !== this.terminal) return
                    Logger.debug(
                        `[TerminalExecution] end matched=${event.execution === this.active?.execution} reportedLength=${event.execution.commandLine?.value.length} code=${event.exitCode}`,
                    )
                    this.acceptCompletionDetails(event.execution, { exitCode: event.exitCode })
                })
                if (end) this.subscriptions.push(end)
                this.subscriptions.push(
                    vscode.window.onDidCloseTerminal((terminal) => {
                        if (terminal === this.terminal) this.notifyTerminalClosed()
                    }),
                )
                signal?.addEventListener("abort", abort, { once: true })
                if (this.settled) return
                if (signal?.aborted) {
                    abort()
                    return
                }
                if (this.terminal.exitStatus !== undefined) {
                    this.notifyTerminalClosed()
                    return
                }
                const integration = this.terminal.shellIntegration
                if (!integration?.executeCommand) {
                    this.finish({ disposition: "not_started" })
                    return
                }
                this.submitting = true
                // A throw can occur after the host sent the line. It never authorizes a retry.
                this.submitted = true
                this.onSubmitted()
                try {
                    const execution = integration.executeCommand(command)
                    this.active = this.getReader(execution)
                } catch (error) {
                    Logger.debug(`[TerminalExecution] Submission could not be verified: ${error}`)
                    this.finish({ disposition: "unverified", outputIncomplete: true })
                } finally {
                    this.submitting = false
                    for (const candidate of this.candidates.values()) {
                        candidate.resolveOwnership(candidate === this.active && !this.settled)
                        if (candidate !== this.active) this.closeReader(candidate)
                    }
                }
                this.checkCompletion()
            })
        } finally {
            signal?.removeEventListener("abort", abort)
            if (this.timer) clearTimeout(this.timer)
            for (const subscription of this.subscriptions.splice(0)) subscription.dispose()
            for (const candidate of this.candidates.values()) {
                candidate.resolveOwnership(false)
                this.closeReader(candidate)
            }
            this.candidates.clear()
            owners.delete(this.terminal)
        }
    }

    observeShellExecution(execution: vscode.TerminalShellExecution): void {
        if (this.settled || (!this.submitting && execution !== this.active?.execution)) return
        // Call read and next in the start listener, before a fast command can lose its output.
        this.getReader(execution)
    }

    acceptCompletionDetails(execution: vscode.TerminalShellExecution, details: TerminalCompletionDetails): boolean {
        if (this.settled || (!this.submitting && execution !== this.active?.execution)) return false
        const candidate = this.getReader(execution)
        candidate.ended = true
        if (typeof details.exitCode === "number") candidate.exitCode = details.exitCode
        this.checkCompletion()
        return execution === this.active?.execution
    }

    notifyTerminalClosed(): void {
        this.finish({ disposition: "interrupted", terminalClosed: true, outputIncomplete: this.submitted })
    }

    /** Relinquish automation ownership without sending input or closing a possibly active shell. */
    detach(): void {
        this.finish({ disposition: this.submitted ? "unverified" : "not_started", outputIncomplete: this.submitted })
    }

    private getReader(execution: vscode.TerminalShellExecution): ExecutionReader {
        const existing = this.candidates.get(execution)
        if (existing) return existing
        let resolveOwnership!: (owned: boolean) => void
        const ownership = new Promise<boolean>((resolve) => {
            resolveOwnership = resolve
        })
        const candidate: ExecutionReader = {
            execution,
            ownership,
            resolveOwnership,
            ended: false,
            streamDone: false,
            reading: false,
            failed: false,
        }
        this.candidates.set(execution, candidate)
        try {
            candidate.reader = execution.read()[Symbol.asyncIterator]()
            void this.drain(candidate)
        } catch (error) {
            candidate.failed = true
            Logger.debug(`[TerminalExecution] Could not open execution output: ${error}`)
        }
        return candidate
    }

    private async drain(candidate: ExecutionReader): Promise<void> {
        const reader = candidate.reader!
        try {
            // Start reading synchronously, but do not expose a byte until object identity is known.
            let next = reader.next()
            // Prevent an unmatched reader's rejection becoming unhandled while ownership is pending.
            void next.catch(() => {})
            if (!(await candidate.ownership) || this.settled) return
            while (!this.settled) {
                candidate.reading = true
                this.checkCompletion()
                const chunk = await Promise.race([
                    next.then((value) => ({ kind: "chunk" as const, value })),
                    this.stopped.then(() => ({ kind: "stopped" as const })),
                ])
                candidate.reading = false
                this.clearTimer()
                if (chunk.kind === "stopped" || this.settled) return
                if (chunk.value.done) {
                    candidate.streamDone = true
                    this.checkCompletion()
                    return
                }
                // Backpressure is not a stalled terminal. No settlement timer runs while it is applied.
                await this.onOutput(chunk.value.value)
                if (this.settled) return
                next = reader.next()
            }
        } catch (error) {
            candidate.reading = false
            candidate.failed = true
            Logger.debug(`[TerminalExecution] Could not drain execution output: ${error}`)
            if (candidate === this.active) this.checkCompletion()
        }
    }

    private checkCompletion(): void {
        const active = this.active
        if (this.settled || !active) return
        if (active.ended && (active.streamDone || active.failed)) {
            this.finish({
                disposition: typeof active.exitCode === "number" ? undefined : "unverified",
                outputIncomplete: active.failed || undefined,
            })
        } else if (active.failed || (active.streamDone && !active.ended) || (active.ended && active.reading)) {
            if (this.timer) return
            this.timer = setTimeout(() => {
                this.finish({
                    disposition: active.ended && typeof active.exitCode === "number" ? undefined : "unverified",
                    outputIncomplete: !active.streamDone || undefined,
                })
            }, SETTLEMENT_TIMEOUT_MS)
        }
    }

    private finish(details: TerminalCompletionDetails & { terminalClosed?: boolean }): void {
        if (this.settled) return
        this.settled = true
        Logger.debug(
            `[TerminalExecution] settled ended=${this.active?.ended} drained=${this.active?.streamDone} outcome=${details.disposition ?? "exit"}`,
        )
        this.clearTimer()
        this.stopReading?.()
        this.resolveResult?.({
            exitCode: this.active?.exitCode,
            submitted: this.submitted,
            ended: this.active?.ended ?? false,
            terminalClosed: false,
            ...details,
        })
    }

    private clearTimer(): void {
        if (this.timer) clearTimeout(this.timer)
        this.timer = undefined
    }

    private closeReader(candidate: ExecutionReader): void {
        try {
            void candidate.reader
                ?.return?.()
                .catch((error) => Logger.debug(`[TerminalExecution] Reader cleanup failed: ${error}`))
        } catch (error) {
            Logger.debug(`[TerminalExecution] Reader cleanup failed: ${error}`)
        }
    }
}
