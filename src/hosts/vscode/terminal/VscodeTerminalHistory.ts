import { logShellEnvironmentDiagnostics } from "@/integrations/terminal/shell-environment"
import type { TerminalLaunchConfiguration } from "@/integrations/terminal/types"
import { preparePowerShell } from "./PowerShellStatus"
import { runShellSetup, sendShellSetup } from "./ShellSetup"
import type { TerminalInfo } from "./VscodeTerminalRegistry"

const HISTORY_TIMEOUT_MS = 2_000
const INITIALIZATION_TIMEOUT_MS = 60_000

/** A capability miss leaves setup pending. A submitted, unverified setup is never replayed. */
export async function prepareHistory(info: TerminalInfo, signal?: AbortSignal): Promise<boolean> {
    signal?.throwIfAborted()
    if (!info.terminal.shellIntegration?.executeCommand) return false
    const command = info.pendingHistorySetup
    if (!command) return true
    info.pendingHistorySetup = undefined
    try {
        const completed = await (preparePowerShell(info.terminal, command, HISTORY_TIMEOUT_MS, signal) ??
            sendShellSetup(info.terminal, command, HISTORY_TIMEOUT_MS, signal))
        if (!completed) info.pendingHistorySetup = command
        return completed
    } catch (error) {
        info.automationRetired = true
        throw error
    }
}

/** Shared by cold command preparation and the first warm lease. Failures must reach acquisition/execution. */
export async function prepareTerminal(
    info: TerminalInfo,
    configuration: TerminalLaunchConfiguration | undefined = info.pendingInitialization,
    signal?: AbortSignal,
): Promise<boolean> {
    if (info.automationRetired) throw new Error("Terminal is no longer available for automation")
    if (!(await prepareHistory(info, signal))) return false
    signal?.throwIfAborted()
    if (!info.terminal.shellIntegration?.executeCommand) return false
    if (!configuration?.initializationCommand) return true
    info.pendingInitialization = undefined
    try {
        const completed = await runShellSetup(
            info.terminal,
            configuration.initializationCommand,
            INITIALIZATION_TIMEOUT_MS,
            signal,
        )
        if (!completed) info.pendingInitialization = configuration
        return completed
    } catch (error) {
        info.automationRetired = true
        throw error
    } finally {
        if (configuration.initializationDiagnosticsPath) {
            await logShellEnvironmentDiagnostics(configuration.initializationDiagnosticsPath)
        }
    }
}
