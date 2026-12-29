import { mkdir, readFile, rm, writeFile } from "node:fs/promises"
import path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { expectComposerText } from "@e2e/utils/composer"
import { type FolderHost, folderE2e } from "@e2e/utils/folder-host"
import { type FunctionalStep, functionalJourney } from "@e2e/utils/functional-steps"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { quitElectronHost } from "@e2e/utils/host-lifecycle"
import { captureRegion } from "@e2e/utils/region-screenshot"
import { snapshotTaskIds, waitForNewTaskId, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { startSettingControlStabilityObserver, stopSettingControlStabilityObserver } from "@e2e/utils/ui-stability"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"
import { DEFAULT_TERMINAL_COMMAND_HANDOFF_SECONDS, DEFAULT_TERMINAL_EXECUTION_MODE } from "@shared/terminal-settings"
import { checkAcceptedFeedback } from "./shortcut-feedback"

interface StoredSettings {
    chatInputSendShortcut?: string
    defaultTerminalProfile?: string
    shellIntegrationTimeout?: number
    terminalCommandHandoffSeconds?: number
    terminalCommandTimeoutSeconds?: number
    terminalOutputLineLimit?: number
}

interface StoredGlobalState {
    vscodeTerminalExecutionMode?: string
}

async function readSettings(dlineDir: string): Promise<StoredSettings> {
    return JSON.parse(await readFile(path.join(dlineDir, "data", "settings", "settings.json"), "utf8"))
}

async function readGlobalState(dlineDir: string): Promise<StoredGlobalState> {
    return JSON.parse(await readFile(path.join(dlineDir, "data", "globalState.json"), "utf8"))
}

function shellTimeoutField(sidebar: Frame): Locator {
    return sidebar.getByText("Shell integration timeout (seconds)", { exact: true }).locator("..").locator("vscode-text-field")
}

async function setShellIntegrationTimeout(sidebar: Frame, seconds: string): Promise<void> {
    const input = shellTimeoutField(sidebar).locator("input")
    await input.fill(seconds)
    await expect(input).toHaveValue(seconds)
    await input.blur()
}

interface ShellEnvironmentFixture {
    postMarkerPath: string
    startupScripts: string[]
}

/**
 * The fixture's third startup script does not exist, and the terminal executor reports it.
 *
 * Both project-environment scenarios configure that same fixture, so they share the one
 * allowance instead of hiding a second, unrelated internal error.
 */
const SHELL_STARTUP_FAILURE_ALLOWANCE = [/\[ShellEnvironment\] startupScripts\[2\] failed/]

async function createShellEnvironmentFixture(workspaceDir: string, scope: string): Promise<ShellEnvironmentFixture> {
    const agentsDirectory = path.join(workspaceDir, ".agents")
    await mkdir(agentsDirectory, { recursive: true })
    const powershellScriptName = `startup-${scope}.ps1`
    const batchScriptName = `vcvars64-${scope}.bat`
    const missingScriptName = `missing-${scope}.ps1`
    await writeFile(
        path.join(agentsDirectory, powershellScriptName),
        `$env:DLINE_E2E_STARTUP = '${scope}-startup'
Write-Output 'HIDDEN_STARTUP_OUTPUT'
`,
        "utf8",
    )
    await writeFile(
        path.join(agentsDirectory, batchScriptName),
        `@set DLINE_E2E_BATCH=${scope}-batch\r\n@echo HIDDEN_BATCH_OUTPUT\r\n`,
        "utf8",
    )
    return {
        postMarkerPath: path.join(agentsDirectory, `post-${scope}.txt`),
        startupScripts: [`.agents\\${powershellScriptName}`, `.agents\\${batchScriptName}`, `.agents\\${missingScriptName}`],
    }
}

async function configureShellEnvironmentFromChat(
    sidebar: Frame,
    workspaceDir: string,
    scope: string,
    fixture: ShellEnvironmentFixture,
): Promise<void> {
    // The editor loads the workspace config into its form, so a config left behind by an
    // earlier scenario would satisfy the "postCommand:" poll before this scenario edited
    // anything and would make the save race against that stale content. Start without one.
    const configPath = path.join(workspaceDir, ".agents", "bashrc.yml")
    await rm(configPath, { force: true })

    await sidebar.getByRole("button", { name: "Show Dline Rules & Workflows", exact: true }).first().click()
    await sidebar.getByRole("button", { name: "Environments", exact: true }).click()
    await expect(sidebar.getByTestId("shell-environment-panel")).toBeVisible()
    await expect
        .poll(async () => (await sidebar.getByLabel("Workspace").inputValue()).toLowerCase())
        .toBe(workspaceDir.toLowerCase())
    await sidebar.getByLabel("Terminal Profile").selectOption("powershell-legacy")
    await sidebar.getByRole("tab", { name: "Environment", exact: true }).click()
    await sidebar.getByRole("button", { name: "Add variable" }).click()
    await sidebar.getByLabel("Environment name 1").fill("DLINE_E2E_CONFIG")
    await sidebar.getByLabel("Environment value 1").fill(`${scope}-config`)

    await sidebar.getByRole("tab", { name: "Startup Scripts" }).click()
    for (const [index, startupScript] of fixture.startupScripts.entries()) {
        await sidebar.getByRole("button", { name: "Add startup script" }).click()
        await sidebar.getByRole("textbox", { name: `Startup script ${index + 1}` }).fill(startupScript)
    }

    await sidebar.getByRole("tab", { name: "Commands" }).click()
    await sidebar.getByRole("button", { name: "Add pre command" }).click()
    await sidebar
        .getByRole("textbox", { name: "Pre command 1" })
        .fill(`$env:DLINE_E2E_PRE = '${scope}-pre'; Write-Output 'HIDDEN_PRE_OUTPUT'`)
    await sidebar.getByRole("button", { name: "Add post command" }).click()
    await sidebar
        .getByRole("textbox", { name: "Post command 1" })
        .fill(
            `Set-Content -LiteralPath '${workspaceDir.replaceAll("'", "''")}\\.agents\\post-${scope}.txt' -Value 'post-ran'; Write-Output 'HIDDEN_POST_OUTPUT'`,
        )

    await expect.poll(async () => await readFile(configPath, "utf8").catch(() => "")).toContain("postCommand:")
    const config = await readFile(configPath, "utf8")
    expect(config).toContain("startupScripts:")
    expect(config).toContain("preCommands:")
    expect(config).toContain("postCommand:")
    await sidebar.getByRole("button", { name: "Hide Dline Rules & Workflows", exact: true }).first().click()
}

async function openSettings(page: Page, sidebar: Frame): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    // The settings view can take several seconds to appear when the previous test left
    // the extension host busy, so allow a generous timeout here.
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
}

async function setDropdownValue(sidebar: Frame, dropdown: Locator, value: string, label: string): Promise<void> {
    await dropdown.evaluate((element) => {
        const target = element as HTMLElement & { __e2eChangeValues?: string[] }
        target.__e2eChangeValues = []
        target.addEventListener("change", () => {
            target.__e2eChangeValues?.push((target as unknown as HTMLSelectElement).value)
        })
    })
    await dropdown.click()
    await sidebar.getByRole("option", { name: label, exact: true }).click()
    await expect.poll(() => dropdown.evaluate((element) => (element as HTMLSelectElement).value)).toBe(value)
    await expect
        .poll(() =>
            dropdown.evaluate((element) => (element as HTMLElement & { __e2eChangeValues?: string[] }).__e2eChangeValues ?? []),
        )
        .toContain(value)
}

async function setRangeValue(range: Locator, value: string): Promise<void> {
    const { min, step } = await range.evaluate((element) => {
        const input = element as HTMLInputElement
        return { min: Number(input.min), step: Number(input.step) }
    })
    const steps = (Number(value) - min) / step
    expect(Number.isSafeInteger(steps)).toBe(true)
    await range.focus()
    await range.press("Home")
    for (let index = 0; index < steps; index++) {
        await range.press("ArrowRight")
    }
    await expect(range).toHaveValue(value)
}

interface DropdownSetting {
    /** The native settings `<select>` a scenario has to change. */
    readonly dropdown: Locator
    /** Option value to visible label, used to click the option. */
    readonly labels: Readonly<Record<string, string>>
    /** The value a freshly launched session shows before any scenario edits it. */
    readonly firstLaunchValue: string
}

function executionModeSetting(sidebar: Frame): DropdownSetting {
    return {
        dropdown: sidebar.locator("#terminal-execution-mode"),
        labels: { vscodeTerminal: "VS Code Terminal", backgroundExec: "Background Exec" },
        firstLaunchValue: DEFAULT_TERMINAL_EXECUTION_MODE,
    }
}

function terminalProfileSetting(sidebar: Frame): DropdownSetting {
    return {
        dropdown: sidebar.locator("#default-terminal-profile"),
        labels: { default: "Default", "powershell-legacy": "Windows PowerShell", cmd: "Command Prompt" },
        firstLaunchValue: "default",
    }
}

function dropdownValue(dropdown: Locator): Promise<string> {
    return dropdown.evaluate((element) => (element as HTMLElement & { value: string }).value)
}

/**
 * Select a value on a settings dropdown that may already show it.
 *
 * A native select emits no `change` when its current value is chosen again. Round-trip
 * through another value when the scenario requires a native change or an explicit write.
 */
async function selectSettingValue(sidebar: Frame, setting: DropdownSetting, value: string): Promise<void> {
    const currentValue = await dropdownValue(setting.dropdown)
    if (currentValue === value) {
        // When the target is the first-launch value itself, any different option works.
        const bounce =
            value === setting.firstLaunchValue
                ? Object.keys(setting.labels).find((candidate) => candidate !== value)
                : setting.firstLaunchValue
        if (bounce) await setDropdownValue(sidebar, setting.dropdown, bounce, setting.labels[bounce])
    }
    await setDropdownValue(sidebar, setting.dropdown, value, setting.labels[value])
}

/**
 * Set the debounced output-limit slider and wait until the limit reached disk.
 *
 * The slider saves through a debounce, so the persisted limit — not the thumb position —
 * is the proof that a later command runs with the limit this scenario asked for.
 */
async function setOutputLineLimit(sidebar: Frame, dlineDir: string, value: string): Promise<void> {
    const persistedLimit = async () => (await readSettings(dlineDir)).terminalOutputLineLimit
    // The slider saves through a debounce. When an earlier step of the same launch already wrote
    // the requested limit, there is nothing left to save, and moving the thumb twice inside the
    // debounce window can drop the final value; only interact when the limit really changes.
    if ((await persistedLimit()) === Number(value)) return
    await setRangeValue(sidebar.locator("#terminal-output-limit"), value)
    await expect.poll(persistedLimit).toBe(Number(value))
}

/** The terminal settings one scenario needs before it starts its own task. */
interface TerminalSettingsRequest {
    readonly executionMode?: "vscodeTerminal" | "backgroundExec"
    /** Handoff wait in seconds; the text field commits on input. */
    readonly handoffSeconds?: string
    readonly outputLineLimit?: string
    /** Windows-only default terminal profile. */
    readonly profile?: string
}

async function ensureDropdownValue(
    sidebar: Frame,
    setting: DropdownSetting,
    value: string,
    readSaved: () => Promise<unknown>,
): Promise<void> {
    if ((await dropdownValue(setting.dropdown)) === value && (await readSaved()) === value) return
    await selectSettingValue(sidebar, setting, value)
    await expect.poll(readSaved).toBe(value)
}

/** Apply the terminal settings a scenario needs and verify that each of them persisted. */
async function applyTerminalSettings(sidebar: Frame, dlineDir: string, request: TerminalSettingsRequest): Promise<void> {
    if (request.executionMode) {
        await ensureDropdownValue(
            sidebar,
            executionModeSetting(sidebar),
            request.executionMode,
            async () => (await readGlobalState(dlineDir)).vscodeTerminalExecutionMode,
        )
    }
    if (request.profile && process.platform === "win32") {
        await ensureDropdownValue(
            sidebar,
            terminalProfileSetting(sidebar),
            request.profile,
            async () => (await readSettings(dlineDir)).defaultTerminalProfile,
        )
    }
    if (request.handoffSeconds) {
        const handoff = sidebar.locator("#terminal-command-handoff input")
        await handoff.fill(request.handoffSeconds)
        await expect(handoff).toHaveValue(request.handoffSeconds)
        // The field commits on input, and the settings document only stores keys that were
        // written, so an absent key still resolves to the declared default.
        await expect
            .poll(
                async () =>
                    (await readSettings(dlineDir)).terminalCommandHandoffSeconds ?? DEFAULT_TERMINAL_COMMAND_HANDOFF_SECONDS,
            )
            .toBe(Number(request.handoffSeconds))
    }
    if (request.outputLineLimit) await setOutputLineLimit(sidebar, dlineDir, request.outputLineLimit)
}

async function selectSendShortcut(sidebar: Frame, value: string): Promise<void> {
    await sidebar.getByTestId("tab-general").click()
    const dropdown = sidebar.locator("#chat-input-send-shortcut")
    const labels: Record<string, string> = { enter: "Enter", ctrlEnter: "Ctrl + Enter", shiftEnter: "Shift + Enter" }
    await setDropdownValue(sidebar, dropdown, value, labels[value])
}

async function returnToChat(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
}

/**
 * Return the shared session to an empty composer so the next scenario starts its own task.
 *
 * The closing toolbar button only exists while a task is open, so a scenario that renders
 * no task has to be able to finish here as well. The Dline output channel accumulates for
 * the whole launch, so every scenario re-checks it instead of only the first one.
 */
async function returnToEmptyChat(sidebar: Frame, folderHost: FolderHost, allowed: RegExp[] = []): Promise<void> {
    const closeButton = sidebar.getByRole("button", { name: "Close Task", exact: true })
    if (await closeButton.isVisible()) {
        await closeButton.click()
        await expect(closeButton).toHaveCount(0)
    }
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled()
    await expectComposerText(input, "")
    await folderHost.expectNoNewDlineErrors(allowed)
}

async function setAutoApproveAction(sidebar: Frame, label: string, enabled: boolean): Promise<void> {
    await sidebar.getByLabel("Open auto-approve settings").click()
    const checkbox = sidebar.locator("vscode-checkbox").filter({ hasText: label })
    await expect(checkbox).toHaveCount(1)
    const isChecked = () => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
    if ((await isChecked()) !== enabled) await sidebar.getByText(label, { exact: true }).click()
    await expect.poll(isChecked).toBe(enabled)
    await sidebar.getByLabel("Close auto-approve settings").click()
}

async function expectShortcutTurn(
    sidebar: Frame,
    server: { openAiRequestCount: number },
    inputText: string,
    wrongShortcut: string,
    sendShortcut: string,
    completionMarker: string,
): Promise<void> {
    const beforeRequests = server.openAiRequestCount
    const input = sidebar.getByTestId("chat-input")
    await input.fill(inputText)
    // Persisting a setting and applying it to the composer are separate boundaries.
    const shortcutLabel = sendShortcut.replace("Control", "Ctrl").replaceAll("+", " + ")
    await expect(sidebar.getByTestId("send-button")).toHaveAttribute("title", `Send message (${shortcutLabel})`)
    await input.press(wrongShortcut)
    await expectComposerText(input, `${inputText}\n`)
    expect(server.openAiRequestCount).toBe(beforeRequests)
    await input.fill(inputText)
    await input.press(sendShortcut)
    await expect(sidebar.getByText(inputText, { exact: true }).last()).toBeVisible()
    await expect(sidebar.getByText(completionMarker, { exact: false }).last()).toBeVisible()
    await expect.poll(() => server.openAiRequestCount).toBe(beforeRequests + 1)
}

async function checkTerminalPersistence({ folderHost, server }: { folderHost: FolderHost; server: ClineApiServerMock }) {
    folderE2e.setTimeout(360_000)
    const { dlineDir, dlineDocsDir, page, sidebar } = folderHost
    await openSettings(page, sidebar)
    await selectSendShortcut(sidebar, "ctrlEnter")
    await sidebar.getByTestId("tab-terminal").click()
    // Shell integration settings apply only to the explicitly selected VS Code executor.
    await applyTerminalSettings(sidebar, dlineDir, { executionMode: "vscodeTerminal" })
    await expect(shellTimeoutField(sidebar).locator("input")).toBeEnabled()
    await expect(
        sidebar.getByText(
            "Applies only to VS Code Terminal. Set how long Dline waits for shell integration to activate before executing commands.",
            { exact: true },
        ),
    ).toBeVisible()
    const reuseControl = sidebar.getByRole("checkbox", { name: "Enable aggressive terminal reuse", exact: true })
    await expect(reuseControl).toHaveAccessibleDescription(/within a task.*standby processes.*Background Exec.*until you close/)
    await expect(sidebar.getByText(/Used VS Code terminals stay open/)).toBeVisible()
    await expect(
        sidebar.getByText(
            "Background Exec (default) runs commands without VS Code shell integration. Choose VS Code Terminal to use the integrated terminal. This selects the executor, not foreground/background command behavior.",
            { exact: true },
        ),
    ).toBeVisible()
    await expect(sidebar.getByText(/Cline/)).toHaveCount(0)
    await folderE2e.step("commit shell integration timeout without reverting typed digits", async () => {
        const field = shellTimeoutField(sidebar)
        // The earlier Windows command test leaves 15 seconds configured. Exercise a new write even after that test.
        if ((await field.locator("input").inputValue()) === "15") {
            await setShellIntegrationTimeout(sidebar, "14")
            await expect.poll(async () => (await readSettings(dlineDir)).shellIntegrationTimeout).toBe(14_000)
        }
        await field.evaluate((element) => {
            element.id = "e2e-shell-integration-timeout"
        })
        const timeout = field.locator("input")
        await startSettingControlStabilityObserver(sidebar, { selector: "#e2e-shell-integration-timeout input" }, "value")
        await timeout.selectText()
        await timeout.pressSequentially("15")
        await expect(timeout).toHaveValue("15")
        await timeout.press("Tab")
        await expect.poll(async () => (await readSettings(dlineDir)).shellIntegrationTimeout).toBe(15_000)
        await sidebar.page().waitForTimeout(300)
        const samples = await stopSettingControlStabilityObserver(sidebar)
        const firstFinalValue = samples.indexOf("15")
        expect(firstFinalValue).toBeGreaterThanOrEqual(0)
        expect(samples.slice(firstFinalValue)).not.toContain("1")
        expect(samples.slice(firstFinalValue)).not.toContain("4")
    })
    const timeout = sidebar.locator("#terminal-command-timeout input")
    await startSettingControlStabilityObserver(sidebar, { selector: "#terminal-command-timeout input" }, "value")
    await timeout.fill("0.5")
    await expect(sidebar.getByText("Enter at least 1 minute", { exact: true })).toBeVisible()
    // VS Code also forwards webview Ctrl+A to the workbench, which can swallow the first digit.
    await timeout.selectText()
    await timeout.pressSequentially("42")
    await expect(timeout).toHaveValue("42")
    await timeout.press("Tab")
    await expect(timeout).toHaveValue("42")
    await expect.poll(async () => (await readSettings(dlineDir)).terminalCommandTimeoutSeconds).toBe(2_520)
    await sidebar.page().waitForTimeout(300)
    const samples = await stopSettingControlStabilityObserver(sidebar)
    const firstValidTimeout = samples.indexOf("42")
    expect(firstValidTimeout).toBeGreaterThanOrEqual(0)
    expect(samples.slice(firstValidTimeout)).not.toContain("2")
    expect(samples.slice(firstValidTimeout)).not.toContain("4")
    expect(samples.slice(firstValidTimeout)).not.toContain("30")
    await selectSettingValue(sidebar, executionModeSetting(sidebar), "backgroundExec")
    await expect.poll(async () => (await readGlobalState(dlineDir)).vscodeTerminalExecutionMode).toBe("backgroundExec")
    await setRangeValue(sidebar.locator("#terminal-output-limit"), "900")
    await expect
        .poll(async () => await readSettings(dlineDir))
        .toMatchObject({
            chatInputSendShortcut: "ctrlEnter",
            shellIntegrationTimeout: 15_000,
            terminalCommandTimeoutSeconds: 2_520,
            terminalOutputLineLimit: 900,
        })

    await folderE2e.step("restart after each mode switch and retain terminal settings", async () => {
        for (const mode of ["backgroundExec", "vscodeTerminal", "backgroundExec"] as const) {
            // The first pass verifies the background choice written above. Later passes
            // switch through the real control, then read the saved choice in a new host.
            await applyTerminalSettings(folderHost.sidebar, dlineDir, { executionMode: mode })
            const previousPid = folderHost.app.process().pid
            await folderHost.restart()
            expect(folderHost.app.process().pid).not.toBe(previousPid)
            const reopened = folderHost.sidebar
            await openSettings(folderHost.page, reopened)
            await reopened.getByTestId("tab-general").click()
            await expect.poll(() => dropdownValue(reopened.locator("#chat-input-send-shortcut"))).toBe("ctrlEnter")
            await reopened.getByTestId("tab-terminal").click()
            const integrationTimeout = shellTimeoutField(reopened).locator("input")
            await expect(integrationTimeout).toHaveValue("15")
            if (mode === "vscodeTerminal") {
                await expect(integrationTimeout).toBeEnabled()
            } else {
                await expect(integrationTimeout).toBeDisabled()
                await expect(reopened.getByText(/Background Exec does not wait for VS Code shell integration/)).toBeVisible()
            }
            await expect(reopened.locator("#terminal-command-timeout input")).toHaveValue("42")
            await expect(reopened.locator("#terminal-output-limit")).toHaveValue("900")
            await expect.poll(() => dropdownValue(executionModeSetting(reopened).dropdown)).toBe(mode)
            expect((await readGlobalState(dlineDir)).vscodeTerminalExecutionMode).toBe(mode)
            expect(await readSettings(dlineDir)).toMatchObject({
                chatInputSendShortcut: "ctrlEnter",
                shellIntegrationTimeout: 15_000,
                terminalCommandTimeoutSeconds: 2_520,
                terminalOutputLineLimit: 900,
            })
        }
    })

    const { page: reopenedPage, sidebar: reopened } = folderHost
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_CTRL_ENTER_COMPLETE" } },
        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_SHIFT_ENTER_COMPLETE" } },
        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_ENTER_COMPLETE" } },
    )
    await returnToChat(reopened)
    const before = await snapshotTaskIds(dlineDocsDir)
    await expectShortcutTurn(reopened, server, "E2E_CTRL_ENTER_INPUT", "Enter", "Control+Enter", "E2E_CTRL_ENTER_COMPLETE")
    await openSettings(reopenedPage, reopened)
    await selectSendShortcut(reopened, "shiftEnter")
    await expect.poll(async () => (await readSettings(dlineDir)).chatInputSendShortcut).toBe("shiftEnter")
    await returnToChat(reopened)
    await expectShortcutTurn(reopened, server, "E2E_SHIFT_ENTER_INPUT", "Enter", "Shift+Enter", "E2E_SHIFT_ENTER_COMPLETE")
    await openSettings(reopenedPage, reopened)
    await selectSendShortcut(reopened, "enter")
    await expect.poll(async () => (await readSettings(dlineDir)).chatInputSendShortcut).toBe("enter")
    await returnToChat(reopened)
    await expectShortcutTurn(reopened, server, "E2E_ENTER_INPUT", "Shift+Enter", "Enter", "E2E_ENTER_COMPLETE")

    async function closeAndCheckRequests(taskId: string, toolNames: string[]) {
        const close = reopened.getByRole("button", { name: "Close Task", exact: true })
        await expect(close).toBeVisible()
        await folderHost.closeOpenTask()
        await waitForTaskRelease(dlineDocsDir, taskId)
        await E2ETestHelper.dismissWhatsNewModal(reopened)
        const input = reopened.getByTestId("chat-input")
        await expect(input).toBeEnabled()
        await expectComposerText(input, "")
        const consumptions = server.getMockConsumptions()
        expect(consumptions.map((entry) => entry.toolName)).toEqual(toolNames)
        for (const entry of consumptions) {
            expect(entry.target).toBe("openai-compatible-chat")
            expect(entry.completedAtMs).toBeGreaterThanOrEqual(entry.receivedAtMs)
            expect(entry.abortedAtMs).toBeUndefined()
            expect(entry.contractError).toBeUndefined()
        }
        await folderHost.expectNoNewDlineErrors(SHELL_STARTUP_FAILURE_ALLOWANCE)
    }

    await closeAndCheckRequests(await waitForNewTaskId(dlineDocsDir, before), [
        "attempt_completion",
        "attempt_completion",
        "attempt_completion",
    ])
    server.resetOpenAiMock()
    await folderE2e.step("clear the draft when Enter, click, and Space submissions are echoed", async () => {
        const beforeFeedback = await snapshotTaskIds(dlineDocsDir)
        await checkAcceptedFeedback(reopened, server)
        await closeAndCheckRequests(await waitForNewTaskId(dlineDocsDir, beforeFeedback), [
            "qna_respond",
            "qna_respond",
            "qna_respond",
            "attempt_completion",
        ])
    })
}

e2e(
    "Terminal - an unconfigured first launch defaults to Background Exec without changing synchronous semantics",
    async ({ openVSCode, workspaceDir, helper, dlineDir, userDataDir, server }) => {
        e2e.setTimeout(180_000)
        // Use a per-test host, not the folder host: earlier settings scenarios must not
        // seed an execution mode and accidentally turn this into a saved-choice test.
        expect((await readGlobalState(dlineDir)).vscodeTerminalExecutionMode).toBeUndefined()
        const app = await openVSCode(workspaceDir, {}, { locale: "en" })
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await openSettings(page, sidebar)
            await sidebar.getByTestId("tab-terminal").click()
            await expect.poll(() => dropdownValue(executionModeSetting(sidebar).dropdown)).toBe("backgroundExec")
            await expect(executionModeSetting(sidebar).dropdown.locator("vscode-option").first()).toHaveAttribute(
                "value",
                "backgroundExec",
            )
            await expect(shellTimeoutField(sidebar).locator("input")).toBeDisabled()
            await expect(sidebar.getByText(/Background Exec does not wait for VS Code shell integration/)).toBeVisible()
            await returnToChat(sidebar)
            await setAutoApproveAction(sidebar, "Execute safe commands", false)

            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                {
                    type: "tool",
                    id: "call_first_launch_default_executor",
                    name: "execute_command",
                    arguments: {
                        command: `node -e "console.log('E2E_DEFAULT_BACKGROUND_EXEC_OUTPUT')"`,
                        workdirectory: ".",
                        requires_approval: true,
                        synchronous: true,
                        timeout: 60,
                    },
                },
                {
                    type: "tool",
                    id: "call_first_launch_default_executor_completion",
                    name: "attempt_completion",
                    arguments: { result: "E2E_DEFAULT_BACKGROUND_EXEC_COMPLETE" },
                    expectedToolResultCount: 1,
                    expectedToolResults: [
                        {
                            callId: "call_first_launch_default_executor",
                            contentIncludes: [
                                "Command executed successfully (exit code 0).",
                                "E2E_DEFAULT_BACKGROUND_EXEC_OUTPUT",
                            ],
                        },
                    ],
                },
            )
            await sidebar.getByTestId("chat-input").fill("Run a synchronous command with the unconfigured default executor.")
            await sidebar.getByTestId("send-button").click()
            await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
            await sidebar.getByText("Approve", { exact: true }).click()
            await expect(sidebar.getByTestId("command-execution-mode").last()).toHaveText("Foreground")
            await expect(sidebar.getByText("E2E_DEFAULT_BACKGROUND_EXEC_COMPLETE", { exact: false }).last()).toBeVisible()
            await expect.poll(() => server.openAiRequestCount).toBe(2)
            const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
            expect(continuation.contractError).toBeUndefined()
            expect(continuation.requestToolResults).toContainEqual(
                expect.objectContaining({
                    callId: "call_first_launch_default_executor",
                    content: expect.stringContaining("Command executed successfully (exit code 0)."),
                }),
            )
            const output = await E2ETestHelper.readDlineOutput(userDataDir)
            expect(output).toMatch(/\[TerminalPerf\] phase=execute_start[^\r\n]*terminalMode=standalone/)
            expect(output).not.toMatch(/\[TerminalPerf\] phase=execute_start[^\r\n]*terminalMode=vscode/)
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await quitElectronHost(app)
        }
    },
)

folderE2e(
    "Terminal - output limits, timeout logs and handoffs share one session",
    async function checkTerminalSession({ folderHost, server }, testInfo) {
        // One folder host serves every terminal scenario below, so the budget covers all six.
        const timeoutMs = 1_500_000
        e2e.setTimeout(timeoutMs)
        const { dlineDir, page, sidebar, userDataDir, workspaceDir } = folderHost
        await folderHost.closeOpenTask()

        const steps: FunctionalStep[] = [
            {
                name: "The configured output limit bounds the final tool result and preserves the full log",
                run: async () => {
                    server.resetOpenAiMock()
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    // This regression must continue to use a real VS Code terminal even though
                    // unconfigured installations now default to Background Exec.
                    await applyTerminalSettings(sidebar, dlineDir, {
                        executionMode: "vscodeTerminal",
                        profile: "powershell-legacy",
                        outputLineLimit: "100",
                    })
                    // This case runs through a real VS Code terminal; give shell integration a
                    // generous window so a slow startup does not degrade the command to
                    // method:none and break the "Command executed successfully" contract.
                    await setShellIntegrationTimeout(sidebar, "15")
                    await expect.poll(async () => (await readSettings(dlineDir)).shellIntegrationTimeout).toBe(15_000)
                    await returnToChat(sidebar)
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)

                    const outputPrefix = "E2E_TERMINAL_LIMIT_LINE_"
                    const prefixCodePoints = [...outputPrefix].map((character) => character.codePointAt(0)).join(",")
                    const command = `node -e "const p=String.fromCodePoint(${prefixCodePoints}); for(let i=0;i<220;i++) console.log(p+i)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_terminal_output_limit",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: true,
                                synchronous: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_terminal_output_limit_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_TERMINAL_OUTPUT_LIMIT_OK" },
                            expectedToolResultCount: 1,
                            expectedToolResults: [
                                {
                                    callId: "call_terminal_output_limit",
                                    contentIncludes: [
                                        "Command executed successfully (exit code 0).",
                                        `${outputPrefix}0`,
                                        `${outputPrefix}219`,
                                        "lines written to",
                                        "Full output saved to:",
                                    ],
                                },
                            ],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("Run a bounded foreground output command.")
                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
                    await sidebar.getByText("Approve", { exact: true }).click()
                    try {
                        await expect(sidebar.getByText("E2E_TERMINAL_OUTPUT_LIMIT_OK", { exact: false }).last()).toBeVisible()
                    } catch (error) {
                        const output = E2ETestHelper.readDlineOutputIfPresent(userDataDir)
                        console.error(output?.split(/\r?\n/).filter((line) => /\[Terminal(Pool|Perf|History)\]/.test(line)))
                        throw error
                    }

                    const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(continuation.contractError).toBeUndefined()
                    const [toolResult] = continuation.requestToolResults.filter(
                        (result) => result.callId === "call_terminal_output_limit",
                    )
                    expect(toolResult).toBeDefined()
                    expect(toolResult.content).toContain(`${outputPrefix}0`)
                    expect(toolResult.content).toContain(`${outputPrefix}219`)
                    expect(toolResult.content).not.toContain(`${outputPrefix}100\n`)
                    const visibleMarkers = toolResult.content.match(new RegExp(outputPrefix, "g")) ?? []
                    expect(visibleMarkers.length).toBeGreaterThan(0)
                    expect(visibleMarkers.length).toBeLessThanOrEqual(100)
                    const logPath = toolResult.content.match(/Full output saved to:\s*([^\r\n]+)/)?.[1]?.trim()
                    if (!logPath) throw new Error("Bounded command result did not include its full-output log path")
                    const log = await readFile(logPath, "utf8")
                    expect(log).toContain(`${outputPrefix}0`)
                    expect(log).toContain(`${outputPrefix}219`)
                    expect(log.match(new RegExp(outputPrefix, "g"))).toHaveLength(220)
                    await expect(sidebar.getByRole("button", { name: "Copy command" }).last()).toBeVisible()
                    const completedCommand = sidebar.getByRole("button", { name: command, exact: true })
                    await expect(completedCommand).toBeVisible()
                    await completedCommand.click()

                    // An expanded foreground command that moves its complete output to an owned log file must expose
                    // the same clickable log link as a background command, not plain notice text.
                    const logFileName = logPath.split(/[\\/]/).filter(Boolean).at(-1)
                    if (!logFileName) throw new Error("Bounded command log path did not resolve to a file name")
                    const commandLogLink = sidebar.getByRole("button", { name: `Open log file ${logFileName}` }).last()
                    await expect(commandLogLink).toBeVisible()
                    await expect(commandLogLink).toHaveAttribute("title", `Click to open: ${logPath}`)
                    await expect(sidebar.getByText("Output is large", { exact: false })).toHaveCount(0)
                    await commandLogLink.click()
                    const logTab = page.getByRole("tab", { name: logFileName, exact: true })
                    await expect(logTab).toBeVisible()
                    await logTab.getByRole("button", { name: /^Close\b/ }).click()
                    await expect(logTab).toHaveCount(0)
                    await returnToEmptyChat(sidebar, folderHost)
                },
            },
            {
                name: "A synchronous command offers Continue in Background in the footer after the handoff wait",
                run: async () => {
                    server.resetOpenAiMock()
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    await applyTerminalSettings(sidebar, dlineDir, {
                        executionMode: "backgroundExec",
                        handoffSeconds: "3",
                    })
                    await returnToChat(sidebar)
                    await setAutoApproveAction(sidebar, "Execute safe commands", true)

                    const command = `node -e "console.log('E2E_MANUAL_HANDOFF_STARTED'); setInterval(() => {}, 1000)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_manual_handoff_command",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: false,
                                synchronous: true,
                                timeout: 0,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_manual_handoff_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_MANUAL_HANDOFF_MOVED" },
                            expectedToolResults: [
                                {
                                    callId: "call_manual_handoff_command",
                                    contentIncludes: [
                                        "Command is running in the background",
                                        "Its final status will be available only in a later model request.",
                                    ],
                                },
                            ],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("E2E_MANUAL_HANDOFF_TASK")
                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByTestId("command-execution-mode").last()).toHaveText("Foreground")
                    const taskFooter = sidebar.getByRole("contentinfo")
                    await expect(sidebar.getByRole("button", { name: "Move to background" })).toHaveCount(0)
                    const continueInBackground = taskFooter.locator('vscode-button[aria-label="Continue in Background"]')
                    const actionRow = continueInBackground.locator("xpath=..")
                    // Cancel is the composer's action button; the footer row keeps only the handoff.
                    const cancel = taskFooter.locator('[data-testid="send-button"][data-action="cancel"]')
                    await expect(continueInBackground).toBeVisible()
                    await expect(cancel).toBeVisible()
                    await expect(actionRow.locator("vscode-button")).toHaveText(["Continue in Background"])
                    await captureRegion(folderHost.app, taskFooter, e2e.info().outputPath("command-chat-footer-handoff.png"))
                    await continueInBackground.click()

                    await expect(sidebar.getByText("E2E_MANUAL_HANDOFF_MOVED", { exact: false }).last()).toBeVisible()
                    const handoffConsumption = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(handoffConsumption.requestToolResults[0]?.content).toBeTruthy()
                    expect(handoffConsumption.contractError).toBeUndefined()

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    const activity = sidebar.getByTestId("activity-item").filter({ hasText: command })
                    await expect(activity).toHaveCount(1)
                    const activityCancelButton = activity.getByRole("button", { name: "Cancel", exact: true })
                    await expect(activityCancelButton).toBeVisible()
                    await activityCancelButton.click()
                    await expect(activity).toContainText(/cancelled/i)
                    await expect(activityCancelButton).toHaveCount(0)
                    await returnToEmptyChat(sidebar, folderHost)
                },
            },
            {
                name: "A timed-out command returns its existing full-output log path",
                run: async () => {
                    server.resetOpenAiMock()
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    // Keep the automatic handoff later than the command's absolute timeout.
                    const timeoutSeconds = 5
                    const timeoutMessage = `Command reached its ${timeoutSeconds}-second timeout and was terminated.`
                    await applyTerminalSettings(sidebar, dlineDir, {
                        executionMode: "backgroundExec",
                        handoffSeconds: "10",
                        outputLineLimit: "100",
                        profile: "cmd",
                    })
                    await returnToChat(sidebar)
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)

                    const outputPrefix = "E2E_TIMEOUT_LOG_LINE_"
                    const command = `node -e "for(let i=0;i<120;i++) console.log('${outputPrefix}'+i); setInterval(() => {}, 1000)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_timeout_log_contract",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: true,
                                synchronous: true,
                                timeout: timeoutSeconds,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_timeout_log_contract_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_TIMEOUT_LOG_CONTRACT_OK" },
                            expectedToolResults: [
                                {
                                    callId: "call_timeout_log_contract",
                                    contentIncludes: timeoutMessage,
                                },
                            ],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("Run a bounded command until its absolute timeout.")
                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
                    await sidebar.getByText("Approve", { exact: true }).click()
                    await expect.poll(() => server.openAiRequestCount).toBe(2)

                    const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(continuation.contractError).toBeUndefined()
                    const timeoutResult = continuation.requestToolResults.find(
                        ({ callId }) => callId === "call_timeout_log_contract",
                    )
                    expect(timeoutResult?.content).toContain(timeoutMessage)
                    const timeoutLogPath = timeoutResult?.content.match(/Full output saved to:\s*([^\r\n]+)/)?.[1]?.trim()
                    if (!timeoutLogPath) {
                        throw new Error("Timed out command result did not include its full-output log path")
                    }
                    expect(timeoutResult?.content.split("\n").at(-1)).toBe(`Full output saved to: ${timeoutLogPath}`)
                    const timeoutLog = await readFile(timeoutLogPath, "utf8")
                    expect(timeoutLog).toContain(`${outputPrefix}0`)
                    expect(timeoutLog).toContain(`${outputPrefix}119`)
                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    const activity = sidebar.getByTestId("activity-item").filter({ hasText: command })
                    await expect(activity.getByTestId("activity-metadata").getByText("Timed out", { exact: true })).toBeVisible()
                    await returnToEmptyChat(sidebar, folderHost)
                },
            },
            {
                name: "An automatic handoff exposes a background Activity and injects only status plus log metadata",
                run: async () => {
                    server.resetOpenAiMock()
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    await applyTerminalSettings(sidebar, dlineDir, {
                        executionMode: "backgroundExec",
                        handoffSeconds: "5",
                        outputLineLimit: "500",
                        profile: "cmd",
                    })
                    await returnToChat(sidebar)
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    const releaseFile = "automatic-handoff-release.txt"
                    const startedMarker = "E2E_AUTO_BACKGROUND_OUTPUT_STARTED"
                    const finishedMarker = "E2E_AUTO_BACKGROUND_OUTPUT_FINISHED"
                    const overwrittenProgress = "E2E_OLD_PROGRESS"
                    const renderedText = "E2E_ACTIVITY_RENDER_中文_🚀"
                    const script = "automatic-handoff.cjs"
                    const progress = `${overwrittenProgress}\r\u001b[31m${renderedText}\u001b[0m\tCOLUMN\b\n`
                    await writeFile(
                        path.join(workspaceDir, script),
                        `const { existsSync } = require('node:fs')
console.log(${JSON.stringify(startedMarker)})
process.stdout.write(${JSON.stringify(progress)})
const gate = setInterval(() => {
    if (!existsSync(${JSON.stringify(releaseFile)})) return
    clearInterval(gate)
    console.log(${JSON.stringify(finishedMarker)})
}, 100)
`,
                    )
                    const command = `node ${script}`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_terminal_automatic_background",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_terminal_automatic_background_qna",
                            name: "qna_respond",
                            arguments: { response: "E2E_AUTO_BACKGROUND_HANDOFF_READY" },
                            holdUntilReleased: "automatic-handoff-qna",
                            expectedToolResults: [
                                {
                                    callId: "call_terminal_automatic_background",
                                    contentIncludes: [
                                        "Command is still running after 5 seconds and is now tracked in the background.",
                                        "Its final status will be available only in a later model request.",
                                        "Log file:",
                                    ],
                                },
                            ],
                            expectedRequestIncludes: [
                                "# Background Commands",
                                "function_id: call_terminal_automatic_background",
                                "status: running",
                                // The exact line delta varies with terminal startup noise, so only
                                // require that at least one line was reported since the last send.
                                "output change since last API send: +",
                                "log:",
                            ],
                            expectedRequestExcludes: [startedMarker, finishedMarker],
                        },
                        {
                            type: "tool",
                            id: "call_terminal_automatic_background_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_AUTO_BACKGROUND_RESULT_OK" },
                            expectedRequestIncludes: [
                                "E2E_AUTO_BACKGROUND_FEEDBACK",
                                "function_id: call_terminal_automatic_background",
                                "status: completed",
                                "output change since last API send: +1 line",
                                "# Background Results",
                                "## Background Command Results",
                                "completed",
                                "log:",
                            ],
                            expectedRequestExcludes: [startedMarker, finishedMarker],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("Run a command that should hand off automatically after five seconds.")
                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
                    await sidebar.getByText("Approve", { exact: true }).click()

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    // The Activity panel truncates the command title to 240 characters, so match a
                    // stable prefix of the full command instead of the full escaped string.
                    const activity = sidebar.getByTestId("activity-item").filter({ hasText: command.slice(0, 120) })
                    await expect(activity).toHaveCount(1)
                    await expect(activity.getByTestId("activity-metadata").getByText("Running", { exact: true })).toBeVisible()
                    const timeoutIndicator = activity.getByLabel("Command timeout: 60 s")
                    await expect(timeoutIndicator).toContainText("60 s")
                    const timeoutLayout = await timeoutIndicator.evaluate((indicator) => {
                        const icon = indicator.querySelector("svg")
                        const label = indicator.querySelector("span")
                        if (!icon || !label) throw new Error("Command timeout indicator is missing its icon or label")
                        const iconRect = icon.getBoundingClientRect()
                        const labelRect = label.getBoundingClientRect()
                        const indicatorRect = indicator.getBoundingClientRect()
                        const scale =
                            (indicator as HTMLElement).offsetWidth > 0
                                ? indicatorRect.width / (indicator as HTMLElement).offsetWidth
                                : 1
                        return {
                            iconHeight: iconRect.height,
                            iconFont: getComputedStyle(icon).fontSize,
                            labelFont: getComputedStyle(label).fontSize,
                            scale,
                            expectedIconHeight: Number.parseFloat(getComputedStyle(label).fontSize) * scale,
                            centerDelta: Math.abs(iconRect.top + iconRect.height / 2 - (labelRect.top + labelRect.height / 2)),
                        }
                    })
                    const iconDelta = Math.abs(timeoutLayout.iconHeight - timeoutLayout.expectedIconHeight)
                    expect(iconDelta, JSON.stringify(timeoutLayout)).toBeLessThanOrEqual(1)
                    expect(timeoutLayout.centerDelta).toBeLessThanOrEqual(1)
                    const activityCancelButton = activity.getByRole("button", { name: "Cancel", exact: true })
                    await expect(activityCancelButton).toHaveText("Cancel")
                    await expect(activityCancelButton.locator("svg")).toBeVisible()
                    const cancelLayout = await activityCancelButton.evaluate((button) => {
                        const row = button.parentElement
                        const icon = button.querySelector("svg")
                        if (!row || !icon) throw new Error("Compact Cancel button is missing its row or icon")
                        const buttonRect = button.getBoundingClientRect()
                        const rowRect = row.getBoundingClientRect()
                        const iconRect = icon.getBoundingClientRect()
                        return {
                            backgroundColor: getComputedStyle(button).backgroundColor,
                            height: buttonRect.height,
                            horizontalCenterDelta: Math.abs(
                                buttonRect.left + buttonRect.width / 2 - (iconRect.left + iconRect.width / 2),
                            ),
                            rowCenterDelta: Math.abs(buttonRect.top + buttonRect.height / 2 - (rowRect.top + rowRect.height / 2)),
                        }
                    })
                    expect(cancelLayout.height).toBeLessThanOrEqual(20.5)
                    expect(cancelLayout.horizontalCenterDelta).toBeLessThanOrEqual(1)
                    expect(cancelLayout.rowCenterDelta).toBeLessThanOrEqual(1)
                    expect(cancelLayout.backgroundColor).not.toBe("rgba(0, 0, 0, 0)")
                    expect(cancelLayout.backgroundColor).not.toBe("transparent")
                    await expect(activity.getByTestId("command-preview")).toHaveText(command)
                    await expect(activity.getByTestId("activity-toggle")).not.toContainText(renderedText)
                    const activityScreenshotPath = testInfo.outputPath("activity-command-layout.png")
                    await activity.evaluate((element) =>
                        element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }),
                    )
                    await captureRegion(folderHost.app, activity, activityScreenshotPath)
                    await testInfo.attach("activity-command-layout", { path: activityScreenshotPath, contentType: "image/png" })

                    await sidebar.getByRole("tab", { name: "Work", exact: true }).click()
                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    const collapsedCommand = sidebar.getByRole("button", { name: command, exact: true })
                    if (!(await collapsedCommand.isVisible())) {
                        const runningStatus = sidebar.getByTestId("command-card").getByText("Running", { exact: true })
                        // The chat viewport can still be moving while the command is running.
                        await runningStatus.evaluate((element) => element.parentElement?.click())
                    }
                    await expect(collapsedCommand).toBeVisible()
                    await expect(collapsedCommand.getByTestId("command-preview")).toHaveText(command)
                    await expect(collapsedCommand).not.toContainText(renderedText)
                    await expect(collapsedCommand).not.toContainText(overwrittenProgress)
                    const commandScreenshotPath = testInfo.outputPath("collapsed-command-output.png")
                    await collapsedCommand.evaluate((element) =>
                        element.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "instant" }),
                    )
                    await captureRegion(folderHost.app, collapsedCommand, commandScreenshotPath)
                    await testInfo.attach("collapsed-command-output", { path: commandScreenshotPath, contentType: "image/png" })
                    const handoff = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(handoff.contractError).toBeUndefined()
                    server.releaseResponseGate("automatic-handoff-qna")
                    await expect(sidebar.getByText("E2E_AUTO_BACKGROUND_HANDOFF_READY", { exact: true })).toBeVisible()

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    await activity.locator("button").first().click()
                    const logLink = activity.getByRole("button", { name: /Open log file/ })
                    await expect(logLink).toBeVisible()
                    const logPath = (await logLink.getAttribute("title"))?.replace(/^Click to open:\s*/, "")
                    if (!logPath) throw new Error("Background Activity did not expose its log path")
                    await expect(activity.getByTestId("command-output-scroll")).toContainText(renderedText)
                    const activityText = await activity.textContent()
                    expect(activityText).toContain("→   COLUMN⌫")
                    expect(activityText).not.toContain("\u001b")
                    expect(activityText).not.toContain("\uFFFD")
                    const renderedAnsi = activity.locator("pre span").filter({ hasText: renderedText })
                    await expect(renderedAnsi).toHaveAttribute("style", /color/i)
                    const outputBeforeLog = await activity
                        .locator("pre")
                        .last()
                        .evaluate((output) => {
                            const item = output.closest('[data-testid="activity-item"]')
                            const link = item?.querySelector('button[title^="Click to open:"]')
                            return Boolean(link && output.compareDocumentPosition(link) & Node.DOCUMENT_POSITION_FOLLOWING)
                        })
                    expect(outputBeforeLog).toBe(true)
                    await writeFile(path.join(workspaceDir, releaseFile), "complete")

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    await expect(activity.getByTestId("activity-metadata").getByText("Success", { exact: true })).toBeVisible()
                    await expect(activity.getByTestId("command-exit-code")).toHaveText("Exit code: 0")
                    await expect.poll(async () => readFile(logPath, "utf8").catch(() => "")).toContain(finishedMarker)
                    await sidebar.getByRole("tab", { name: "Work", exact: true }).click()
                    await expect(input).toBeEnabled()
                    await input.fill("E2E_AUTO_BACKGROUND_FEEDBACK")
                    await input.press("Enter")
                    await expect(sidebar.getByText("E2E_AUTO_BACKGROUND_RESULT_OK", { exact: false }).last()).toBeVisible()
                    const completion = server.getMockConsumptions("openai-compatible-chat")[2]
                    expect(completion.contractError).toBeUndefined()
                    const persistedLog = await readFile(logPath, "utf8")
                    expect(persistedLog).toContain(startedMarker)
                    expect(persistedLog).toContain(renderedText)
                    expect(persistedLog).toContain(finishedMarker)
                    await returnToEmptyChat(sidebar, folderHost)
                },
            },
            {
                name: "Task Cancel preserves a manually handed-off command after its tool result reaches the API",
                run: async () => {
                    server.resetOpenAiMock()
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    await applyTerminalSettings(sidebar, dlineDir, {
                        executionMode: "backgroundExec",
                        handoffSeconds: "1",
                        outputLineLimit: "500",
                    })
                    await returnToChat(sidebar)
                    await setAutoApproveAction(sidebar, "Execute safe commands", true)

                    const startedMarker = "E2E_TASK_CANCEL_HANDOFF_STARTED"
                    const finishedMarker = "E2E_TASK_CANCEL_HANDOFF_FINISHED"
                    const releaseFile = "task-cancel-handoff-release.txt"
                    const command = `node -e "console.log('${startedMarker}'); const gate=setInterval(()=>{if(!require('node:fs').existsSync('${releaseFile}'))return;clearInterval(gate);console.log('${finishedMarker}')},100)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_task_cancel_handoff_command",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: false,
                                synchronous: true,
                                timeout: 30,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_task_cancel_handoff_interrupted",
                            name: "attempt_completion",
                            arguments: { result: "E2E_TASK_CANCEL_HANDOFF_MUST_NOT_RENDER" },
                            holdUntilReleased: "task-cancel-handoff-response",
                            expectedToolResults: [
                                {
                                    callId: "call_task_cancel_handoff_command",
                                    contentIncludes: "Command is running in the background",
                                },
                            ],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("Move a command to the background, then cancel only the foreground task.")
                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByTestId("command-execution-mode").last()).toHaveText("Foreground")
                    const taskFooter = sidebar.getByRole("contentinfo")
                    await expect(sidebar.getByRole("button", { name: "Move to background" })).toHaveCount(0)
                    const continueInBackground = taskFooter.locator('vscode-button[aria-label="Continue in Background"]')
                    const taskCancelButton = taskFooter.locator('[data-testid="send-button"][data-action="cancel"]')
                    await expect(continueInBackground).toBeVisible()
                    await expect(taskCancelButton).toBeVisible()
                    await continueInBackground.click()

                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    const handoffConsumption = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(handoffConsumption.contractError).toBeUndefined()
                    expect(handoffConsumption.requestToolResults).toContainEqual(
                        expect.objectContaining({
                            callId: "call_task_cancel_handoff_command",
                            content: expect.stringContaining("Command is running in the background"),
                        }),
                    )
                    await expect(sidebar.getByTestId("command-execution-mode").last()).toHaveText("Background")

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    const activity = sidebar.getByTestId("activity-item").filter({ hasText: command })
                    await expect(activity).toHaveCount(1)
                    await activity.locator("button").first().click()
                    const logLink = activity.getByRole("button", { name: /Open log file/ })
                    await expect(logLink).toBeVisible()
                    const logPath = (await logLink.getAttribute("title"))?.replace(/^Click to open:\s*/, "")
                    if (!logPath) throw new Error("Handed-off command Activity did not expose its log path")

                    await sidebar.getByRole("tab", { name: "Work", exact: true }).click()
                    await expect(taskCancelButton).toBeVisible()
                    await taskCancelButton.click()
                    await expect(taskFooter.locator('[data-testid="send-button"][data-action="resume"]')).toBeVisible()
                    await expect(sidebar.getByText("E2E_TASK_CANCEL_HANDOFF_MUST_NOT_RENDER", { exact: false })).toHaveCount(0)
                    await writeFile(path.join(workspaceDir, releaseFile), "complete")

                    await expect
                        .poll(async () => readFile(logPath, "utf8").catch(() => ""))
                        .toMatch(new RegExp(`${finishedMarker}|\\[CANCELLED\\]`))
                    const persistedLog = await readFile(logPath, "utf8")
                    expect(persistedLog).toContain(finishedMarker)
                    expect(persistedLog).not.toContain("[CANCELLED] Command cancelled by user")
                    expect(server.getMockConsumptions("openai-compatible-chat")[1].abortedAtMs).toBeDefined()

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    await expect(activity.getByTestId("activity-metadata").getByText("Success", { exact: true })).toBeVisible()
                    await expect(activity.getByTestId("command-exit-code")).toHaveText("Exit code: 0")
                    await expect(activity).not.toContainText("Cancelled by user")
                    // The task stays cancelled, so its toolbar offers Resume instead of Close Task;
                    // the closing helper tolerates that and still asserts the empty composer.
                    await returnToEmptyChat(sidebar, folderHost)
                },
            },
            {
                name: "The environment editor shares the capabilities popup with stable sizing and symmetric command controls",
                run: async () => {
                    // Runs last: it writes the workspace .agents/bashrc.yml that the shell
                    // environment journey reuses.
                    server.resetOpenAiMock()
                    await expect(sidebar.getByTestId("shell-environment-button")).toHaveCount(0)

                    await sidebar.getByRole("button", { name: "Show Dline Rules & Workflows", exact: true }).first().click()
                    const popup = sidebar.getByTestId("capabilities-popup")
                    await expect(popup).toBeVisible()
                    const initialHeight = await popup.evaluate((element) => element.getBoundingClientRect().height)

                    for (const tabName of ["Skills", "Subagents", "Environments"]) {
                        await sidebar.getByRole("button", { name: tabName, exact: true }).click()
                        await expect
                            .poll(() => popup.evaluate((element) => element.getBoundingClientRect().height))
                            .toBe(initialHeight)
                    }

                    await expect(sidebar.getByTestId("shell-environment-panel")).toBeVisible()
                    await sidebar.getByRole("tab", { name: "Commands" }).click()
                    await sidebar.getByRole("button", { name: "Add pre command" }).click()
                    await sidebar.getByRole("textbox", { name: "Pre command 1" }).fill("Write-Output pre")
                    await sidebar.getByRole("button", { name: "Add post command" }).click()
                    await sidebar.getByRole("textbox", { name: "Post command 1" }).fill("Write-Output post")

                    await sidebar.getByRole("button", { name: "Subagents", exact: true }).click()
                    await sidebar.getByRole("button", { name: "Environments", exact: true }).click()
                    await expect(sidebar.getByRole("textbox", { name: "Pre command 1" })).toHaveValue("Write-Output pre")
                    await expect(sidebar.getByRole("textbox", { name: "Post command 1" })).toHaveValue("Write-Output post")
                    expect(await popup.evaluate((element) => element.getBoundingClientRect().height)).toBe(initialHeight)
                    await sidebar.getByRole("button", { name: "Hide Dline Rules & Workflows", exact: true }).first().click()
                    // No task was started here, so the closing helper has to tolerate its absence.
                    await returnToEmptyChat(sidebar, folderHost)
                },
            },
        ]

        await functionalJourney(steps, { timeoutMs })
    },
)

folderE2e(
    "Terminal - the configured Windows shell serves the foreground and background project environments",
    async function checkWindowsShell({ folderHost, server }) {
        folderE2e.skip(process.platform !== "win32", "Configured Windows shell execution requires Windows")
        const timeoutMs = 600_000
        folderE2e.setTimeout(timeoutMs)
        const { dlineDir, page, sidebar, userDataDir, workspaceDir } = folderHost
        await setAutoApproveAction(sidebar, "Execute safe commands", false)

        const steps: FunctionalStep[] = [
            {
                name: "The foreground VS Code terminal executes with the configured Windows shell",
                run: async () => {
                    server.resetOpenAiMock()
                    const shellFixture = await createShellEnvironmentFixture(workspaceDir, "foreground")
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    // Keep a real native change here even when the control already shows VS Code Terminal.
                    await selectSettingValue(sidebar, executionModeSetting(sidebar), "vscodeTerminal")
                    await applyTerminalSettings(sidebar, dlineDir, { profile: "powershell-legacy" })
                    await setShellIntegrationTimeout(sidebar, "15")
                    await expect
                        .poll(async () => await readSettings(dlineDir))
                        .toMatchObject({
                            defaultTerminalProfile: "powershell-legacy",
                            shellIntegrationTimeout: 15_000,
                        })
                    await expect
                        .poll(async () => (await readGlobalState(dlineDir)).vscodeTerminalExecutionMode)
                        .toBe("vscodeTerminal")
                    await returnToChat(sidebar)
                    await configureShellEnvironmentFromChat(sidebar, workspaceDir, "foreground", shellFixture)

                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_vscode_powershell",
                            name: "execute_command",
                            arguments: {
                                command:
                                    'Write-Output "E2E_VSCODE_POWERSHELL_OK"; Write-Output "E2E_PS_EDITION=$($PSVersionTable.PSEdition)"; Write-Output "E2E_CONFIG=$env:DLINE_E2E_CONFIG"; Write-Output "E2E_STARTUP=$env:DLINE_E2E_STARTUP"; Write-Output "E2E_BATCH=$env:DLINE_E2E_BATCH"; Write-Output "E2E_PRE=$env:DLINE_E2E_PRE"; & $env:ComSpec /d /c "exit 7"',
                                workdirectory: ".",
                                requires_approval: true,
                                synchronous: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_vscode_powershell_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_VSCODE_POWERSHELL_COMPLETE" },
                            expectedToolResults: [
                                {
                                    callId: "call_vscode_powershell",
                                    contentIncludes: [
                                        "Command failed with exit code 7.",
                                        "E2E_VSCODE_POWERSHELL_OK",
                                        "E2E_PS_EDITION=Desktop",
                                        "E2E_CONFIG=foreground-config",
                                        "E2E_STARTUP=foreground-startup",
                                        "E2E_BATCH=foreground-batch",
                                        "E2E_PRE=foreground-pre",
                                    ],
                                },
                            ],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("Run the configured foreground PowerShell command.")
                    await sidebar.getByTestId("send-button").click()
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await approveButton.click()
                    await expect(sidebar.getByTestId("command-execution-mode").last()).toContainText("Foreground")
                    const workingDirectoryRow = sidebar.getByTestId("command-workdirectory").last()
                    await expect(workingDirectoryRow.getByLabel("Working directory")).toBeVisible()
                    await expect(workingDirectoryRow).toContainText(workspaceDir)
                    await expect(workingDirectoryRow.getByText("Working directory:", { exact: true })).toHaveCount(0)

                    const completionMarker = sidebar.getByText("E2E_VSCODE_POWERSHELL_COMPLETE", { exact: false }).last()
                    // The real foreground PowerShell command waits for shell integration before it
                    // settles, so the completion dialog can open later than the default expectation budget.
                    await expect(sidebar.getByRole("contentinfo").getByText("Start New Task", { exact: true })).toBeVisible({
                        timeout: 60_000,
                    })
                    if (!(await completionMarker.isVisible())) {
                        const scrollToBottom = sidebar.getByRole("button", { name: "Scroll to bottom", exact: true })
                        await expect(scrollToBottom).toBeVisible()
                        await scrollToBottom.evaluate((element) => (element as HTMLButtonElement).click())
                    }
                    await expect(completionMarker).toBeVisible()
                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(continuation.requestToolResults).toContainEqual(
                        expect.objectContaining({
                            callId: "call_vscode_powershell",
                            content: expect.stringContaining("Command failed with exit code 7."),
                        }),
                    )
                    const commandResult = continuation.requestToolResults.find(
                        (result) => result.callId === "call_vscode_powershell",
                    )
                    expect(commandResult?.content).not.toContain("HIDDEN_")
                    expect((await readFile(shellFixture.postMarkerPath, "utf8")).trim()).toBe("post-ran")
                    const output = await E2ETestHelper.readDlineOutput(userDataDir)
                    expect(output).toMatch(/\[TerminalPerf\] phase=execute_start[^\r\n]*terminalMode=vscode/)
                    expect(output).toContain("[ShellEnvironment] startupScripts[2] failed")
                    await returnToEmptyChat(sidebar, folderHost, SHELL_STARTUP_FAILURE_ALLOWANCE)
                },
            },
            {
                name: "The background Exec path applies the configured PowerShell project environment",
                run: async () => {
                    server.resetOpenAiMock()
                    const shellFixture = await createShellEnvironmentFixture(workspaceDir, "background")
                    await openSettings(page, sidebar)
                    await sidebar.getByTestId("tab-terminal").click()
                    // Change the execution mode without reselecting the shell persisted by the foreground step.
                    await applyTerminalSettings(sidebar, dlineDir, { executionMode: "backgroundExec" })
                    await expect.poll(async () => (await readSettings(dlineDir)).defaultTerminalProfile).toBe("powershell-legacy")
                    await returnToChat(sidebar)
                    await configureShellEnvironmentFromChat(sidebar, workspaceDir, "background", shellFixture)

                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_background_shell_environment",
                            name: "execute_command",
                            arguments: {
                                command:
                                    'Write-Output "E2E_BACKGROUND_CONFIG=$env:DLINE_E2E_CONFIG"; Write-Output "E2E_BACKGROUND_STARTUP=$env:DLINE_E2E_STARTUP"; Write-Output "E2E_BACKGROUND_BATCH=$env:DLINE_E2E_BATCH"; Write-Output "E2E_BACKGROUND_PRE=$env:DLINE_E2E_PRE"',
                                workdirectory: ".",
                                requires_approval: true,
                                synchronous: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_background_shell_environment_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_BACKGROUND_BASHRC_COMPLETE" },
                            expectedToolResults: [
                                {
                                    callId: "call_background_shell_environment",
                                    contentIncludes: [
                                        "Command executed successfully (exit code 0).",
                                        "E2E_BACKGROUND_CONFIG=background-config",
                                        "E2E_BACKGROUND_STARTUP=background-startup",
                                        "E2E_BACKGROUND_BATCH=background-batch",
                                        "E2E_BACKGROUND_PRE=background-pre",
                                    ],
                                },
                            ],
                        },
                    )

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("Run a background terminal command with the project shell environment.")
                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
                    await sidebar.getByText("Approve", { exact: true }).click()
                    // The mocked request is synchronous (foreground semantics): even though the global
                    // terminal mode is backgroundExec, the execution-mode marker must say Foreground.
                    await expect(sidebar.getByTestId("command-execution-mode").last()).toContainText("Foreground")
                    await expect(sidebar.getByText("E2E_BACKGROUND_BASHRC_COMPLETE", { exact: false }).last()).toBeVisible()
                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(continuation.contractError).toBeUndefined()
                    const commandResult = continuation.requestToolResults.find(
                        (result) => result.callId === "call_background_shell_environment",
                    )
                    expect(commandResult?.content).not.toContain("HIDDEN_")
                    expect((await readFile(shellFixture.postMarkerPath, "utf8")).trim()).toBe("post-ran")
                    const output = await E2ETestHelper.readDlineOutput(userDataDir)
                    expect(output).toContain("[ShellEnvironment] startupScripts[2] failed")
                    await returnToEmptyChat(sidebar, folderHost, SHELL_STARTUP_FAILURE_ALLOWANCE)
                },
            },
        ]

        await functionalJourney(steps, { timeoutMs })
    },
)

// Command execution cases run first with their own starting settings. Only the last case restarts the shared host.
folderE2e("Settings - persists terminal limits and applies send shortcuts through accepted feedback", checkTerminalPersistence)
