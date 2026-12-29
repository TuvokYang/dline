import type { StateManager } from "@core/storage/StateManager"
import { GLOBAL_STATE_DEFAULTS, getDefaultValue } from "@shared/storage/state-keys"
import { DEFAULT_TERMINAL_EXECUTION_MODE } from "@shared/terminal-settings"
import { describe, expect, it, vi } from "vitest"
import { createGlobalConfigurationSnapshot } from "./GlobalConfiguration"

function stateManager(executionMode?: "vscodeTerminal" | "backgroundExec") {
    const globalState = { vscodeTerminalExecutionMode: executionMode, terminalReuseEnabled: false }
    const settings = { shellIntegrationTimeout: 15_000, terminalOutputLineLimit: 900, defaultTerminalProfile: "cmd" }
    return {
        manager: {
            getGlobalStateKey: vi.fn((key: keyof typeof globalState) => globalState[key]),
            getGlobalSettingsKey: vi.fn((key: keyof typeof settings) => settings[key]),
        } as unknown as StateManager,
        setExecutionMode: (mode: "vscodeTerminal" | "backgroundExec") => {
            globalState.vscodeTerminalExecutionMode = mode
        },
    }
}

describe("Global terminal configuration defaults", () => {
    it("declares Background Exec once for missing persistent state and configuration snapshots", () => {
        expect(DEFAULT_TERMINAL_EXECUTION_MODE).toBe("backgroundExec")
        expect(GLOBAL_STATE_DEFAULTS.vscodeTerminalExecutionMode).toBe(DEFAULT_TERMINAL_EXECUTION_MODE)
        expect(getDefaultValue("vscodeTerminalExecutionMode")).toBe(DEFAULT_TERMINAL_EXECUTION_MODE)
        expect(createGlobalConfigurationSnapshot(stateManager().manager).executionMode).toBe(DEFAULT_TERMINAL_EXECUTION_MODE)
    })

    it.each(["vscodeTerminal", "backgroundExec"] as const)("keeps the explicitly saved %s mode", (mode) => {
        const snapshot = createGlobalConfigurationSnapshot(stateManager(mode).manager)
        expect(snapshot.executionMode).toBe(mode)
        expect(snapshot.terminal).toEqual({
            shellIntegrationTimeout: 15_000,
            terminalReuseEnabled: false,
            terminalOutputLineLimit: 900,
            defaultTerminalProfile: "cmd",
        })
        expect(Object.isFrozen(snapshot)).toBe(true)
        expect(Object.isFrozen(snapshot.terminal)).toBe(true)
    })

    it("reads both switching directions from the latest cache without changing other terminal settings", () => {
        const { manager: state, setExecutionMode } = stateManager("backgroundExec")
        const original = createGlobalConfigurationSnapshot(state)
        setExecutionMode("vscodeTerminal")
        const vscode = createGlobalConfigurationSnapshot(state)
        setExecutionMode("backgroundExec")
        const background = createGlobalConfigurationSnapshot(state)

        expect([original.executionMode, vscode.executionMode, background.executionMode]).toEqual([
            "backgroundExec",
            "vscodeTerminal",
            "backgroundExec",
        ])
        expect(vscode.terminal).toEqual(original.terminal)
        expect(background.terminal).toEqual(original.terminal)
    })
})
