import * as vscode from "vscode"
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
