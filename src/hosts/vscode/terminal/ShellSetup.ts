import { unlink } from "node:fs/promises"
import pWaitFor from "p-wait-for"
import { type Terminal, type Window, window } from "vscode"

/** A fresh terminal runs only setup before the first lease. Its private file proves installation;
 * the matching terminal's end event confirms the host has advanced past the setup stream.
 * The host may not report the entire setup line. Neither signal authorizes user command output.
 */
export async function runShellSetup(terminal: Terminal, command: string, path: string, timeout: number): Promise<void> {
    let ended = false
    const subscription = (window as Window).onDidEndTerminalShellExecution?.((event) => {
        if (event.terminal === terminal) ended = true
    })
    try {
        terminal.sendText(command, true)
        await pWaitFor(
            () => {
                if (terminal.exitStatus) throw new Error("Shell closed during initialization")
                return (!subscription || ended) && consumeProof(path)
            },
            { interval: 25, timeout },
        )
    } finally {
        subscription?.dispose()
    }
}

export async function consumeProof(path: string): Promise<boolean> {
    try {
        await unlink(path)
        return true
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        return false
    }
}
