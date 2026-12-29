import * as vscode from "vscode"
import { arePathsEqual } from "@/utils/path"

// The configured activation window starts when the shell exists, not when the editor queues a PTY.
const SHELL_START_TIMEOUT_MS = 10_000

/** Subscribe before checking: shell integration may become ready during listener registration. */
export function waitForShellIntegration(terminal: vscode.Terminal, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    return waitForTerminalCondition(
        terminal,
        () => typeof terminal.shellIntegration?.executeCommand === "function",
        timeoutMs,
        signal,
        terminal.processId,
    )
}

export function waitForTerminalCwd(
    terminal: vscode.Terminal,
    cwd: string,
    timeoutMs: number,
    signal?: AbortSignal,
): Promise<boolean> {
    const expected = vscode.Uri.file(cwd).fsPath
    return waitForTerminalCondition(
        terminal,
        () => {
            const current = terminal.shellIntegration?.cwd?.fsPath
            return current !== undefined && arePathsEqual(current, expected)
        },
        timeoutMs,
        signal,
    )
}

function waitForTerminalCondition(
    terminal: vscode.Terminal,
    ready: () => boolean,
    timeoutMs: number,
    signal?: AbortSignal,
    started?: PromiseLike<number | undefined>,
): Promise<boolean> {
    return new Promise((resolve, reject) => {
        const subscriptions: vscode.Disposable[] = []
        let timer: NodeJS.Timeout | undefined
        let settled = false
        const finish = (available: boolean, error?: unknown) => {
            if (settled) return
            settled = true
            if (timer) clearTimeout(timer)
            signal?.removeEventListener("abort", abort)
            for (const subscription of subscriptions) subscription.dispose()
            if (error !== undefined) reject(error)
            else resolve(available)
        }
        const abort = () => finish(false, signal?.reason ?? new Error("Terminal preparation cancelled"))
        const check = () => {
            if (terminal.exitStatus !== undefined) finish(false)
            else if (ready()) finish(true)
        }
        // Keep old hosts a safe, non-executing capability miss rather than using sendText.
        const integration = vscode.window.onDidChangeTerminalShellIntegration?.((event) => {
            if (event.terminal === terminal) check()
        })
        if (integration) subscriptions.push(integration)
        const state = vscode.window.onDidChangeTerminalState?.((changed) => {
            if (changed === terminal) check()
        })
        if (state) subscriptions.push(state)
        subscriptions.push(
            vscode.window.onDidCloseTerminal((closed) => {
                if (closed === terminal) finish(false)
            }),
        )
        signal?.addEventListener("abort", abort, { once: true })
        if (signal?.aborted) abort()
        else check()
        const startDeadline = () => {
            if (settled) return
            clearTimeout(timer)
            check()
            if (!settled) timer = setTimeout(() => finish(false), Math.max(0, timeoutMs))
        }
        if (!settled && started) {
            timer = setTimeout(() => finish(false), SHELL_START_TIMEOUT_MS)
            void started.then(startDeadline, (error) => finish(false, error))
        } else if (!settled) startDeadline()
    })
}
