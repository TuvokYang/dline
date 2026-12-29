import { EventEmitter } from "events"
import * as vscode from "vscode"
import {
    isCompilingOutput,
    MAX_FULL_OUTPUT_SIZE,
    MAX_UNRETRIEVED_LINES,
    PROCESS_HOT_TIMEOUT_COMPILING,
    PROCESS_HOT_TIMEOUT_NORMAL,
    TRUNCATE_KEEP_LINES,
} from "@/integrations/terminal/constants"
import type { ITerminalProcess, TerminalCompletionDetails, TerminalProcessEvents } from "@/integrations/terminal/types"
import { Logger } from "@/shared/services/Logger"
import { statusFor } from "./PowerShellStatus"
import { ShellExecution } from "./ShellExecution"
import { waitForShellIntegration } from "./ShellIntegration"

export interface VscodeTerminalPreparation {
    readonly timeoutMs?: number
    /** False means no command was submitted because integration became unavailable. */
    readonly prepare?: (signal: AbortSignal) => Promise<boolean>
    readonly onSubmitted?: () => void
}

/** One user submission, one native execution object, and one completion event. */
export class VscodeTerminalProcess extends EventEmitter<TerminalProcessEvents> implements ITerminalProcess {
    readonly started: Promise<number>
    private resolveStarted?: (startedAt: number) => void
    waitForShellIntegration = true
    isHot = false
    private buffer = ""
    private fullOutput = ""
    private lastRetrievedIndex = 0
    private hotTimer?: NodeJS.Timeout
    private terminal?: vscode.Terminal
    private execution?: ShellExecution
    private readonly preparationAbort = new AbortController()
    private completionEmitted = false
    private failed = false
    private completionVerified = false
    private terminalDisposed = false
    private submitted = false
    private cancelled = false
    private detached = false
    private details: TerminalCompletionDetails = { exitCode: undefined, signal: null }
    private terminationPromise?: Promise<void>
    private outputCapacityGate?: Promise<void>
    private releaseOutputCapacityGate?: () => void

    // Shell-specific setup is bound by the registry, not inferred from output or command text.
    constructor(
        _shellPath = "",
        private readonly preparation: VscodeTerminalPreparation = {},
    ) {
        super()
        this.started = new Promise<number>((resolve) => {
            this.resolveStarted = resolve
        })
    }

    async run(terminal: vscode.Terminal, command: string): Promise<void> {
        // Callers must be able to install completed/continue listeners even on a capability miss.
        await Promise.resolve()
        if (this.completionEmitted || this.failed) return
        this.terminal = terminal
        const closed = vscode.window.onDidCloseTerminal((entry) => {
            if (entry === terminal) this.notifyTerminalClosed()
        })
        try {
            if (terminal.exitStatus !== undefined) {
                this.notifyTerminalClosed()
                return
            }
            const available = await waitForShellIntegration(
                terminal,
                this.preparation.timeoutMs ?? 4_000,
                this.preparationAbort.signal,
            )
            this.waitForShellIntegration = false
            if (this.completionEmitted) return
            if (!available) {
                this.complete({ disposition: "not_started" })
                return
            }
            // No history setting, application script or user command is sent without integration.
            if (this.preparation.prepare && !(await this.preparation.prepare(this.preparationAbort.signal))) {
                this.complete({ disposition: "not_started" })
                return
            }
            if (this.completionEmitted || this.cancelled || this.detached) return
            const status = statusFor(terminal, command)
            this.execution = new ShellExecution(
                terminal,
                async (chunk) => {
                    await this.outputCapacityGate
                    if (!this.completionEmitted) this.recordOutput(chunk)
                },
                () => {
                    this.submitted = true
                    this.preparation.onSubmitted?.()
                    this.resolveStart()
                },
            )
            const result = await this.execution.run(status?.command ?? command, this.preparationAbort.signal)
            if (this.completionEmitted) return
            const details: TerminalCompletionDetails = {
                exitCode: result.exitCode,
                signal: this.cancelled ? "SIGINT" : (result.signal ?? null),
                disposition: result.disposition,
                outputIncomplete: result.outputIncomplete,
            }
            // The numeric-only PowerShell side channel supplements this exact execution's end,
            // never a missing end, a closed terminal, or an unrelated execution.
            if (status && result.ended && !result.terminalClosed && !this.cancelled && !this.detached) {
                const code = await status.read()
                if (this.completionEmitted) return
                if (typeof code === "number") {
                    details.exitCode = code
                    if (!result.outputIncomplete) details.disposition = undefined
                }
            }
            this.terminalDisposed ||= result.terminalClosed
            this.completionVerified =
                typeof details.exitCode === "number" && details.disposition === undefined && !details.outputIncomplete
            this.complete(details)
        } catch (error) {
            if (this.completionEmitted) return
            if (this.cancelled || this.terminalDisposed) {
                this.complete({
                    disposition: "interrupted",
                    signal: this.cancelled ? "SIGINT" : null,
                    outputIncomplete: this.submitted,
                })
            } else if (this.detached) {
                this.complete({ disposition: this.submitted ? "unverified" : "not_started", outputIncomplete: this.submitted })
            } else {
                // A real setup failure is not a capability miss and must reach the caller.
                this.failed = true
                this.resolveStart()
                throw error
            }
        } finally {
            closed.dispose()
            this.waitForShellIntegration = false
            this.clearHotTimer()
            this.resumeOutput()
        }
    }

    observeShellExecution(execution: vscode.TerminalShellExecution): void {
        this.execution?.observeShellExecution(execution)
    }

    acceptCompletionDetails(execution: vscode.TerminalShellExecution, details: TerminalCompletionDetails): boolean {
        return this.execution?.acceptCompletionDetails(execution, details) ?? false
    }

    notifyTerminalClosed(): void {
        if (this.completionEmitted) return
        this.terminalDisposed = true
        this.execution?.notifyTerminalClosed()
        this.preparationAbort.abort(new Error("Terminal closed"))
        this.complete({ disposition: "interrupted", signal: this.cancelled ? "SIGINT" : null, outputIncomplete: this.submitted })
    }

    wasTerminalDisposed(): boolean {
        return this.terminalDisposed
    }

    isCompletionVerified(): boolean {
        return this.completionVerified
    }

    /** Stop automation only. An unverified submission may still be running in the user's terminal. */
    dispose(): void {
        if (this.completionEmitted || this.failed) return
        this.detached = true
        this.execution?.detach()
        this.preparationAbort.abort(new Error("Terminal automation released"))
        this.complete({ disposition: this.submitted ? "unverified" : "not_started", outputIncomplete: this.submitted })
    }

    private resolveStart(): void {
        this.resolveStarted?.(Date.now())
        this.resolveStarted = undefined
    }

    private complete(details: TerminalCompletionDetails): void {
        if (this.completionEmitted) return
        this.completionEmitted = true
        this.details = details
        this.waitForShellIntegration = false
        this.resolveStart()
        this.clearHotTimer()
        this.resumeOutput()
        this.emitRemainingBuffer()
        this.emit("completed", this.getCompletionDetails())
        this.emit("continue")
    }

    private recordOutput(data: string): void {
        if (!data) return
        this.isHot = true
        if (this.hotTimer) clearTimeout(this.hotTimer)
        this.hotTimer = setTimeout(
            () => {
                this.isHot = false
            },
            isCompilingOutput(data) ? PROCESS_HOT_TIMEOUT_COMPILING : PROCESS_HOT_TIMEOUT_NORMAL,
        )
        this.fullOutput += data
        if (this.fullOutput.length > MAX_FULL_OUTPUT_SIZE) {
            this.fullOutput = this.fullOutput.slice(-MAX_FULL_OUTPUT_SIZE / 2)
            this.lastRetrievedIndex = 0
        }
        this.buffer += data
        let end: number
        while ((end = this.buffer.indexOf("\n")) !== -1) {
            const line = this.buffer.slice(0, end).replace(/\r$/, "")
            this.buffer = this.buffer.slice(end + 1)
            this.emit("line", line, "combined")
        }
        this.lastRetrievedIndex = this.fullOutput.length - this.buffer.length
    }

    private emitRemainingBuffer(): void {
        if (!this.buffer) return
        this.emit("line", this.buffer.replace(/\r$/, ""), "combined")
        this.buffer = ""
        this.lastRetrievedIndex = this.fullOutput.length
    }

    private clearHotTimer(): void {
        if (this.hotTimer) clearTimeout(this.hotTimer)
        this.hotTimer = undefined
        this.isHot = false
    }

    pauseOutput(): void {
        if (this.outputCapacityGate || this.completionEmitted) return
        this.outputCapacityGate = new Promise<void>((resolve) => {
            this.releaseOutputCapacityGate = resolve
        })
    }

    resumeOutput(): void {
        this.releaseOutputCapacityGate?.()
        this.outputCapacityGate = undefined
        this.releaseOutputCapacityGate = undefined
    }

    continue(): void {
        this.emitRemainingBuffer()
        this.emit("continue")
    }

    /** Explicit cancellation may close its own terminal after a bounded Ctrl-C grace period. */
    async terminate(): Promise<void> {
        if (this.completionEmitted || this.failed) return
        if (this.terminationPromise) return this.terminationPromise
        if (this.cancelled) return
        this.cancelled = true
        this.resumeOutput()
        if (!this.submitted) {
            // This also cancels an in-progress history/application setup without submitting the user line.
            if (this.terminal && !this.waitForShellIntegration) {
                try {
                    this.terminal.sendText("\u0003", false)
                } catch (error) {
                    Logger.debug(`[TerminalProcess] Could not interrupt shell preparation: ${error}`)
                }
            }
            this.preparationAbort.abort(new Error("Terminal command cancelled"))
            queueMicrotask(() => this.complete({ disposition: "interrupted", signal: "SIGINT" }))
            return
        }
        const terminal = this.terminal!
        this.terminationPromise = new Promise<void>((resolve) => {
            const finish = () => {
                clearTimeout(timer)
                this.off("completed", finish)
                resolve()
            }
            const timer = setTimeout(() => {
                if (!this.completionEmitted) {
                    try {
                        terminal.dispose()
                        this.notifyTerminalClosed()
                    } catch (error) {
                        Logger.debug(`[TerminalProcess] Cancellation cleanup failed: ${error}`)
                        this.execution?.detach()
                        this.complete({ disposition: "interrupted", signal: "SIGINT", outputIncomplete: true })
                    }
                }
            }, 1_000)
            this.once("completed", finish)
            try {
                terminal.sendText("\u0003", false)
            } catch (error) {
                Logger.debug(`[TerminalProcess] Could not send interrupt: ${error}`)
                this.execution?.detach()
                this.complete({ disposition: "interrupted", signal: "SIGINT", outputIncomplete: true })
            }
        })
        return this.terminationPromise
    }

    getUnretrievedOutput(): string {
        const output = this.fullOutput.slice(this.lastRetrievedIndex)
        this.lastRetrievedIndex = this.fullOutput.length
        const lines = output.split("\n")
        if (lines.length <= MAX_UNRETRIEVED_LINES) return output
        const first = lines.slice(0, TRUNCATE_KEEP_LINES)
        const last = lines.slice(-TRUNCATE_KEEP_LINES)
        return [...first, `\n... (${lines.length - first.length - last.length} lines truncated) ...\n`, ...last].join("\n")
    }

    getCompletionDetails(): TerminalCompletionDetails {
        return { ...this.details }
    }

    // Native read() is command-scoped. Do not mistake legitimate trailing %, $, # or > for a prompt.
    removeLastLineArtifacts(output: string): string {
        return output.trimEnd()
    }
}

export type TerminalProcessResultPromise = VscodeTerminalProcess & Promise<void>

// Similar to execa's ResultPromise, this lets us create a mixin of both a TerminalProcess and a Promise: https://github.com/sindresorhus/execa/blob/main/lib/methods/promise.js
export function mergePromise(process: VscodeTerminalProcess, promise: Promise<void>): TerminalProcessResultPromise {
    const nativePromisePrototype = (async () => {})().constructor.prototype
    const descriptors = ["then", "catch", "finally"].map(
        (property) => [property, Reflect.getOwnPropertyDescriptor(nativePromisePrototype, property)] as const,
    )
    for (const [property, descriptor] of descriptors) {
        if (descriptor) {
            const value = descriptor.value.bind(promise)
            Reflect.defineProperty(process, property, { ...descriptor, value })
        }
    }
    return process as TerminalProcessResultPromise
}
