import { mkdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerPlaceholder, expectComposerText } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost, quitElectronHost } from "@e2e/utils/host-lifecycle"
import { captureRegion } from "@e2e/utils/region-screenshot"
import { expect, type Frame, type Page, type TestInfo } from "@playwright/test"
import type { ElectronApplication } from "playwright"

interface StoredSettings {
    mcpEnabled?: boolean
}

const settingsPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "settings.json")

/**
 * The settings repository creates its file before it holds a document, so the
 * first poll after a toggle can read an empty file. An absent document means
 * "nothing written yet" and the poll should retry rather than fail parsing.
 */
async function readSettings(dlineDir: string): Promise<StoredSettings> {
    const content = await readFile(settingsPath(dlineDir), "utf8").catch(() => "")
    if (!content.trim()) return {}
    try {
        return JSON.parse(content) as StoredSettings
    } catch {
        return {}
    }
}

async function openSidebar(
    app: ElectronApplication,
    helper: E2ETestHelper,
    options?: { restoring: boolean },
): Promise<{ page: Awaited<ReturnType<ElectronApplication["firstWindow"]>>; sidebar: Frame }> {
    const page = await app.firstWindow()
    await E2ETestHelper.openClineSidebar(page, options)
    const sidebar = await helper.getSidebar(page)
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    await helper.signin(sidebar)
    return { page, sidebar }
}

async function openFeatureSettings(page: Page, sidebar: Frame): Promise<void> {
    const settingsHeading = sidebar.getByRole("heading", { name: "API Configuration" })
    const composer = sidebar.getByRole("textbox", { name: "Message input" })

    // A window that has just opened can swallow the first click because the webview is still
    // attaching its handlers, which leaves the Welcome view in place. Retry the click only
    // while the composer is still showing, so a navigation that did succeed is never toggled
    // back off, and the wait stays tied to an observable view instead of a fixed delay.
    await expect(async () => {
        if (await composer.isVisible()) {
            await page.getByRole("button", { name: "Settings", exact: true }).click()
        }
        await expect(settingsHeading).toBeVisible({ timeout: 5_000 })
    }).toPass()

    await sidebar.getByTestId("tab-features").click()
    await expect(sidebar.getByRole("heading", { name: "Feature Settings" })).toBeVisible()
}

e2e(
    "Welcome - Recent fits without scrolling and the MCP feature toggle persists across restart",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, userDataDir, workspaceDir }) => {
        // This journey launches VS Code twice. Its bounded waits already allow 60s for the activity
        // item, 60s for the sidebar frame and 180s for the sign-in view, so a deadline equal to the
        // sign-in wait alone turns a slow-but-successful restart into "test timeout exceeded" with no
        // failing assertion. Budget the sum so the real step reports itself when it does not settle.
        e2e.setTimeout(300_000)
        const tasksDir = path.join(dlineDocsDir, "tasks")
        await mkdir(tasksDir, { recursive: true })
        const baseTimestamp = Date.now() - 60_000
        const taskHistory = Array.from({ length: 15 }, (_, index) => ({
            id: `e2e-welcome-layout-${index}`,
            ts: baseTimestamp + index,
            task: `E2E_WELCOME_LAYOUT_TASK_${index} ${"content ".repeat(12)}`,
            cwdOnTaskInitialization: workspaceDir,
        }))
        await writeFile(
            path.join(tasksDir, "taskHistory.jsonl"),
            `${taskHistory.map((item) => JSON.stringify(item)).join("\n")}\n`,
            "utf8",
        )

        let app: ElectronApplication | undefined
        try {
            app = await openVSCode(workspaceDir)
            const { page, sidebar } = await openSidebar(app, helper)
            await e2e.step("Welcome Recent fits available space and does not expose user scrolling", () =>
                checkRecentLayout(page, sidebar),
            )
            await e2e.step("MCP is enabled by default and disabling it hides the chat control", async () => {
                await expect(sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).first()).toBeVisible()
                await openFeatureSettings(page, sidebar)
                const enableMcpSwitch = sidebar.locator('[id="Enable MCP"]')
                await expect(enableMcpSwitch).toHaveAttribute("aria-checked", "true")
                await enableMcpSwitch.click()
                await expect(enableMcpSwitch).toHaveAttribute("aria-checked", "false")
                await expect.poll(async () => (await readSettings(dlineDir)).mcpEnabled).toBe(false)
                await returnToChat(sidebar)
                await expect(sidebar.getByRole("button", { name: "Show MCP Servers", exact: true })).toHaveCount(0)
            })
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
            await closeElectronHost(app)
            app = undefined
            // The restarted window has its own webview. Keep the cached frame from the closed
            // host from being returned while the new sidebar is still attaching.
            helper.clearCachedFrame()

            await e2e.step("the disabled setting and absent control survive a real restart", async () => {
                app = await openVSCode(workspaceDir)
                const reopened = await openSidebar(app, helper, { restoring: true })
                await expect(reopened.sidebar.getByRole("button", { name: "Show MCP Servers", exact: true })).toHaveCount(0)
                await openFeatureSettings(reopened.page, reopened.sidebar)
                await expect(reopened.sidebar.locator('[id="Enable MCP"]')).toHaveAttribute("aria-checked", "false")
                await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
            })
        } finally {
            await closeElectronHost(app)
        }
    },
)

async function checkRecentLayout(page: Page, sidebar: Frame): Promise<void> {
    await page.getByRole("button", { name: "New Task", exact: true }).click()
    const recentList = sidebar.locator(".history-preview-list")
    await expect(recentList).toBeVisible()
    await expect(sidebar.getByText("E2E_WELCOME_LAYOUT_TASK_14", { exact: false })).toBeVisible()

    const layout = await recentList.evaluate((element) => {
        const style = getComputedStyle(element)
        const rect = element.getBoundingClientRect()
        const rows = [...element.querySelectorAll<HTMLElement>(".history-preview-item")]
        return {
            height: rect.height,
            maxHeight: window.innerHeight * 0.7,
            overflowX: style.overflowX,
            overflowY: style.overflowY,
            clientHeight: element.clientHeight,
            scrollHeight: element.scrollHeight,
            scrollTop: element.scrollTop,
            rowCount: rows.length,
            lastRowBottom: rows.at(-1)?.getBoundingClientRect().bottom,
            listBottom: rect.bottom,
        }
    })
    expect(layout.height, JSON.stringify(layout)).toBeGreaterThan(0)
    expect(layout.height, JSON.stringify(layout)).toBeLessThanOrEqual(layout.maxHeight)
    expect(layout.overflowX).toBe("hidden")
    expect(layout.overflowY).toBe("hidden")
    expect(layout.scrollHeight).toBe(layout.clientHeight)
    expect(layout.rowCount).toBeGreaterThan(0)
    expect(layout.rowCount).toBeLessThan(10)
    expect(layout.lastRowBottom, JSON.stringify(layout)).toBeLessThanOrEqual(layout.listBottom)
    expect(layout.scrollTop).toBe(0)

    await recentList.hover()
    await page.mouse.wheel(0, 1_000)
    await page.waitForTimeout(250)
    expect(await recentList.evaluate((element) => element.scrollTop)).toBe(0)
}

const STABLE_SERVER = "e2e-stable-mcp"
const APPROVAL_SERVER = "e2e-approval-mcp"
const ECHO_TOOL = "e2e_workspace_echo"
const RESPONSES = "openai-compatible-responses"
const mcpSettingsPath = (docsDir: string) => path.join(docsDir, "settings", "mcp_settings.json")

async function configureStdio(docsDir: string, name: string): Promise<void> {
    const file = mcpSettingsPath(docsDir)
    await mkdir(path.dirname(file), { recursive: true })
    const mcpServers = {
        [name]: {
            disabled: false,
            timeout: 60,
            type: "stdio",
            command: process.execPath,
            args: [path.join(E2ETestHelper.E2E_TESTS_DIR, "fixtures", "workspace-mcp-server.mjs")],
        },
    }
    await writeFile(file, `${JSON.stringify({ mcpServers }, null, 2)}\n`, "utf8")
}

async function disabledTools(docsDir: string): Promise<string[] | undefined> {
    const settings = JSON.parse(await readFile(mcpSettingsPath(docsDir), "utf8")) as {
        mcpServers?: Record<string, { disabledAutoApprove?: string[] }>
    }
    return settings.mcpServers?.[APPROVAL_SERVER]?.disabledAutoApprove
}

async function openMcpConfigure(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Show MCP Servers", exact: true }).click()
    await sidebar.getByRole("button", { name: "Go to MCP server settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "MCP Servers", exact: true })).toBeVisible()
    await expect(sidebar.getByText("Configure MCP Servers", { exact: true })).toBeVisible()
}

async function returnToChat(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
}

async function closeTask(sidebar: Frame): Promise<void> {
    const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await expect(close).toBeVisible()
    await close.click()
    await expect(close).toHaveCount(0)
    const input = sidebar.getByTestId("chat-input")
    await expectComposerPlaceholder(input, "Type your task here...")
    await expectComposerText(input, "")
}

async function sendTask(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled()
    await input.fill(text)
    await sidebar.getByTestId("send-button").click()
    // Four parallel VS Code windows make the first render slower than the default 5s assertion budget.
    await expect(sidebar.getByText(text, { exact: true }).first()).toBeVisible()
}

async function waitForMcp(sidebar: Frame, name: string): Promise<void> {
    const show = sidebar.getByRole("button", { name: "Show MCP Servers", exact: true })
    await expect(show).toBeVisible()
    await show.click()
    await expect(sidebar.getByText(name, { exact: true })).toBeVisible()
    const hide = sidebar.getByRole("button", { name: "Hide MCP Servers", exact: true })
    await expect(hide).toBeVisible()
    await hide.click()
}

async function checkStdioReuse(sidebar: Frame, server: ClineApiServerMock, userDataDir: string): Promise<void> {
    const countSpawns = async () =>
        (await E2ETestHelper.readDlineOutput(userDataDir))
            .split(/\r?\n/)
            .filter((line) => line.includes(`[MCP ${STABLE_SERVER}] spawning:`)).length
    const first = "Create the first stable MCP lifecycle task."
    const second = "Create the second stable MCP lifecycle task."
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: "call_lifecycle_first",
            name: "attempt_completion",
            arguments: { result: "E2E_LIFECYCLE_FIRST_DONE" },
            expectedRequestIncludes: [first],
        },
        {
            type: "tool",
            id: "call_lifecycle_second",
            name: "attempt_completion",
            arguments: { result: "E2E_LIFECYCLE_SECOND_DONE" },
            expectedRequestIncludes: [second],
        },
    )
    await waitForMcp(sidebar, STABLE_SERVER)
    await expect.poll(countSpawns).toBe(1)
    await openMcpConfigure(sidebar)
    await returnToChat(sidebar)
    await expect.poll(countSpawns).toBe(1)

    await sendTask(sidebar, first)
    await expect(sidebar.getByText("E2E_LIFECYCLE_FIRST_DONE", { exact: false }).last()).toBeVisible()
    await expect.poll(countSpawns).toBe(1)
    await closeTask(sidebar)
    await waitForMcp(sidebar, STABLE_SERVER)
    await expect.poll(countSpawns).toBe(1)

    await sendTask(sidebar, second)
    await expect(sidebar.getByText("E2E_LIFECYCLE_SECOND_DONE", { exact: false }).last()).toBeVisible()
    await expect.poll(countSpawns).toBe(1)
    expect(server.getMockConsumptions("openai-compatible-chat").map((entry) => entry.contractError)).toEqual([
        undefined,
        undefined,
    ])
    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    await closeTask(sidebar)
}

async function checkMarketplace(app: ElectronApplication, sidebar: Frame, testInfo: TestInfo): Promise<void> {
    await openMcpConfigure(sidebar)
    const marketplace = sidebar.getByRole("button", { name: "Marketplace", exact: true })
    await marketplace.click()
    // Keystrokes cross renders to catch a fetch loop unmounting the search field.
    const search = sidebar.locator('vscode-text-field[placeholder="Search MCPs..."] input')
    await expect(search).toBeVisible()
    await search.click()
    await sidebar.page().keyboard.type("filesystem", { delay: 60 })
    await expect(search).toHaveValue("filesystem")
    await expect(marketplace).toBeVisible()

    const layout = await marketplace.evaluate((tabButton) => {
        function scrollParent(element: Element): HTMLElement | null {
            for (let parent = element.parentElement; parent; parent = parent.parentElement) {
                const overflow = getComputedStyle(parent).overflowY
                if (overflow === "auto" || overflow === "scroll") return parent
            }
            return null
        }
        const tabs = tabButton.parentElement
        const input = document.querySelector('vscode-text-field[placeholder="Search MCPs..."]')
        const content = input ? scrollParent(input) : null
        return {
            tabsPresent: tabs !== null,
            searchPresent: input !== null,
            tabsOutsideScroll: tabs !== null && scrollParent(tabs) === null,
            contentOverflow: content && getComputedStyle(content).overflowY,
            contentContainsTabs: content !== null && tabs !== null && content.contains(tabs),
        }
    })
    expect(layout).toEqual({
        tabsPresent: true,
        searchPresent: true,
        tabsOutsideScroll: true,
        contentOverflow: "auto",
        contentContainsTabs: false,
    })
    await sidebar.getByRole("button", { name: "Configure", exact: true }).click()
    await expect(sidebar.getByText("Configure MCP Servers", { exact: true })).toBeVisible()
    await marketplace.click()
    await expect(search).toBeVisible()
    const screenshot = testInfo.outputPath("mcp-marketplace-view.png")
    await captureRegion(app, sidebar.locator("body"), screenshot)
    await testInfo.attach("mcp-marketplace-view", { path: screenshot, contentType: "image/png" })
    await returnToChat(sidebar)
}

async function selectResponses(sidebar: Frame): Promise<void> {
    const model = sidebar.getByRole("button", { name: "Select model" })
    if ((await model.innerText()).trim() === E2E_PROFILE_NAMES.mockOpenAiResponses) return
    await model.click()
    await sidebar.getByRole("option").filter({ hasText: E2E_PROFILE_NAMES.mockOpenAiResponses }).click()
    await expect(model).toHaveText(E2E_PROFILE_NAMES.mockOpenAiResponses)
}

async function setGlobalApproval(sidebar: Frame, enabled: boolean): Promise<void> {
    const label = "Use MCP servers"
    await sidebar.getByLabel("Open auto-approve settings").click()
    const checkbox = sidebar.locator("vscode-checkbox").filter({ hasText: label })
    await expect(checkbox).toHaveCount(1)
    const checked = () => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
    if ((await checked()) !== enabled) await sidebar.getByText(label, { exact: true }).click()
    await expect.poll(checked).toBe(enabled)
    await sidebar.getByLabel("Close auto-approve settings").click()
}

async function openToolApproval(sidebar: Frame) {
    await openMcpConfigure(sidebar)
    const row = sidebar.getByText(APPROVAL_SERVER, { exact: true }).filter({ visible: true })
    await expect(row).toHaveCount(1)
    await row.click()
    await expect(sidebar.getByText("Tools (1)", { exact: true })).toBeVisible()
    const checkbox = sidebar.locator(`vscode-checkbox[data-tool="${ECHO_TOOL}"]`)
    await expect(checkbox).toHaveCount(1)
    // The toolkit updates aria-checked asynchronously after mounting the row.
    const checked = () => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
    return { checkbox, checked }
}

interface EchoScenario {
    readonly call: string
    readonly value: string
    readonly result: string
    readonly chunks?: readonly string[]
}

function enqueueEcho(server: ClineApiServerMock, scenario: EchoScenario): void {
    server.enqueueResponses(
        RESPONSES,
        {
            type: "tool",
            id: scenario.call,
            name: "use_mcp_tool",
            arguments: {
                server_name: APPROVAL_SERVER,
                tool_name: ECHO_TOOL,
                arguments: JSON.stringify({ value: scenario.value }),
            },
        },
        {
            type: "tool",
            id: `${scenario.call}_completion`,
            name: "attempt_completion",
            arguments: { result: scenario.result },
            expectedToolResults: (scenario.chunks ?? [scenario.value]).map((contentIncludes) => ({
                callId: scenario.call,
                contentIncludes,
            })),
        },
    )
}

function expectEchoRequests(server: ClineApiServerMock, tools: readonly string[]): void {
    const consumed = server.getMockConsumptions(RESPONSES)
    expect(consumed.map((entry) => entry.toolName)).toEqual(tools)
    for (const request of consumed) expect(request.contractError).toBeUndefined()
}

async function approveEcho(sidebar: Frame, server: ClineApiServerMock, requestCount: number): Promise<void> {
    const approve = sidebar.getByText("Approve", { exact: true })
    await expect(approve).toBeVisible()
    expect(server.getRequestCount(RESPONSES)).toBe(requestCount)
    await approve.click()
}

async function checkGlobalGate(sidebar: Frame, server: ClineApiServerMock, docsDir: string): Promise<void> {
    await setGlobalApproval(sidebar, false)
    const { checked } = await openToolApproval(sidebar)
    // Without an explicit per-tool grant the tool stays denied by default.
    await expect.poll(checked).toBe(false)
    expect(await disabledTools(docsDir)).toBeUndefined()
    await returnToChat(sidebar)
    server.resetOpenAiMock()
    const result = "E2E_MCP_GLOBAL_GATE_DONE"
    enqueueEcho(server, { call: "call_mcp_global_gate", value: "E2E_MCP_GLOBAL_GATE", result })
    await sendTask(sidebar, "Use the MCP echo tool only after I approve the global gate.")
    await approveEcho(sidebar, server, 1)
    await expect(sidebar.getByText(result, { exact: false }).last()).toBeVisible()
    expectEchoRequests(server, ["use_mcp_tool", "attempt_completion"])
    await closeTask(sidebar)
}

async function checkToolGate(sidebar: Frame, server: ClineApiServerMock, docsDir: string): Promise<void> {
    await setGlobalApproval(sidebar, true)
    const allowed = await openToolApproval(sidebar)
    await expect.poll(allowed.checked).toBe(false)
    await allowed.checkbox.focus()
    await allowed.checkbox.press("Space")
    await expect.poll(allowed.checked).toBe(true)
    await expect.poll(() => disabledTools(docsDir)).toEqual([])
    await returnToChat(sidebar)
    server.resetOpenAiMock()
    const result = "E2E_MCP_TOOL_OPT_IN_DONE"
    enqueueEcho(server, {
        call: "call_mcp_default_allowed",
        value: "E2E_MCP_AGGREGATE",
        result,
        chunks: ["E2E_MCP_AGGREGATE_FIRST", "E2E_MCP_AGGREGATE_SECOND"],
    })
    await sendTask(sidebar, "Use the configured MCP echo tool without asking me first.")
    await expect(sidebar.getByText(result, { exact: false }).last()).toBeVisible()
    await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
    await sidebar.getByRole("button", { name: "Expand MCP call" }).click()
    await expect(sidebar.getByTestId("mcp-request-card")).toHaveCount(1)
    await expect(sidebar.getByText(`Dline is using the ${APPROVAL_SERVER} MCP server:`, { exact: true })).toBeVisible()
    await expect(sidebar.getByText(`Dline wants to use the ${APPROVAL_SERVER} MCP server:`, { exact: true })).toHaveCount(0)
    const group = sidebar.getByTestId("mcp-response-group")
    await expect(group).toHaveCount(1)
    await expect(group.getByTestId("mcp-response-card")).toHaveCount(1)
    await expect(sidebar.getByTestId("mcp-response-card")).toHaveCount(1)
    await expect(group).toContainText("E2E_MCP_AGGREGATE_FIRST")
    await expect(group).toContainText("E2E_MCP_AGGREGATE_SECOND")
    expectEchoRequests(server, ["use_mcp_tool", "attempt_completion"])

    const { checkbox, checked } = await openToolApproval(sidebar)
    await expect.poll(checked).toBe(true)
    await checkbox.focus()
    await checkbox.press("Space")
    await expect.poll(checked).toBe(false)
    await expect.poll(() => disabledTools(docsDir)).toEqual([ECHO_TOOL])
    await returnToChat(sidebar)
    await closeTask(sidebar)

    const disabled = "E2E_MCP_DISABLED_DONE"
    enqueueEcho(server, { call: "call_mcp_disabled_waiting", value: "E2E_MCP_DISABLED_WAITING", result: disabled })
    await sendTask(sidebar, "Use the MCP echo tool and wait for explicit approval.")
    await approveEcho(sidebar, server, 3)
    await expect(sidebar.getByText(disabled, { exact: false }).last()).toBeVisible()
    expectEchoRequests(server, ["use_mcp_tool", "attempt_completion", "use_mcp_tool", "attempt_completion"])
}

e2e(
    "MCP - reuses healthy stdio, keeps Marketplace usable, and applies both approval gates",
    async ({ dlineDocsDir, helper, openVSCode, server, userDataDir, workspaceDir }, testInfo) => {
        e2e.setTimeout(240_000)
        await configureStdio(dlineDocsDir, STABLE_SERVER)
        const app = await openVSCode(workspaceDir)
        try {
            const { sidebar } = await openSidebar(app, helper)
            await e2e.step("opening MCP settings and switching tasks does not respawn healthy stdio", () =>
                checkStdioReuse(sidebar, server, userDataDir),
            )
            await e2e.step("Marketplace keeps the search field mounted and confines scrolling to the content", () =>
                checkMarketplace(app, sidebar, testInfo),
            )
            await configureStdio(dlineDocsDir, APPROVAL_SERVER)
            await waitForMcp(sidebar, APPROVAL_SERVER)
            await selectResponses(sidebar)
            await e2e.step("disabling global MCP auto-approval overrides an allowed tool", () =>
                checkGlobalGate(sidebar, server, dlineDocsDir),
            )
            await e2e.step("explicit tool opt-in aggregates the response and explicit tool opt-out persists", () =>
                checkToolGate(sidebar, server, dlineDocsDir),
            )
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await quitElectronHost(app)
        }
    },
)
