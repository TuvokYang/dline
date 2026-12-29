import * as vscode from "vscode"
import { historySetup } from "@/integrations/terminal/shell-history"
import { terminalName } from "@/integrations/terminal/terminal-name"
import type { TerminalAcquisitionSource, TerminalLaunchConfiguration } from "@/integrations/terminal/types"
import { ExtensionRegistryInfo } from "@/registry"
import { powerShellStatus } from "./PowerShellStatus"

export interface TerminalInfo {
    readonly taskId?: string
    terminal: vscode.Terminal
    busy: boolean
    lastCommand: string
    id: number
    shellPath?: string
    configurationId?: string
    lastActive: number
    pendingCwdChange?: string
    pendingHistorySetup?: string
    pendingInitialization?: TerminalLaunchConfiguration
    /** Retained for inspection, but never leased or reused by automation again. */
    automationRetired?: boolean
    /** Exclusive owner of a currently pending/running command, including preparation. */
    executionOwner?: symbol
    /** Once the shell has run a command its scrollback belongs to the user, not the pool. */
    commandOwner?: symbol
    cwdResolved?: {
        resolve: () => void
        reject: (error: Error) => void
    }
    /**
     * Where this terminal came from, as a bounded telemetry dimension. Mirrors
     * the host-neutral contract so one acquisition metric stays readable across
     * hosts. Set by the manager when it hands the terminal out.
     */
    acquisitionSource?: TerminalAcquisitionSource
}

/** A lease or shell startup alone does not make an unused terminal user-owned. */
export function hasTerminalHistory(info: TerminalInfo): boolean {
    return info.commandOwner !== undefined || info.terminal.state?.isInteractedWith === true
}

/** Live native tabs remain addressable by the original activity after leaving the automation pool. */
export class TerminalRegistry {
    private static terminals: TerminalInfo[] = []
    private static closeSubscription?: vscode.Disposable
    private static nextTerminalId = 1

    static createTerminal(
        cwd?: string | vscode.Uri | undefined,
        shellPath?: string,
        launchConfiguration?: TerminalLaunchConfiguration,
        taskId?: string,
    ): TerminalInfo {
        const initialization = launchConfiguration?.createInitialization?.()
        if (initialization) {
            launchConfiguration = {
                ...launchConfiguration,
                createInitialization: undefined,
                initializationCommand: initialization.command ?? launchConfiguration?.initializationCommand,
                initializationDiagnosticsPath:
                    initialization.diagnosticsPath ?? launchConfiguration?.initializationDiagnosticsPath,
            }
        }
        const shell = shellPath ?? vscode.env.shell ?? ""
        const history = historySetup(shell, launchConfiguration?.environment?.WSLENV)
        const status = powerShellStatus(shell)
        // Leave the tab in the terminal list. Only an explicit reveal calls show().
        const terminalOptions: vscode.TerminalOptions = {
            cwd,
            name: terminalName(taskId),
            iconPath: new vscode.ThemeIcon(ExtensionRegistryInfo.productIconId),
            env: {
                ...launchConfiguration?.environment,
                ...history.environment,
                ...status?.environment,
                DLINE_ACTIVE: "true",
            },
        }

        // If a specific shell path is provided, use it
        if (shellPath) {
            terminalOptions.shellPath = shellPath
        }

        const terminal = vscode.window.createTerminal(terminalOptions)
        status?.bind(terminal)
        TerminalRegistry.nextTerminalId++
        const newInfo: TerminalInfo = {
            taskId,
            terminal,
            busy: false,
            lastCommand: "",
            id: TerminalRegistry.nextTerminalId,
            shellPath,
            pendingHistorySetup: [history.interactiveCommand, status?.setup].filter(Boolean).join("; ") || undefined,
            pendingInitialization: launchConfiguration?.initializationCommand ? launchConfiguration : undefined,
            configurationId: launchConfiguration?.configurationId,
            lastActive: Date.now(),
        }
        TerminalRegistry.closeSubscription ??= vscode.window.onDidCloseTerminal((closed) => {
            const entry = TerminalRegistry.terminals.find((info) => info.terminal === closed)
            if (entry) TerminalRegistry.removeTerminal(entry.id)
        })
        TerminalRegistry.terminals.push(newInfo)
        return newInfo
    }

    static getTerminal(id: number): TerminalInfo | undefined {
        const terminalInfo = TerminalRegistry.terminals.find((t) => t.id === id)
        if (terminalInfo && TerminalRegistry.isTerminalClosed(terminalInfo.terminal)) {
            TerminalRegistry.removeTerminal(id)
            return undefined
        }
        return terminalInfo
    }

    static updateTerminal(id: number, updates: Partial<TerminalInfo>) {
        const terminal = TerminalRegistry.getTerminal(id)
        if (terminal) {
            Object.assign(terminal, updates)
        }
    }

    static removeTerminal(id: number) {
        TerminalRegistry.terminals = TerminalRegistry.terminals.filter((t) => t.id !== id)
        if (TerminalRegistry.terminals.length === 0) {
            TerminalRegistry.closeSubscription?.dispose()
            TerminalRegistry.closeSubscription = undefined
        }
    }

    static getAllTerminals(): TerminalInfo[] {
        TerminalRegistry.terminals = TerminalRegistry.terminals.filter((t) => !TerminalRegistry.isTerminalClosed(t.terminal))
        return TerminalRegistry.terminals
    }

    // The exit status of the terminal will be undefined while the terminal is active. (This value is set when onDidCloseTerminal is fired.)
    private static isTerminalClosed(terminal: vscode.Terminal): boolean {
        return terminal.exitStatus !== undefined
    }
}
