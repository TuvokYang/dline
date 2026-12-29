import { DEFAULT_TERMINAL_EXECUTION_MODE } from "@shared/terminal-settings"
import { fireEvent, render, screen, waitFor } from "@testing-library/react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { PlatformType } from "@/config/platform.config"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import TerminalSettingsSection from "./TerminalSettingsSection"

const mocks = vi.hoisted(() => ({
    state: {} as Record<string, unknown>,
    platform: { type: 0 },
    updateSettings: vi.fn(),
    updateTerminalConnectionTimeout: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({ useExtensionState: () => mocks.state }))
vi.mock("@/context/PlatformContext", () => ({ usePlatform: () => mocks.platform }))
vi.mock("@/services/grpc-client", () => ({
    StateServiceClient: {
        updateSettings: (...args: unknown[]) => mocks.updateSettings(...args),
        updateTerminalConnectionTimeout: (...args: unknown[]) => mocks.updateTerminalConnectionTimeout(...args),
    },
}))

function view(language: "en" | "zh-CN" = "en") {
    return (
        <UiLanguageProvider language={language}>
            <TerminalSettingsSection renderSectionHeader={() => null} />
        </UiLanguageProvider>
    )
}

function executionMode(): HTMLSelectElement {
    return document.querySelector<HTMLSelectElement>("#terminal-execution-mode")!
}

function integrationTimeout(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>("#shell-integration-timeout")!
}

function terminalReuse(): HTMLInputElement {
    return screen.getByRole("checkbox", { name: "Enable aggressive terminal reuse" }) as HTMLInputElement
}

beforeEach(() => {
    mocks.state = {
        shellIntegrationTimeout: 15_000,
        terminalReuseEnabled: false,
        defaultTerminalProfile: "default",
        availableTerminalProfiles: [{ id: "default", name: "Default" }],
        terminalOutputLineLimit: 500,
    }
    mocks.platform.type = PlatformType.VSCODE
    mocks.updateSettings.mockReset().mockResolvedValue({})
    mocks.updateTerminalConnectionTimeout.mockReset().mockResolvedValue({})
})

describe("Terminal settings execution mode", () => {
    it("shows Background Exec first and uses the shared default without saving a choice on mount", () => {
        render(view())

        expect(DEFAULT_TERMINAL_EXECUTION_MODE).toBe("backgroundExec")
        expect(executionMode().value).toBe(DEFAULT_TERMINAL_EXECUTION_MODE)
        expect(Array.from(executionMode().querySelectorAll("vscode-option"), (option) => option.getAttribute("value"))).toEqual([
            "backgroundExec",
            "vscodeTerminal",
        ])
        expect(executionMode().querySelector('[slot="selected-value"]')).toHaveTextContent("Background Exec")
        expect(integrationTimeout().disabled).toBe(true)
        expect(integrationTimeout().value).toBe("15")
        expect(terminalReuse().disabled).toBe(false)
        expect(screen.getByText(/Background Exec does not wait for VS Code shell integration/)).toBeVisible()
        expect(screen.getByText(/Background Exec \(default\).*not foreground\/background command behavior/)).toBeVisible()
        expect(mocks.updateSettings).not.toHaveBeenCalled()
        expect(mocks.updateTerminalConnectionTimeout).not.toHaveBeenCalled()
    })

    it.each(["vscodeTerminal", "backgroundExec"])("preserves a saved %s choice rather than applying the new default", (mode) => {
        mocks.state.vscodeTerminalExecutionMode = mode
        render(view())

        expect(executionMode().value).toBe(mode)
        expect(integrationTimeout().disabled).toBe(mode !== "vscodeTerminal")
        expect(integrationTimeout().value).toBe("15")
        expect(screen.getByRole("checkbox", { name: "Enable aggressive terminal reuse" })).not.toBeChecked()
        expect(mocks.updateSettings).not.toHaveBeenCalled()
    })

    it("saves both switching directions and keeps integration settings when they become inactive", async () => {
        const rendered = render(view())
        const timeout = integrationTimeout()
        const reuse = terminalReuse()

        executionMode().value = "vscodeTerminal"
        fireEvent.change(executionMode())
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenLastCalledWith(
                expect.objectContaining({ vscodeTerminalExecutionMode: "vscodeTerminal" }),
            ),
        )
        mocks.state.vscodeTerminalExecutionMode = "vscodeTerminal"
        rendered.rerender(view())
        expect(executionMode().value).toBe("vscodeTerminal")
        expect(timeout.disabled).toBe(false)
        expect(reuse.disabled).toBe(false)
        expect(timeout.value).toBe("15")
        expect(screen.getByText(/Applies only to VS Code Terminal\. Set how long/)).toBeVisible()

        executionMode().value = "backgroundExec"
        fireEvent.change(executionMode())
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenLastCalledWith(
                expect.objectContaining({ vscodeTerminalExecutionMode: "backgroundExec" }),
            ),
        )
        mocks.state.vscodeTerminalExecutionMode = "backgroundExec"
        rendered.rerender(view())
        expect(executionMode().value).toBe("backgroundExec")
        expect(timeout.disabled).toBe(true)
        expect(reuse.disabled).toBe(false)
        expect(timeout.value).toBe("15")
        expect(reuse).not.toBeChecked()
        expect(mocks.updateSettings.mock.calls.map(([request]) => request.vscodeTerminalExecutionMode)).toEqual([
            "vscodeTerminal",
            "backgroundExec",
        ])
        expect(mocks.updateTerminalConnectionTimeout).not.toHaveBeenCalled()
    })

    it("switches English and Chinese labels and mode help without remounting or writing settings", () => {
        const rendered = render(view())
        const dropdown = executionMode()
        const timeout = integrationTimeout()

        rendered.rerender(view("zh-CN"))
        expect(executionMode()).toBe(dropdown)
        expect(dropdown.querySelector('[slot="selected-value"]')).toHaveTextContent("后台执行")
        expect(screen.getByRole("option", { name: "后台执行" })).toBeVisible()
        expect(screen.getByText(/后台执行（默认）无需 VS Code Shell 集成/)).toBeVisible()
        expect(screen.getByText(/后台执行不等待 VS Code Shell 集成/)).toBeVisible()
        expect(screen.getByRole("checkbox")).toHaveAccessibleDescription(/同一任务.*待命进程.*手动关闭/)
        expect(timeout).toHaveAttribute("aria-label", "Shell 集成超时（秒）")
        expect(timeout.value).toBe("15")

        mocks.state.vscodeTerminalExecutionMode = "vscodeTerminal"
        rendered.rerender(view("zh-CN"))
        expect(dropdown.querySelector('[slot="selected-value"]')).toHaveTextContent("VS Code 终端")
        expect(screen.getByText(/仅适用于 VS Code 终端。设置 Dline/)).toBeVisible()
        expect(timeout.disabled).toBe(false)

        rendered.rerender(view("en"))
        expect(executionMode()).toBe(dropdown)
        expect(dropdown.querySelector('[slot="selected-value"]')).toHaveTextContent("VS Code Terminal")
        expect(screen.getByRole("option", { name: "VS Code Terminal" })).toBeVisible()
        expect(timeout).toHaveAttribute("aria-label", "Shell integration timeout (seconds)")
        expect(screen.getByText(/Applies only to VS Code Terminal\. Set how long/)).toBeVisible()
        expect(mocks.updateSettings).not.toHaveBeenCalled()
        expect(mocks.updateTerminalConnectionTimeout).not.toHaveBeenCalled()
    })

    it("keeps terminal reuse configurable in Background Exec", async () => {
        render(view())
        expect(executionMode().value).toBe("backgroundExec")
        expect(terminalReuse().disabled).toBe(false)
        expect(terminalReuse()).toHaveAccessibleDescription(/within a task.*standby processes.*Background Exec.*until you close/)

        terminalReuse().checked = true
        fireEvent.change(terminalReuse())
        await waitFor(() =>
            expect(mocks.updateSettings).toHaveBeenCalledWith(expect.objectContaining({ terminalReuseEnabled: true })),
        )
        expect(mocks.updateTerminalConnectionTimeout).not.toHaveBeenCalled()
    })

    it("disables the VS Code-only integration wait but retains shared terminal reuse on standalone", () => {
        mocks.platform.type = PlatformType.STANDALONE
        mocks.state.vscodeTerminalExecutionMode = "vscodeTerminal"
        render(view())

        expect(document.querySelector("#terminal-execution-mode")).toBeNull()
        expect(integrationTimeout().disabled).toBe(true)
        expect(terminalReuse().disabled).toBe(false)
        expect(screen.getByText(/Background Exec does not wait for VS Code shell integration/)).toBeVisible()
        expect(mocks.updateSettings).not.toHaveBeenCalled()
    })
})
