import * as vscode from "vscode"
import { Logger } from "@/shared/services/Logger"
import { ShellExecution } from "./ShellExecution"
import { waitForTerminalCwd } from "./ShellIntegration"
import type { TerminalInfo } from "./VscodeTerminalRegistry"

/** Initialization uses the same native ownership and drain boundary as user submissions. */
export async function runShellSetup(
    terminal: vscode.Terminal,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<boolean> {
    signal?.throwIfAborted()
    const controller = new AbortController()
    const abort = () => controller.abort(signal?.reason ?? new Error("Shell initialization cancelled"))
    signal?.addEventListener("abort", abort, { once: true })
    const timer = setTimeout(() => controller.abort(new Error("Shell initialization timed out")), timeoutMs)
    try {
        if (signal?.aborted) abort()
        const result = await new ShellExecution(terminal).run(command, controller.signal)
        signal?.throwIfAborted()
        if (controller.signal.aborted) throw controller.signal.reason
        if (result.disposition === "not_started") return false
        if (result.disposition || result.outputIncomplete || result.exitCode !== 0) {
            throw new Error(
                result.terminalClosed
                    ? "Terminal closed during initialization"
                    : "Shell initialization did not complete successfully",
            )
        }
        return true
    } finally {
        clearTimeout(timer)
        signal?.removeEventListener("abort", abort)
    }
}

/**
 * A freshly started POSIX shell may publish shell integration before executeCommand accepts
 * its first line. Only fixed, non-user setup is written directly. The terminal's native end
 * event must confirm the shell advanced past it; a submitted line is never replayed.
 */
export function sendShellSetup(
    terminal: vscode.Terminal,
    command: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<boolean> {
    signal?.throwIfAborted()
    if (!terminal.shellIntegration?.executeCommand) return Promise.resolve(false)
    return new Promise<boolean>((resolve, reject) => {
        let settled = false
        const finish = (error?: unknown) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            signal?.removeEventListener("abort", abort)
            closed.dispose()
            ended.dispose()
            if (error !== undefined) reject(error)
            else resolve(true)
        }
        const abort = () => finish(signal?.reason ?? new Error("Shell initialization cancelled"))
        const closed = vscode.window.onDidCloseTerminal((entry) => {
            if (entry === terminal) finish(new Error("Terminal closed during initialization"))
        })
        const ended = vscode.window.onDidEndTerminalShellExecution((event) => {
            if (event.terminal !== terminal) return
            Logger.debug(`[TerminalExecution] setup ended code=${event.exitCode}`)
            if (event.exitCode === 0) finish()
            else finish(new Error("Shell initialization did not complete successfully"))
        })
        const timer = setTimeout(() => finish(new Error("Shell initialization timed out")), timeoutMs)
        signal?.addEventListener("abort", abort, { once: true })
        if (signal?.aborted) {
            abort()
            return
        }
        try {
            terminal.sendText(command, true)
        } catch (error) {
            finish(error instanceof Error ? error : new Error("Shell setup could not be sent"))
        }
    })
}

export async function prepareTerminalCwd(info: TerminalInfo, cwd: string, signal?: AbortSignal): Promise<boolean> {
    const shell = info.shellPath ?? vscode.env.shell
    const command = /(?:^|[\\/])(?:powershell|pwsh)(?:\.exe)?$/i.test(shell)
        ? `Set-Location -LiteralPath '${cwd.replaceAll("'", "''")}'`
        : /(?:^|[\\/])cmd(?:\.exe)?$/i.test(shell)
          ? `cd /d "${cwd.replaceAll('"', '""')}"`
          : `cd '${cwd.replaceAll("'", "'\\''")}'`
    try {
        if (!(await runShellSetup(info.terminal, command, 10_000, signal))) return false
        if (!(await waitForTerminalCwd(info.terminal, cwd, 1_500, signal))) {
            throw new Error("Terminal working directory change could not be confirmed")
        }
        return true
    } catch (error) {
        info.automationRetired = true
        throw error
    }
}
