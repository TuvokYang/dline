import * as vscode from "vscode"
import type { TerminalLaunchConfiguration } from "@/integrations/terminal/types"
import { recordPerfPhase } from "@/services/telemetry/instrumentation/duration-recorder"
import { PerfDomain } from "@/services/telemetry/instrumentation/perf-domains"
import { Logger } from "@/shared/services/Logger"
import { waitForShellIntegration } from "./ShellIntegration"
import { prepareTerminalCwd } from "./ShellSetup"
import { prepareTerminal } from "./VscodeTerminalHistory"
import type { VscodeTerminalPoolPreparation, VscodeTerminalPoolRuntime } from "./VscodeTerminalPool"
import { type TerminalInfo, TerminalRegistry } from "./VscodeTerminalRegistry"

const DEFAULT_MINIMUM_WARM_SHELL_INTEGRATION_TIMEOUT_MS = 60_000

export class DefaultVscodeTerminalPoolRuntime implements VscodeTerminalPoolRuntime {
    constructor(
        private shellIntegrationTimeout = 4_000,
        private readonly minimumWarmShellIntegrationTimeout = DEFAULT_MINIMUM_WARM_SHELL_INTEGRATION_TIMEOUT_MS,
    ) {}

    setShellIntegrationTimeout(timeoutMs: number): void {
        this.shellIntegrationTimeout = timeoutMs
    }

    createTerminal(
        cwd: string,
        shellPath: string | undefined,
        launchConfiguration: TerminalLaunchConfiguration | undefined,
        taskId?: string,
    ): TerminalInfo {
        return TerminalRegistry.createTerminal(cwd, shellPath, launchConfiguration, taskId)
    }

    async prepareTerminal(
        terminal: TerminalInfo,
        _preparation: VscodeTerminalPoolPreparation,
        _configuration: TerminalLaunchConfiguration,
        signal?: AbortSignal,
        activation: "standby" | "on_demand" = "standby",
    ): Promise<void> {
        // For a real request the command owns the only activation wait, on the original terminal.
        // A speculative spare, in contrast, must be fully activated before entering the ready pool.
        if (activation === "on_demand") return
        const startedAt = performance.now()
        const timeoutMs = Math.max(this.shellIntegrationTimeout, this.minimumWarmShellIntegrationTimeout)
        const available = await waitForShellIntegration(terminal.terminal, timeoutMs, signal)
        if (!available) throw new Error("Shell integration unavailable during terminal activation")
        recordPerfPhase(PerfDomain.TerminalPool, "warm_shell_integration_ready", performance.now() - startedAt, {
            terminalId: terminal.id,
            preparation: "warm",
        })
        Logger.debug(`[TerminalPool] Shell integration ready for terminal ${terminal.id}`)
    }

    async initializeTerminal(
        terminal: TerminalInfo,
        configuration: TerminalLaunchConfiguration,
        signal?: AbortSignal,
    ): Promise<void> {
        // A capability miss leaves initialization pending for runCommand; actual failures propagate.
        await prepareTerminal(terminal, configuration, signal)
    }

    async prepareCwd(terminal: TerminalInfo, cwd: string, signal?: AbortSignal): Promise<void> {
        terminal.pendingCwdChange = cwd
        if (await prepareTerminalCwd(terminal, cwd, signal)) terminal.pendingCwdChange = undefined
    }

    disposeTerminal(terminal: TerminalInfo): void {
        terminal.terminal.dispose()
        TerminalRegistry.removeTerminal(terminal.id)
    }

    isTerminalClosed(terminal: TerminalInfo): boolean {
        return terminal.terminal.exitStatus !== undefined
    }

    onDidCloseTerminal(listener: (terminal: TerminalInfo["terminal"]) => void): vscode.Disposable {
        return vscode.window.onDidCloseTerminal(listener)
    }
}
