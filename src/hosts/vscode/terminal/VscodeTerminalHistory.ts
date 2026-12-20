import { Logger } from "@/shared/services/Logger"
import { prepareBash } from "./BashSession"
import { preparePowerShell } from "./PowerShellStatus"
import type { TerminalInfo } from "./VscodeTerminalRegistry"

// Some hosts never close the integration stream. A best-effort session setting
// must not leave a warm slot or a command waiting for an unbounded time.
const HISTORY_TIMEOUT_MS = 2_000

export async function prepareHistory(info: TerminalInfo): Promise<void> {
    const command = info.pendingHistorySetup
    if (!command) return
    info.pendingHistorySetup = undefined
    const { terminal } = info
    if (terminal.shellIntegration?.executeCommand) {
        const initialization =
            preparePowerShell(terminal, command, HISTORY_TIMEOUT_MS) ?? prepareBash(terminal, command, HISTORY_TIMEOUT_MS)
        if (initialization) return initialization
    }
    try {
        if (!terminal.shellIntegration?.executeCommand) {
            terminal.sendText(command, true)
            return
        }
        const stream = terminal.shellIntegration.executeCommand(command).read()
        await drainSetup(stream)
    } catch {
        Logger.warn(`[TerminalHistory] Could not confirm shell history setup for terminal ${info.id}`)
    }
}

async function drainSetup(stream: AsyncIterable<string>): Promise<void> {
    const reader = stream[Symbol.asyncIterator]()
    let timer: NodeJS.Timeout | undefined
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error("Shell history setup timed out")), HISTORY_TIMEOUT_MS)
    })
    try {
        while (!(await Promise.race([reader.next(), timeout])).done) {
            // This is internal output, not part of the next command's result.
        }
    } finally {
        clearTimeout(timer)
        void reader.return?.().catch(() => Logger.debug("[TerminalHistory] Setup stream already closed"))
    }
}
