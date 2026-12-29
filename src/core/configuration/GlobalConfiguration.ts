import type { StateManager } from "@core/storage/StateManager"
import type { TerminalManagerConfiguration } from "@integrations/terminal"
import { DEFAULT_TERMINAL_EXECUTION_MODE } from "@shared/terminal-settings"

export interface GlobalConfigurationSnapshot {
    readonly terminal: TerminalManagerConfiguration
    readonly executionMode: "vscodeTerminal" | "backgroundExec"
}

/** Capture one immutable global configuration snapshot from the in-memory settings cache. */
export function createGlobalConfigurationSnapshot(stateManager: StateManager): GlobalConfigurationSnapshot {
    return Object.freeze({
        executionMode: stateManager.getGlobalStateKey("vscodeTerminalExecutionMode") ?? DEFAULT_TERMINAL_EXECUTION_MODE,
        terminal: Object.freeze({
            shellIntegrationTimeout: stateManager.getGlobalSettingsKey("shellIntegrationTimeout") ?? 4000,
            terminalReuseEnabled: stateManager.getGlobalStateKey("terminalReuseEnabled") ?? true,
            terminalOutputLineLimit: stateManager.getGlobalSettingsKey("terminalOutputLineLimit") ?? 500,
            defaultTerminalProfile: stateManager.getGlobalSettingsKey("defaultTerminalProfile") ?? "default",
        }),
    })
}
