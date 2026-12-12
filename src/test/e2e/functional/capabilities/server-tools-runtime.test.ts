import { access, chmod, mkdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock, MockApiConsumption, MockApiTarget } from "@e2e/fixtures/server"
import { getE2EMockProviderBaseUrl } from "@e2e/fixtures/server/api"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerPlaceholder, expectComposerText } from "@e2e/utils/composer"
import { type FunctionalStep, functionalJourney } from "@e2e/utils/functional-steps"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { seedLegacyHostedWebApproval } from "@e2e/utils/legacy-hosted-approval"
import {
    readTaskConversation,
    readTaskUiMessages,
    readTaskUiMessagesText,
    snapshotTaskIds,
    waitForNewTaskId,
    waitForTaskRelease,
} from "@e2e/utils/task-instance-store"
import { prepareWebFetchBrowser, webFetchE2e } from "@e2e/utils/web-fetch-browser-fixture"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { ServerTool } from "@shared/proto/dline/models/metadata"
import type { ElectronApplication } from "playwright"

type StoredWebToolsMode =
    | "WEB_TOOLS_MODE_AUTO"
    | "WEB_TOOLS_MODE_FORCE_LOCAL"
    | "WEB_TOOLS_MODE_FORCE_OFF"
    | "WEB_TOOLS_MODE_FORCE_REMOTE"

interface StoredProviderConfiguration {
    capabilities?: {
        maxTokens?: number
        contextWindow?: number
        supportsTools?: boolean
    }
    disabledServerTools?: ServerTool[]
    [key: string]: unknown
}

interface StoredProfile {
    name: string
    provider: string
    webToolsMode?: StoredWebToolsMode
    modelInfo?: { capabilities?: { tools?: ServerTool[]; [key: string]: unknown }; [key: string]: unknown }
    openai?: StoredProviderConfiguration
    anthropic?: StoredProviderConfiguration
    claudeCode?: StoredProviderConfiguration
    [key: string]: unknown
}

interface SearchMechanisms {
    hosted: unknown[]
    local: unknown[]
}

const profilesPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "api_profiles.json")
const settingsPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "settings.json")

async function attachHostedWebScreenshot(page: Page, name: string): Promise<void> {
    const testInfo = e2e.info()
    const screenshotPath = testInfo.outputPath(`${name}.png`)
    await page.screenshot({ path: screenshotPath, fullPage: false, timeout: 5_000 }).catch(() => undefined)
    if (
        await access(screenshotPath)
            .then(() => true)
            .catch(() => false)
    ) {
        await testInfo.attach(name, { path: screenshotPath, contentType: "image/png" })
    }
}

async function attachHostedWebResumeEvidence(
    page: Page,
    dlineDir: string,
    dlineDocsDir: string,
    userDataDir: string,
    taskId: string,
    name: string,
): Promise<void> {
    await attachHostedWebScreenshot(page, name)
    const testInfo = e2e.info()
    const journalConversation = `${JSON.stringify(await readTaskConversation(dlineDocsDir, taskId), null, 2)}\n`
    const uiMessages = await readTaskUiMessagesText(dlineDocsDir, taskId)
    const settings = await E2ETestHelper.waitForValue(async () => {
        const content = await readFile(settingsPath(dlineDir), "utf8").catch(() => undefined)
        if (!content) return undefined
        const parsed = JSON.parse(content) as { autoApprovalSettings?: { actions?: { useWeb?: boolean } } }
        return parsed.autoApprovalSettings?.actions?.useWeb === false ? content : undefined
    }, 30_000)
    const outputLog = await E2ETestHelper.readDlineOutput(userDataDir)
    for (const evidence of [
        { fileName: `${name}-journal-conversation.json`, content: journalConversation, contentType: "application/json" },
        { fileName: `${name}-ui_messages.jsonl`, content: uiMessages, contentType: "application/x-ndjson" },
        { fileName: `${name}-settings.json`, content: settings, contentType: "application/json" },
        { fileName: `${name}-dline-output.log`, content: outputLog, contentType: "text/plain" },
    ]) {
        const evidencePath = testInfo.outputPath(evidence.fileName)
        await writeFile(evidencePath, evidence.content, "utf8")
        await testInfo.attach(evidence.fileName, { path: evidencePath, contentType: evidence.contentType })
    }
}

async function prepareRuntimeProfile(
    dlineDir: string,
    profileName: string,
    options: {
        apiFormat?: "OPENAI_CHAT" | "OPENAI_RESPONSES"
        baseUrl?: string
        modelId?: string
        enabled: boolean
        mode: StoredWebToolsMode
        supportsWebSearch?: boolean
    },
): Promise<void> {
    const profiles = JSON.parse(await readFile(profilesPath(dlineDir), "utf8")) as StoredProfile[]
    const profile = profiles.find((candidate) => candidate.name === profileName)
    if (!profile) throw new Error(`Missing E2E profile: ${profileName}`)

    profile.webToolsMode = options.mode
    if (options.baseUrl) profile.baseUrl = options.baseUrl
    if (options.modelId) profile.modelId = options.modelId
    const providerKey =
        profile.provider === "anthropic"
            ? "anthropic"
            : profile.provider === "claude-code"
              ? "claudeCode"
              : profile.provider === "deepseek"
                ? "deepseek"
                : "openai"
    const provider = (profile[providerKey] ?? {}) as StoredProviderConfiguration
    if (options.apiFormat) provider.apiFormat = options.apiFormat
    if (options.supportsWebSearch !== undefined) {
        provider.capabilities = {
            maxTokens: provider.capabilities?.maxTokens ?? 8_192,
            contextWindow: provider.capabilities?.contextWindow ?? 131_072,
            supportsTools: true,
            ...provider.capabilities,
        }
        // The model declares what it can do; the profile only records what the user
        // turned off. Writing "no hosted search" as an empty declaration would make
        // the capability itself disappear instead of switching the route.
        //
        // Stored profiles carry proto enum numbers, and the runtime ignores any
        // non-numeric entry, so the fixture has to use ServerTool values here.
        // Stored metadata is trusted only for the selected model identity, so it must
        // carry that id or the runtime rejects it as stale.
        profile.modelInfo = {
            ...profile.modelInfo,
            id: profile.modelId,
            capabilities: { ...profile.modelInfo?.capabilities, tools: [ServerTool.WEB_SEARCH] },
        }
        provider.disabledServerTools = options.supportsWebSearch ? [] : [ServerTool.WEB_SEARCH]
    }
    profile[providerKey] = provider
    await writeFile(profilesPath(dlineDir), `${JSON.stringify(profiles, null, 2)}\n`, "utf8")

    const settings = JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
    settings.actModeProfile = profileName
    settings.planModeProfile = profileName
    settings.clineWebToolsEnabled = options.enabled
    await writeFile(settingsPath(dlineDir), `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

async function openSidebar(
    openVSCode: (workspacePath: string) => Promise<ElectronApplication>,
    workspaceDir: string,
    helper: E2ETestHelper,
): Promise<{ app: ElectronApplication; page: Page; sidebar: Frame }> {
    const app = await openVSCode(workspaceDir)
    try {
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await helper.signin(sidebar)
        return { app, page, sidebar }
    } catch (error) {
        await closeElectronHost(app)
        throw error
    }
}

async function configureSearxngSearch(dlineDir: string, serverBaseUrl: string): Promise<void> {
    const settings = JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
    settings.clineWebToolsEnabled = true
    settings.localWebSearchEngine = "searxng"
    settings.searxngSearchUrl = `${serverBaseUrl}/mock/searxng`
    await writeFile(settingsPath(dlineDir), `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

async function configureNormalApprovalMode(dlineDir: string): Promise<void> {
    const settings = JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
    const autoApprovalSettings = (settings.autoApprovalSettings ?? {}) as Record<string, unknown>
    const actions = (autoApprovalSettings.actions ?? {}) as Record<string, unknown>
    settings.yoloModeToggled = false
    settings.autoApproveAllToggled = false
    settings.autoApprovalSettings = {
        ...autoApprovalSettings,
        actions: { ...actions, useWeb: false },
    }
    await writeFile(settingsPath(dlineDir), `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

async function configureCancelingPreToolUseHook(
    dlineDir: string,
    workspaceDir: string,
    errorMessage: string,
    delaySeconds = 0,
): Promise<void> {
    const hooksDir = path.join(workspaceDir, ".agents", "hooks")
    await mkdir(hooksDir, { recursive: true })
    const output = JSON.stringify({ cancel: true, errorMessage })
    await writeCancelingPreToolUseHookScript(hooksDir, output, delaySeconds)

    const settings = JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
    settings.hooksEnabled = true
    await writeFile(settingsPath(dlineDir), `${JSON.stringify(settings, null, 2)}\n`, "utf8")
}

/**
 * Hook discovery is platform-specific: Windows runs `PreToolUse.ps1` through PowerShell, while Unix runs an
 * extensionless executable `PreToolUse`. The Unix script drains stdin first so the host's input write never
 * races the process exit.
 */
async function writeCancelingPreToolUseHookScript(hooksDir: string, output: string, delaySeconds: number): Promise<void> {
    if (process.platform === "win32") {
        const delay = delaySeconds > 0 ? `Start-Sleep -Seconds ${delaySeconds}\n` : ""
        await writeFile(path.join(hooksDir, "PreToolUse.ps1"), `${delay}Write-Output '${output}'\n`, "utf8")
        return
    }
    const quotedOutput = `'${output.replaceAll("'", `'\\''`)}'`
    const delay = delaySeconds > 0 ? `sleep ${delaySeconds}\n` : ""
    const hookPath = path.join(hooksDir, "PreToolUse")
    await writeFile(hookPath, `#!/bin/sh\ncat > /dev/null\n${delay}printf '%s\\n' ${quotedOutput}\n`, "utf8")
    await chmod(hookPath, 0o755)
}

async function sendTask(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await input.fill(text)
    await sidebar.getByTestId("send-button").click()
    await expect(sidebar.getByText(text, { exact: true }).first()).toBeVisible()
}

async function closeCurrentTask(sidebar: Frame): Promise<void> {
    const closeButton = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await expect(closeButton).toBeVisible()
    await closeButton.click()
    await expectComposerPlaceholder(sidebar.getByTestId("chat-input"), "Type your task here...")
    await expect(closeButton).toHaveCount(0)
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
}

/**
 * Return the shared launch to the state the next step starts from: no running
 * task, no "What's New" modal, and an empty composer the next step can type
 * into.
 *
 * A step that stops on a pending approval dismisses it first: the approval
 * belongs to that step's task, and closing the task underneath it would leave
 * the decision for the next step to answer.
 */
async function finishStep(sidebar: Frame, options: { pendingApproval?: boolean } = {}): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    // A draft of this step would hide cancel behind the queue action.
    await input.fill("")
    if (options.pendingApproval) {
        // A step that stops on a tool approval holds an undecided card, not a streaming reply, so
        // dismissing it means answering that card. Only fall back to the composer cancel action
        // when the approval already resolved into a running request.
        const reject = sidebar.getByText("Reject", { exact: true })
        if (await reject.isVisible()) {
            await reject.click()
            await expect(reject).toHaveCount(0)
        } else {
            const footer = sidebar.getByRole("contentinfo")
            const cancel = footer.locator('[data-testid="send-button"][data-action="cancel"]')
            await expect(cancel).toBeVisible()
            await cancel.click()
            await expect(footer.locator('[data-testid="send-button"][data-action="resume"]')).toBeVisible()
        }
    }
    await closeCurrentTask(sidebar)
    await expect(input).toBeEnabled()
    await expectComposerText(input, "")
}

async function reopenTask(sidebar: Frame, taskText: string): Promise<void> {
    const historyTask = sidebar.getByText(taskText, { exact: true }).last()
    await expect(historyTask).toBeVisible()
    await historyTask.click()
    await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible()
    await expect(sidebar.getByText(taskText, { exact: true }).first()).toBeVisible()
}

async function setAutoApproveAction(sidebar: Frame, label: string, enabled: boolean, dlineDir?: string): Promise<void> {
    await sidebar.getByLabel("Open auto-approve settings").click()
    const checkbox = sidebar.locator("vscode-checkbox").filter({ hasText: label })
    await expect(checkbox).toHaveCount(1)
    const isChecked = () => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
    if ((await isChecked()) !== enabled) {
        await sidebar.getByText(label, { exact: true }).click()
    }
    await expect.poll(isChecked).toBe(enabled)
    await sidebar.getByLabel("Close auto-approve settings").click()

    if (dlineDir) {
        const actionKey = label === "Use Web" ? "useWeb" : label === "Use the browser" ? "useBrowser" : undefined
        if (!actionKey) throw new Error(`Unsupported persisted auto-approve action: ${label}`)
        await expect
            .poll(async () => {
                const content = await readFile(settingsPath(dlineDir), "utf8").catch(() => undefined)
                if (!content) return undefined
                const parsed = JSON.parse(content) as {
                    autoApprovalSettings?: { actions?: Record<string, boolean | undefined> }
                }
                return parsed.autoApprovalSettings?.actions?.[actionKey]
            })
            .toBe(enabled)
    }
}

/**
 * Assert the 40vh height budget of a tool card region.
 *
 * The bounded element differs per card: the Web Fetch card keeps its toggle
 * bar outside and bounds only the expanded results region, which scrolls,
 * while the Web Search card caps itself and lets its results region scroll.
 * Only the height budget is shared, so that is what this checks.
 */
async function expect40VhCard(card: Locator, shouldScroll = false): Promise<void> {
    await expect(card).toBeVisible()
    const metrics = await card.evaluate((element) => ({
        className: element.className,
        maxHeight: getComputedStyle(element).maxHeight,
        overflowY: getComputedStyle(element).overflowY,
        clientHeight: element.clientHeight,
        scrollHeight: element.scrollHeight,
        viewportHeight: window.innerHeight,
    }))
    expect(["auto", "hidden"]).toContain(metrics.overflowY)
    expect(metrics.clientHeight).toBeLessThanOrEqual(metrics.viewportHeight * 0.4 + 1)
    if (shouldScroll && metrics.overflowY === "auto") {
        expect(metrics.scrollHeight).toBeGreaterThan(metrics.clientHeight)
    }
    expect(Number.parseFloat(metrics.maxHeight)).toBeCloseTo(metrics.viewportHeight * 0.4, 0)
}

function searchMechanisms(consumption: MockApiConsumption): SearchMechanisms {
    const body = consumption.requestBody as { tools?: Array<Record<string, unknown>> }
    const hosted: unknown[] = []
    const local: unknown[] = []
    for (const tool of body.tools ?? []) {
        const type = tool.type
        const name = tool.name
        const functionName = (tool.function as { name?: unknown } | undefined)?.name
        // Match any dated hosted search revision: pinning one version here would make
        // a version bump look like "no hosted search" instead of failing outright.
        if (type === "web_search" || (typeof type === "string" && /^web_search_\d{8}$/.test(type))) hosted.push(tool)
        if (
            (type === "function" && (functionName === "web_search" || name === "web_search")) ||
            (type === undefined && name === "web_search")
        ) {
            local.push(tool)
        }
    }
    return { hosted, local }
}

function expectSingleSearchRoute(consumption: MockApiConsumption, expected: "hosted" | "local" | "none"): void {
    const mechanisms = searchMechanisms(consumption)
    expect(mechanisms.hosted).toHaveLength(expected === "hosted" ? 1 : 0)
    expect(mechanisms.local).toHaveLength(expected === "local" ? 1 : 0)
    expect(mechanisms.hosted.length + mechanisms.local.length).toBeLessThanOrEqual(1)
}

function expectIsolatedDirectories(dlineDir: string, dlineHomeDir: string, dlineDocsDir: string): void {
    expect(path.resolve(dlineHomeDir)).toBe(path.resolve(dlineDir))
    expect(path.resolve(dlineDocsDir)).not.toBe(path.resolve(dlineDir))
}

async function expectHostedLifecycle(
    sidebar: Frame,
    query: string,
    result: { title: string; url: string; snippet?: string },
): Promise<Locator> {
    await expect(sidebar.getByText("Dline searched the web for:", { exact: true })).toBeVisible()
    const card = sidebar.getByTestId("web-search-card").filter({ hasText: query })
    await expect(card).toHaveCount(1)
    await expect(card.getByText(query, { exact: true })).toBeVisible()
    const toggle = card.getByTestId("web-search-details-toggle")
    await expect(toggle).toHaveAttribute("aria-expanded", "false")
    await expect(card.getByTestId("web-search-results")).toHaveCount(0)
    await expect(card.getByText(result.title, { exact: true })).toHaveCount(0)
    await toggle.click()
    await expect(toggle).toHaveAttribute("aria-expanded", "true")
    await expect(card.getByText(result.title, { exact: true })).toBeVisible()
    await expect(card.getByText(result.url, { exact: true })).toBeVisible()
    if (result.snippet) {
        await expect(card.getByText(result.snippet, { exact: true })).toBeVisible()
    }
    await expect40VhCard(card)
    return card
}

/**
 * What one step of a shared launch gets to work with.
 *
 * The launch belongs to the test body, because `openVSCode` starts an Electron
 * process and its activation cost is what a journey exists to pay once.
 */
interface RuntimeJourney {
    readonly server: ClineApiServerMock
    readonly page: Page
    readonly sidebar: Frame
    readonly dlineDir: string
    readonly dlineHomeDir: string
    readonly dlineDocsDir: string
    readonly userDataDir: string
    /**
     * Assert the launch's output log reports no unexpected error.
     *
     * The log spans every step of the launch, so a pattern an earlier step
     * accepted has to stay accepted for all the steps after it.
     */
    readonly acceptErrors: (extra?: readonly RegExp[]) => Promise<void>
}

type StepFactory = (journey: RuntimeJourney) => FunctionalStep

/** Build a step from the behavior it proves. */
function step(name: string, run: (journey: RuntimeJourney) => Promise<void>): StepFactory {
    return (journey) => ({ name, run: () => run(journey) })
}

/** The fixtures a test body hands a journey so it can open its single window. */
interface LaunchFixtures {
    readonly openVSCode: (workspacePath: string) => Promise<ElectronApplication>
    readonly workspaceDir: string
    readonly helper: E2ETestHelper
    readonly server: ClineApiServerMock
    readonly dlineDir: string
    readonly dlineHomeDir: string
    readonly dlineDocsDir: string
    readonly userDataDir: string
}

/**
 * Open one VS Code window and run the journey's steps inside it.
 *
 * `timeoutMs` is the sum of the budgets the scenarios had while each one paid
 * for its own launch, so a step keeps the time it always needed.
 */
async function launchJourney(fixtures: LaunchFixtures, steps: readonly StepFactory[], timeoutMs: number): Promise<void> {
    // The budget also has to cover the launch itself, so it is raised before the window opens.
    e2e.setTimeout(timeoutMs)
    let app: ElectronApplication | undefined
    let allowances: readonly RegExp[] = []
    try {
        const opened = await openSidebar(fixtures.openVSCode, fixtures.workspaceDir, fixtures.helper)
        app = opened.app
        const journey: RuntimeJourney = {
            server: fixtures.server,
            page: opened.page,
            sidebar: opened.sidebar,
            dlineDir: fixtures.dlineDir,
            dlineHomeDir: fixtures.dlineHomeDir,
            dlineDocsDir: fixtures.dlineDocsDir,
            userDataDir: fixtures.userDataDir,
            acceptErrors: async (extra = []) => {
                allowances = [...allowances, ...extra]
                await E2ETestHelper.expectNoUnexpectedDlineErrors(fixtures.userDataDir, [...allowances])
            },
        }
        await functionalJourney(
            steps.map((factory) => factory(journey)),
            { timeoutMs },
        )
    } finally {
        await closeElectronHost(app)
    }
}

/** The two Web Fetch clients that must reach a page without a Dline login. */
interface WebFetchLoginCase {
    readonly title: string
    readonly target: MockApiTarget
    readonly useBrowser: boolean
    readonly useWeb: boolean
}

const WEB_FETCH_NO_LOGIN_CASES = {
    chat: {
        title: "OpenAI Chat",
        target: "openai-compatible-chat",
        useBrowser: true,
        useWeb: false,
    },
    responses: {
        title: "OpenAI Responses",
        target: "openai-compatible-responses",
        useBrowser: false,
        useWeb: true,
    },
} as const satisfies Record<string, WebFetchLoginCase>

/** An Anthropic-style provider that reports a hosted search through its own Messages transport. */
interface HostedScenario {
    readonly label: string
    readonly target: MockApiTarget
    readonly marker: string
}

const HOSTED_SCENARIOS = {
    anthropic: {
        label: "Anthropic",
        target: "anthropic-messages",
        marker: "ANTHROPIC",
    },
    claudeCode: {
        label: "Claude Code",
        target: "claude-code-messages",
        marker: "CLAUDE_CODE",
    },
} as const satisfies Record<string, HostedScenario>

/** A configuration in which no search mechanism may reach the provider. */
interface NoSearchScenario {
    readonly title: string
    readonly target: MockApiTarget
    readonly enabled: boolean
    readonly mode: StoredWebToolsMode
}

const NO_SEARCH_SCENARIOS = {
    webToolsOff: {
        title: "the global Web Tools switch is off",
        target: "openai-compatible-responses",
        enabled: false,
        mode: "WEB_TOOLS_MODE_AUTO",
    },
    providerOff: {
        title: "the provider mode is Off",
        target: "openai-compatible-chat",
        enabled: true,
        mode: "WEB_TOOLS_MODE_FORCE_OFF",
    },
    unsupportedForceRemote: {
        title: "Force Remote is selected for an unsupported transport",
        target: "openai-compatible-chat",
        enabled: true,
        mode: "WEB_TOOLS_MODE_FORCE_REMOTE",
    },
} as const satisfies Record<string, NoSearchScenario>

// -------------------------------------------------------------------------------------------
// OpenAI Responses + Auto + Web Tools on: one launch, six scenarios
// -------------------------------------------------------------------------------------------

const hostedFirstAnswerStep = step("Hosted Web Search answers the first turn without a Local Web approval", async (journey) => {
    expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
    const { dlineDocsDir, server, sidebar } = journey
    server.resetOpenAiMock()
    const tasksBefore = await snapshotTaskIds(dlineDocsDir)
    const query = "Dline OpenAI hosted search"
    const completion = "E2E_OPENAI_HOSTED_WEB_SEARCH_OK"
    server.enqueueResponses("openai-compatible-responses", {
        type: "hosted-web-search",
        id: "ws_openai_e2e",
        query,
        results: [
            {
                title: "OpenAI hosted result",
                url: "https://example.test/openai-hosted",
                snippet: "E2E_OPENAI_HOSTED_RESULT_SNIPPET",
            },
        ],
        followupTools: [{ id: "call_openai_hosted_done", name: "attempt_completion", arguments: { result: completion } }],
    })

    const taskText = "Use OpenAI provider-hosted search and finish the task."
    await sendTask(sidebar, taskText)
    const approveButton = sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })
    await expect.poll(() => server.getMockConsumptions("openai-compatible-responses").length).toBe(1)
    await expect(approveButton).toHaveCount(0)
    await expect(sidebar.getByText("Dline wants to search the web for:", { exact: true })).toHaveCount(0)
    expect(server.getSearxngSearchRequests()).toHaveLength(0)
    const [firstRequest] = server.getMockConsumptions("openai-compatible-responses")
    expect(firstRequest).toBeDefined()
    expectSingleSearchRoute(firstRequest, "hosted")
    expect(server.getSearxngSearchRequests()).toHaveLength(0)
    await expectHostedLifecycle(sidebar, query, {
        title: "OpenAI hosted result",
        url: "https://example.test/openai-hosted",
        snippet: "E2E_OPENAI_HOSTED_RESULT_SNIPPET",
    })
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
    expect(server.getMockConsumptions("openai-compatible-responses")).toHaveLength(1)

    const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)
    await closeCurrentTask(sidebar)
    await waitForTaskRelease(dlineDocsDir, taskId)
    const savedCards = (await readTaskUiMessages(dlineDocsDir, taskId)).flatMap((row) => {
        if (row.type !== "say" || row.say !== "tool" || !row.text) return []
        const tool = JSON.parse(row.text) as UiSayTool
        return tool.tool === "webSearch" && tool.path === query ? [tool] : []
    })
    expect(savedCards, "Hosted Web Search card persisted on close").toHaveLength(1)
    await reopenTask(sidebar, taskText)
    const restoredCard = sidebar.getByTestId("web-search-card").filter({ hasText: query })
    await expect(restoredCard).toHaveCount(1)
    const restoredToggle = restoredCard.getByTestId("web-search-details-toggle")
    await expect(restoredToggle).toHaveAttribute("aria-expanded", "false")
    await expect(restoredCard.getByText("OpenAI hosted result", { exact: true })).toHaveCount(0)
    await restoredToggle.click()
    await expect(restoredCard.getByText("OpenAI hosted result", { exact: true })).toBeVisible()
    await expect(restoredCard.getByText("https://example.test/openai-hosted", { exact: true })).toBeVisible()
    await expect(restoredCard.getByText("E2E_OPENAI_HOSTED_RESULT_SNIPPET", { exact: true })).toBeVisible()

    await journey.acceptErrors()
    await finishStep(sidebar)
})

const localWebApprovalToggleStep = step(
    "The Local Web approval toggle does not gate Hosted requests across turns",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { dlineDir, server, sidebar } = journey
        server.resetOpenAiMock()
        const ready = "E2E_HOSTED_APPROVAL_LEASE_READY"
        const approved = "E2E_HOSTED_APPROVAL_LEASE_APPROVED"
        const firstReply = "E2E_HOSTED_APPROVAL_LEASE_FIRST_REPLY"
        const secondReply = "E2E_HOSTED_APPROVAL_LEASE_SECOND_REPLY"
        const completion = "E2E_HOSTED_APPROVAL_LEASE_OK"
        server.enqueueResponses(
            "openai-compatible-responses",
            {
                type: "tool",
                id: "call_hosted_approval_lease_ready",
                name: "qna_respond",
                arguments: { response: ready },
            },
            {
                type: "tool",
                id: "call_hosted_approval_lease_approved",
                name: "qna_respond",
                arguments: { response: approved },
                expectedRequestIncludes: [firstReply],
            },
            {
                type: "tool",
                id: "call_hosted_approval_lease_done",
                name: "attempt_completion",
                arguments: { result: completion },
                expectedRequestIncludes: [secondReply],
            },
        )

        await setAutoApproveAction(sidebar, "Use Web", true, dlineDir)
        await sendTask(sidebar, "Keep working while Hosted Web remains independent from Local Web approval.")
        await expect(sidebar.getByText(ready, { exact: true })).toBeVisible()
        await expect.poll(() => server.getMockConsumptions("openai-compatible-responses").length).toBe(1)

        await setAutoApproveAction(sidebar, "Use Web", false, dlineDir)
        const input = sidebar.getByTestId("chat-input")
        await input.fill(firstReply)
        await input.press("Enter")

        const footer = sidebar.getByRole("contentinfo")
        const approveButton = footer.getByText("Approve", { exact: true })
        await expect(sidebar.getByText(approved, { exact: true })).toBeVisible()
        await expect.poll(() => server.getMockConsumptions("openai-compatible-responses").length).toBe(2)
        await expect(approveButton).toHaveCount(0)

        await input.fill(secondReply)
        await input.press("Enter")
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getMockConsumptions("openai-compatible-responses").length).toBe(3)
        await expect(approveButton).toHaveCount(0)
        await attachHostedWebScreenshot(journey.page, "hosted-web-local-toggle-independent")

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

const multiHostedActionStep = step(
    "Multiple hosted actions survive a task reopen with every result preserved",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { dlineDocsDir, server, sidebar } = journey
        server.resetOpenAiMock()
        const searchQuery = "Dline multi action hosted search"
        const secondQuery = "OpenAI Responses hosted actions"
        const openPageUrl = "https://example.test/open-page"
        const findPageUrl = "https://example.test/find-page"
        const findPattern = "E2E_FIND_IN_PAGE_PATTERN"
        const completion = "E2E_HOSTED_MULTI_ACTION_OK"
        server.enqueueResponses("openai-compatible-responses", {
            type: "hosted-web-search",
            query: searchQuery,
            results: [],
            actions: [
                {
                    id: "ws_multi_search",
                    action: {
                        type: "search",
                        queries: [searchQuery, secondQuery],
                        sources: [
                            { url: "https://example.test/shared", title: "Shared source title" },
                            { url: "https://example.test/source-only", title: "Source-only result" },
                        ],
                    },
                    results: [
                        { title: "", url: "https://example.test/shared", snippet: "E2E_SHARED_RESULT_SNIPPET" },
                        { title: "Result-only item", url: "https://example.test/result-only" },
                    ],
                },
                {
                    id: "ws_multi_open",
                    action: {
                        type: "open_page",
                        url: openPageUrl,
                        sources: [{ url: openPageUrl, title: "Opened page source" }],
                    },
                },
                {
                    id: "ws_multi_find",
                    action: {
                        type: "find_in_page",
                        url: findPageUrl,
                        pattern: findPattern,
                    },
                },
            ],
            followupTools: [{ id: "call_hosted_multi_done", name: "attempt_completion", arguments: { result: completion } }],
        })

        await setAutoApproveAction(sidebar, "Use Web", true)
        const taskText = "Use every OpenAI provider-hosted web action and preserve each result."
        const taskId = await startHostedTask(journey, taskText)

        await expect(sidebar.getByTestId("web-search-card")).toHaveCount(3)
        const searchCard = sidebar.getByTestId("web-search-card").filter({ hasText: searchQuery })
        const openPageCard = sidebar.getByTestId("web-search-card").filter({ hasText: openPageUrl })
        const findPageCard = sidebar.getByTestId("web-search-card").filter({ hasText: findPattern })
        await expect(searchCard).toHaveCount(1)
        await expect(searchCard.getByText(secondQuery, { exact: true })).toBeVisible()
        await expect(openPageCard).toHaveCount(1)
        await expect(openPageCard.getByText("Dline opened a web page:", { exact: true })).toBeVisible()
        await expect(findPageCard).toHaveCount(1)
        await expect(findPageCard.getByText("Dline searched within a web page:", { exact: true })).toBeVisible()
        await expect(findPageCard.getByText(findPageUrl, { exact: true })).toBeVisible()

        const searchToggle = searchCard.getByTestId("web-search-details-toggle")
        await expect(searchToggle).toHaveText("Show results (3)")
        await searchToggle.click()
        await expect(searchCard.getByText("Shared source title", { exact: true })).toBeVisible()
        await expect(searchCard.getByText("E2E_SHARED_RESULT_SNIPPET", { exact: true })).toBeVisible()
        await expect(searchCard.getByText("Result-only item", { exact: true })).toBeVisible()
        await expect(searchCard.getByText("Source-only result", { exact: true })).toBeVisible()
        await expect(sidebar.getByText("Provider-hosted web search", { exact: true })).toHaveCount(0)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        expect(server.getMockConsumptions("openai-compatible-responses")).toHaveLength(1)
        expectSingleSearchRoute(server.getMockConsumptions("openai-compatible-responses")[0], "hosted")
        expect(server.getSearxngSearchRequests()).toHaveLength(0)

        await closeCurrentTask(sidebar)
        await waitForTaskRelease(dlineDocsDir, taskId)
        const savedOperations = (await readTaskUiMessages(dlineDocsDir, taskId)).flatMap((row) => {
            if (row.type !== "say" || row.say !== "tool" || !row.text) return []
            const tool = JSON.parse(row.text) as UiSayTool
            return tool.tool === "webSearch" && tool.webSearch?.operation ? [tool.webSearch.operation.type] : []
        })
        expect(savedOperations.sort(), `Hosted actions persisted for task ${taskId}`).toEqual([
            "find_in_page",
            "open_page",
            "search",
        ])
        await reopenTask(sidebar, taskText)
        await expect(sidebar.getByTestId("web-search-card")).toHaveCount(3)
        const restoredSearchCard = sidebar.getByTestId("web-search-card").filter({ hasText: searchQuery })
        const restoredOpenPageCard = sidebar.getByTestId("web-search-card").filter({ hasText: openPageUrl })
        const restoredFindPageCard = sidebar.getByTestId("web-search-card").filter({ hasText: findPattern })
        await expect(restoredSearchCard).toHaveCount(1)
        await expect(restoredOpenPageCard.getByText("Dline opened a web page:", { exact: true })).toBeVisible()
        await expect(restoredFindPageCard.getByText("Dline searched within a web page:", { exact: true })).toBeVisible()
        const restoredToggle = restoredSearchCard.getByTestId("web-search-details-toggle")
        await expect(restoredToggle).toHaveText("Show results (3)")
        await restoredToggle.click()
        await expect(restoredSearchCard.getByText("Shared source title", { exact: true })).toBeVisible()
        await expect(restoredSearchCard.getByText("E2E_SHARED_RESULT_SNIPPET", { exact: true })).toBeVisible()
        await expect(restoredSearchCard.getByText("Source-only result", { exact: true })).toBeVisible()
        await expect(sidebar.getByText("Provider-hosted web search", { exact: true })).toHaveCount(0)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

const hostedRoutingFailureStep = step(
    "A hosted routing failure falls back to Local Web Search and replays its result",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const query = "Dline hosted function fallback search"
        const resultMarker = `E2E local result for ${query}`
        const completion = "E2E_HOSTED_FUNCTION_AUTO_LOCAL_FALLBACK_OK"
        server.enqueueResponses(
            "openai-compatible-responses",
            { type: "tool", id: "call_hosted_function_fallback", name: "web_search", arguments: { query } },
            {
                type: "tool",
                id: "call_hosted_function_fallback_done",
                name: "attempt_completion",
                arguments: { result: completion },
                expectedToolResults: [{ callId: "call_hosted_function_fallback", contentIncludes: resultMarker }],
            },
        )

        await setAutoApproveAction(sidebar, "Use Web", true)
        await sendTask(sidebar, "Use OpenAI hosted search, recover locally if the provider returns a function call, then finish.")
        // One call keeps one card: the local search that answers it also says why it ran.
        const fallbackCard = sidebar.getByTestId("web-search-card").filter({ hasText: query })
        await expect(fallbackCard.getByText("SearXNG (Dline)", { exact: true })).toBeVisible()
        await expect(fallbackCard).toHaveCount(1)
        await expect(fallbackCard.getByTestId("web-search-notice")).toHaveText(
            "OpenAI hosted Web Search returned a local web_search function call instead of a hosted search event; falling back to Dline local Web Search.",
        )
        await expect(sidebar.getByText("OpenAI Web Search (Hosted)", { exact: true })).toHaveCount(0)
        await expect(sidebar.getByText("Dline wants to search the web for:", { exact: true })).toHaveCount(0)
        await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
        const fallbackToggle = fallbackCard.getByTestId("web-search-details-toggle")
        await expect(fallbackToggle).toHaveAttribute("aria-expanded", "false")
        await fallbackToggle.click()
        await expect(fallbackCard.getByText(resultMarker, { exact: true })).toBeVisible()
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const consumptions = server.getMockConsumptions("openai-compatible-responses")
        expect(consumptions).toHaveLength(2)
        expectSingleSearchRoute(consumptions[0], "hosted")
        expect(consumptions[1].contractError).toBeUndefined()
        const [searchRequest] = server.getSearxngSearchRequests()
        expect(searchRequest).toMatchObject({ query, format: "json" })
        expect(JSON.stringify(consumptions[1].requestBody)).toContain(resultMarker)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

function webFetchWithoutLoginStep(testCase: WebFetchLoginCase): StepFactory {
    return step(`${testCase.title} executes local Web Fetch without a Cline login`, async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const url = `${server.baseUrl}/mock/web-fetch/page`
        const completion = `E2E_${testCase.target.toUpperCase().replaceAll("-", "_")}_WEB_FETCH_OK`
        server.enqueueResponses(
            testCase.target,
            {
                type: "tool",
                id: `call_${testCase.target}_web_fetch`,
                name: "web_fetch",
                arguments: {
                    url,
                    ...(testCase.target === "openai-compatible-chat" ? { prompt: "Legacy unused analysis input" } : {}),
                },
            },
            {
                type: "tool",
                id: `call_${testCase.target}_web_fetch_done`,
                name: "attempt_completion",
                arguments: { result: completion },
                expectedToolResults: [
                    {
                        callId: `call_${testCase.target}_web_fetch`,
                        contentIncludes: ["Dline local Web Fetch", url],
                    },
                ],
                expectedRequestExcludes: ["REMOVE_NAVIGATION", "REMOVE_SCRIPT"],
            },
        )

        await setAutoApproveAction(sidebar, "Use the browser", testCase.useBrowser)
        await setAutoApproveAction(sidebar, "Use Web", testCase.useWeb)
        await sendTask(sidebar, `Use ${testCase.title} local Web Fetch without signing in to Cline.`)
        if (testCase.useWeb) {
            await expect(sidebar.getByTestId("web-fetch-card").filter({ hasText: url })).toBeVisible()
            await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
        } else {
            await expect(sidebar.getByText("Dline wants to fetch content from this URL:", { exact: true })).toBeVisible()
            await sidebar.getByText("Approve", { exact: true }).click()
        }
        const fetchCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: url })
        await expect(fetchCard).toHaveCount(1)
        const fetchToggle = fetchCard.getByTestId("web-fetch-details-toggle")
        await expect(fetchToggle).toHaveAttribute("aria-expanded", "false")
        await expect(fetchCard.getByTestId("web-fetch-results")).toHaveCount(0)
        await fetchToggle.click()
        await expect(fetchToggle).toHaveAttribute("aria-expanded", "true")
        const fetchResults = fetchCard.getByTestId("web-fetch-results")
        await expect(fetchResults).toContainText("E2E\\_WEB\\_FETCH\\_PAGE\\_CONTENT\\_00")
        await expect(fetchResults).toContainText("E2E\\_WEB\\_FETCH\\_PAGE\\_CONTENT\\_31")
        await expect40VhCard(fetchResults, true)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const consumptions = server.getMockConsumptions(testCase.target)
        expect(consumptions).toHaveLength(2)
        expect(consumptions[1].contractError).toBeUndefined()
        const [pageRequest] = server.getWebFetchPageRequests()
        expect(pageRequest).toBeDefined()
        expect(pageRequest.authorization).toBeUndefined()
        expect(server.getWebFetchPageRequests()).toHaveLength(1)

        await journey.acceptErrors()
        await finishStep(sidebar)
    })
}

const legacyHostedApprovalResumeStep = step(
    "A legacy Hosted approval reopens inertly and Resume replays one persisted request",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { dlineDir, dlineDocsDir, page, server, sidebar, userDataDir } = journey
        server.resetOpenAiMock()
        // The evidence capture asserts the Local Web action is still switched off, which is
        // also what makes the migrated approval the only way this request may resume.
        await setAutoApproveAction(sidebar, "Use Web", false, dlineDir)
        const taskText = "Resume the one legacy Hosted Web request without sending on history reopen."
        const completion = "E2E_LEGACY_HOSTED_RESUME_OK"
        server.enqueueResponses(
            "openai-compatible-responses",
            { type: "error", status: 403, code: "e2e_legacy_hosted_fixture", message: "Legacy Hosted fixture failure" },
            {
                type: "tool",
                id: "call_legacy_hosted_resumed",
                name: "attempt_completion",
                arguments: { result: completion },
                expectedRequestIncludes: [taskText],
            },
            { type: "error", status: 500, code: "unexpected_legacy_hosted_replay", message: "Unexpected duplicate replay" },
        )

        const tasksBefore = await snapshotTaskIds(dlineDocsDir)
        await sendTask(sidebar, taskText)
        await expect(sidebar.locator('vscode-button[aria-label="Retry"]')).toBeVisible()
        await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(1)
        const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)
        await closeCurrentTask(sidebar)
        await seedLegacyHostedWebApproval(dlineDocsDir, taskId, taskText)

        // Reopening migrates the obsolete pre-send approval into an explicit Resume that
        // owns the persisted request, so no approval decision is left to replay.
        for (let reopen = 0; reopen < 2; reopen++) {
            await reopenTask(sidebar, taskText)
            await expect(
                sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]'),
            ).toBeVisible()
            await expect(sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })).toHaveCount(0)
            await page.waitForTimeout(750)
            expect(server.getRequestCount("openai-compatible-responses")).toBe(1)
            if (reopen === 0) await closeCurrentTask(sidebar)
        }

        await attachHostedWebResumeEvidence(page, dlineDir, dlineDocsDir, userDataDir, taskId, "legacy-hosted-resume")
        const resumeButton = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
        await resumeButton.click({ force: true })
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(2)
        const consumptions = server.getMockConsumptions("openai-compatible-responses")
        expect(consumptions).toHaveLength(2)
        expect(consumptions[1].contractError).toBeUndefined()
        expectSingleSearchRoute(consumptions[1], "hosted")
        expect(server.getSearxngSearchRequests()).toHaveLength(0)

        await journey.acceptErrors([/Legacy Hosted fixture failure/])
        await finishStep(sidebar)
    },
)

webFetchE2e(
    "ServerTool runtime - OpenAI Responses Auto keeps hosted search, local fallback, Web Fetch and legacy approval in one launch",
    async ({
        dlineDir,
        dlineDocsDir,
        dlineHomeDir,
        helper,
        openVSCode,
        server,
        userDataDir,
        webFetchChromiumSeed,
        workspaceDir,
    }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAiResponses, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_AUTO",
            supportsWebSearch: true,
        })
        // Normal approval keeps Local Web behind an explicit decision, which is what the
        // hosted steps prove they do not need; the routing-failure step searches through
        // SearXNG and the Web Fetch step needs the seeded browser.
        await configureNormalApprovalMode(dlineDir)
        await configureSearxngSearch(dlineDir, server.baseUrl)
        await prepareWebFetchBrowser(dlineDir, dlineHomeDir, webFetchChromiumSeed)

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [
                hostedFirstAnswerStep,
                localWebApprovalToggleStep,
                multiHostedActionStep,
                hostedRoutingFailureStep,
                webFetchWithoutLoginStep(WEB_FETCH_NO_LOGIN_CASES.responses),
                legacyHostedApprovalResumeStep,
            ],
            1_200_000,
        )
    },
)

// -------------------------------------------------------------------------------------------
// OpenAI Responses + Force Local: one launch, five scenarios
// -------------------------------------------------------------------------------------------

const forceLocalApprovalStep = step("Force Local requires approval when local Use Web auto-approval is off", async (journey) => {
    expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
    const { dlineDocsDir, server, sidebar } = journey
    server.resetOpenAiMock()
    const query = "Dline normal mode web approval isolation"
    server.enqueueResponses("openai-compatible-responses", {
        type: "tool",
        id: "call_normal_mode_web_search",
        name: "web_search",
        arguments: { query },
    })

    const tasksBefore = await snapshotTaskIds(dlineDocsDir)
    await sendTask(sidebar, "Require explicit local Web Search approval in normal mode.")
    const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)

    await expect(sidebar.getByText("Dline wants to search the web for:", { exact: true })).toBeVisible()
    await expect(sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })).toBeVisible()
    const consumptions = server.getMockConsumptions("openai-compatible-responses")
    expect(consumptions).toHaveLength(1)
    expectSingleSearchRoute(consumptions[0], "local")
    expect(server.getSearxngSearchRequests()).toHaveLength(0)

    await journey.acceptErrors()
    await finishStep(sidebar, { pendingApproval: true })
    // The empty composer appears before the rejected task releases its storage.
    await waitForTaskRelease(dlineDocsDir, taskId, 60_000)
})

const restoredLocalSearchStep = step(
    "A pending local Web Search stays executable after closing and reopening the task",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { dlineDocsDir, server, sidebar } = journey
        server.resetOpenAiMock()
        const query = "Dline restored local search"
        const resultMarker = `E2E local result for ${query}`
        const completion = "E2E_RESTORED_LOCAL_WEB_SEARCH_OK"
        server.enqueueResponses(
            "openai-compatible-responses",
            { type: "tool", id: "call_restored_local_search", name: "web_search", arguments: { query } },
            {
                type: "tool",
                id: "call_restored_local_search_done",
                name: "attempt_completion",
                arguments: { result: completion },
                expectedToolResults: [{ callId: "call_restored_local_search", contentIncludes: resultMarker }],
            },
        )

        const taskText = "Search locally only after I reopen and approve this task."
        const tasksBefore = await snapshotTaskIds(dlineDocsDir)
        await sendTask(sidebar, taskText)
        const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)
        await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
        const initialConsumption = server.getMockConsumptions("openai-compatible-responses")[0]
        expect(initialConsumption).toBeDefined()
        expectSingleSearchRoute(initialConsumption, "local")
        expect(server.getSearxngSearchRequests()).toHaveLength(0)

        await closeCurrentTask(sidebar)
        // Reopening before the task releases its storage reads a half-written conversation.
        await waitForTaskRelease(dlineDocsDir, taskId, 60_000)
        await reopenTask(sidebar, taskText)
        const approveButton = sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })
        await expect(approveButton).toBeVisible()
        await approveButton.click()

        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getSearxngSearchRequests().length).toBe(1)
        const completedCard = sidebar.getByTestId("web-search-card").filter({ hasText: query })
        await expect(completedCard).toHaveCount(1)
        const completedToggle = completedCard.getByTestId("web-search-details-toggle")
        await expect(completedToggle).toHaveAttribute("aria-expanded", "false")
        await completedToggle.click()
        await expect(completedCard.getByText(resultMarker, { exact: true })).toBeVisible()
        await expect(completedCard.getByText("https://example.test/dline-local-search", { exact: true })).toBeVisible()

        await closeCurrentTask(sidebar)
        await waitForTaskRelease(dlineDocsDir, taskId, 60_000)
        await reopenTask(sidebar, taskText)
        const restoredCard = sidebar.getByTestId("web-search-card").filter({ hasText: query })
        await expect(restoredCard).toHaveCount(1)
        const restoredToggle = restoredCard.getByTestId("web-search-details-toggle")
        await expect(restoredToggle).toHaveAttribute("aria-expanded", "false")
        await expect(restoredCard.getByText(resultMarker, { exact: true })).toHaveCount(0)
        await restoredToggle.click()
        await expect(restoredCard.getByText(resultMarker, { exact: true })).toBeVisible()
        await expect(restoredCard.getByText("https://example.test/dline-local-search", { exact: true })).toBeVisible()

        const consumptions = server.getMockConsumptions("openai-compatible-responses")
        expect(consumptions).toHaveLength(2)
        expectSingleSearchRoute(consumptions[1], "local")
        expect(consumptions[1].contractError).toBeUndefined()
        expect(JSON.stringify(consumptions[1].requestBody)).toContain(resultMarker)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

const forceLocalSearchStep = step("Force Local executes local Web Search instead of hosted search", async (journey) => {
    expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
    const { server, sidebar } = journey
    server.resetOpenAiMock()
    const query = "Dline forced local search"
    const resultMarker = `E2E local result for ${query}`
    const completion = "E2E_FORCE_LOCAL_WEB_SEARCH_RESULT_REPLAYED"
    server.enqueueResponses(
        "openai-compatible-responses",
        { type: "tool", id: "call_force_local_web_search", name: "web_search", arguments: { query } },
        {
            type: "tool",
            id: "call_force_local_web_search_done",
            name: "attempt_completion",
            arguments: { result: completion },
            expectedToolResults: [{ callId: "call_force_local_web_search", contentIncludes: resultMarker }],
        },
    )

    await setAutoApproveAction(sidebar, "Use the browser", false)
    await setAutoApproveAction(sidebar, "Use Web", true)
    await sendTask(sidebar, "Force local web search even though hosted search is available, then finish.")
    await expect.poll(() => server.getSearxngSearchRequests().length).toBe(1)
    await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
    const searchCard = sidebar.getByTestId("web-search-card").filter({ hasText: query })
    await expect(searchCard).toHaveCount(1)
    const searchToggle = searchCard.getByTestId("web-search-details-toggle")
    await expect(searchToggle).toHaveAttribute("aria-expanded", "false")
    await searchToggle.click()
    await expect(searchCard.getByText(resultMarker, { exact: true })).toBeVisible()
    await expect(searchCard.getByText("https://example.test/dline-local-search", { exact: true })).toBeVisible()

    const consumptions = server.getMockConsumptions("openai-compatible-responses")
    expect(consumptions).toHaveLength(2)
    expectSingleSearchRoute(consumptions[0], "local")
    const [searchRequest] = server.getSearxngSearchRequests()
    expect(searchRequest).toMatchObject({ query, format: "json" })
    expect(searchRequest.authorization).toBeUndefined()
    expect(JSON.stringify(consumptions[1].requestBody)).toContain(resultMarker)

    await journey.acceptErrors()
    await finishStep(sidebar)
})

// Match the local Web Fetch execution budget, not the generic UI response timeout.
const MANUAL_FETCH_TERMINAL_MS = 30_000

const manualWebFetchTerminalStep = step(
    "A manual local Web Fetch reaches a terminal state within the product budget",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const url = `${server.baseUrl}/mock/web-fetch/page`
        const completion = "E2E_RESPONSES_MANUAL_WEB_FETCH_TERMINAL"
        server.enqueueResponses(
            "openai-compatible-responses",
            { type: "tool", id: "call_responses_manual_web_fetch", name: "web_fetch", arguments: { url } },
            {
                type: "tool",
                id: "call_responses_manual_web_fetch_done",
                name: "attempt_completion",
                arguments: { result: completion },
            },
        )

        await setAutoApproveAction(sidebar, "Use Web", false)
        await sendTask(sidebar, "Run an OpenAI Responses local Web Fetch after explicit approval.")
        await expect(sidebar.getByText("Dline wants to fetch content from this URL:", { exact: true })).toBeVisible()
        await sidebar.getByRole("contentinfo").getByText("Approve", { exact: true }).click()

        const fetchCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: url })
        await expect(fetchCard).toHaveCount(1)
        await expect
            .poll(
                async () => {
                    if ((await fetchCard.getByTestId("web-fetch-details-toggle").count()) > 0) return "completed"
                    const text = (await fetchCard.textContent()) ?? ""
                    return /Web fetch failed:|Error fetching web content:|timed out|timeout|cancelled|canceled/i.test(text)
                        ? "failed"
                        : "running"
                },
                { timeout: MANUAL_FETCH_TERMINAL_MS, intervals: [250, 500, 1_000] },
            )
            .toMatch(/completed|failed/)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

const checkpointRestoreWebFetchStep = step(
    "A checkpoint Restore cancels an established Web Fetch before the first Resume",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const warmUrl = `${server.baseUrl}/mock/web-fetch/page`
        const delayedUrl = `${server.baseUrl}/mock/web-fetch/page?delayMs=30000`
        const resumeDraft = "E2E_WEB_FETCH_RESTORE_FIRST_RESUME_DRAFT"
        const completion = "E2E_WEB_FETCH_RESTORE_FIRST_RESUME_OK"
        server.enqueueResponses(
            "openai-compatible-responses",
            {
                type: "tool",
                id: "call_web_fetch_restore_checkpoint_anchor",
                name: "write_to_file",
                arguments: {
                    path: "web-fetch-restore-checkpoint-anchor.txt",
                    content: "E2E_WEB_FETCH_RESTORE_CHECKPOINT_ANCHOR",
                },
            },
            {
                type: "tool",
                id: "call_web_fetch_restore_ready",
                name: "qna_respond",
                arguments: { response: "E2E_WEB_FETCH_RESTORE_READY" },
            },
            {
                type: "tool",
                id: "call_web_fetch_restore_warm",
                name: "web_fetch",
                arguments: { url: warmUrl },
            },
            {
                type: "tool",
                id: "call_web_fetch_restore_warm_ready",
                name: "qna_respond",
                arguments: { response: "E2E_WEB_FETCH_RESTORE_WARM_READY" },
                expectedToolResults: [{ callId: "call_web_fetch_restore_warm", contentIncludes: "Dline local Web Fetch" }],
            },
            {
                type: "tool",
                id: "call_web_fetch_restore_in_flight",
                name: "web_fetch",
                arguments: { url: delayedUrl },
            },
            {
                type: "tool",
                id: "call_web_fetch_restore_done",
                name: "attempt_completion",
                arguments: { result: completion },
                expectedRequestIncludes: [resumeDraft],
            },
            {
                type: "error",
                status: 500,
                code: "unexpected_post_restore_request",
                message: "An obsolete Web Fetch continuation consumed the post-restore response",
            },
        )

        await setAutoApproveAction(sidebar, "Use Web", false)
        await sendTask(sidebar, "Create a checkpoint before warming Web Fetch.")
        const checkpointApproval = sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })
        await expect(checkpointApproval).toBeVisible()
        await checkpointApproval.click()
        await expect(sidebar.getByText("E2E_WEB_FETCH_RESTORE_READY", { exact: true })).toBeVisible()

        const checkpointLabels = sidebar.getByText("Checkpoint", { exact: true })
        // One restore point per request: the task-start baseline, then the round after the approved write.
        await expect.poll(() => checkpointLabels.count()).toBe(2)
        const input = sidebar.getByTestId("chat-input")
        await input.fill("E2E_WARM_WEB_FETCH")
        await input.press("Enter")
        await expect(sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })).toBeVisible()
        await sidebar.getByRole("contentinfo").getByText("Approve", { exact: true }).click()
        await expect(sidebar.getByText("E2E_WEB_FETCH_RESTORE_WARM_READY", { exact: true })).toBeVisible()
        await expect.poll(() => server.getWebFetchPageRequests().length).toBe(1)

        await input.fill("E2E_START_DELAYED_WEB_FETCH")
        await input.press("Enter")
        const approveButton = sidebar.getByRole("contentinfo").getByText("Approve", { exact: true })
        await expect(approveButton).toBeVisible()
        await approveButton.click()
        // One call keeps the same card through preview, approval, and running fetch.
        const runningCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: delayedUrl })
        await expect(runningCard).toHaveCount(1)
        await expect(runningCard).toBeVisible()
        await expect.poll(() => server.getWebFetchPageRequests().length).toBe(2)

        // Every request adds its own restore point, so the newest one is the round that
        // started this fetch. The list is virtualized, so earlier rows may not be mounted.
        const restoreCheckpointControl = checkpointLabels.last().locator("..").locator("..")
        await restoreCheckpointControl.scrollIntoViewIfNeeded()
        await restoreCheckpointControl.hover()
        const restoreButton = restoreCheckpointControl.getByRole("button", { name: "Restore", exact: true })
        await expect(restoreButton).toBeVisible({ timeout: 3_000 })
        await restoreButton.click({ timeout: 3_000 })
        const moreOptions = sidebar.getByText("More options", { exact: true })
        const restoreTaskButton = sidebar.getByRole("button", { name: "Restore Task Only", exact: true })
        await expect
            .poll(
                async () =>
                    (await moreOptions.isVisible())
                        ? "more-options"
                        : (await restoreTaskButton.isVisible())
                          ? "task-only"
                          : "pending",
                { timeout: 5_000 },
            )
            .toMatch(/^(more-options|task-only)$/)
        if (await moreOptions.isVisible()) await moreOptions.click()
        await expect(restoreTaskButton).toBeVisible()
        const restoreStartedAt = Date.now()
        await restoreTaskButton.click()

        const resumeButton = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
        await expect(resumeButton).toBeVisible({ timeout: 5_000 })
        await expect
            .poll(() => server.getWebFetchPageRequests()[1]?.closedAtMs, { timeout: 5_000 })
            .toBeGreaterThanOrEqual(restoreStartedAt)
        await input.fill(resumeDraft)
        await resumeButton.click()

        await expectComposerText(input, "")
        await expect(sidebar.getByText(/stale_interaction|stale interaction/i)).toHaveCount(0)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getMockConsumptions("openai-compatible-responses").length).toBe(6)
        const continuation = server.getMockConsumptions("openai-compatible-responses")[5]
        expect(continuation.contractError).toBeUndefined()
        expectSingleSearchRoute(continuation, "local")
        expect(JSON.stringify(continuation.requestBody)).toContain(resumeDraft)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

webFetchE2e(
    "ServerTool runtime - OpenAI Responses Force Local keeps approval, restore, resume and Web Fetch budgets in one launch",
    async ({
        dlineDir,
        dlineDocsDir,
        dlineHomeDir,
        helper,
        openVSCode,
        server,
        userDataDir,
        webFetchChromiumSeed,
        workspaceDir,
    }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAiResponses, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_FORCE_LOCAL",
            supportsWebSearch: true,
        })
        await configureNormalApprovalMode(dlineDir)
        await configureSearxngSearch(dlineDir, server.baseUrl)
        await prepareWebFetchBrowser(dlineDir, dlineHomeDir, webFetchChromiumSeed)

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [
                forceLocalApprovalStep,
                restoredLocalSearchStep,
                forceLocalSearchStep,
                manualWebFetchTerminalStep,
                checkpointRestoreWebFetchStep,
            ],
            1_080_000,
        )
    },
)

// -------------------------------------------------------------------------------------------
// One scenario per provider configuration that needs its own startup state
// -------------------------------------------------------------------------------------------

const forcedRemoteHostedStep = step(
    "Force Remote on OpenAI Responses uses hosted Web Search without a local duplicate",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const query = "Dline forced remote hosted search"
        const completion = "E2E_FORCE_REMOTE_HOSTED_WEB_SEARCH_OK"
        server.enqueueResponses("openai-compatible-responses", {
            type: "hosted-web-search",
            id: "ws_openai_force_remote_e2e",
            query,
            results: [{ title: "Forced remote result", url: "https://example.test/forced-remote" }],
            followupTools: [{ id: "call_force_remote_done", name: "attempt_completion", arguments: { result: completion } }],
        })

        await setAutoApproveAction(sidebar, "Use Web", true)
        await sendTask(sidebar, "Use forced remote web search and finish the task.")
        await expectHostedLifecycle(sidebar, query, {
            title: "Forced remote result",
            url: "https://example.test/forced-remote",
        })
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const [firstRequest] = server.getMockConsumptions("openai-compatible-responses")
        expect(firstRequest).toBeDefined()
        expectSingleSearchRoute(firstRequest, "hosted")
        expect(server.getSearxngSearchRequests()).toHaveLength(0)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

e2e(
    "ServerTool runtime - Force Remote on OpenAI Responses uses hosted Web Search without a local duplicate",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAiResponses, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_FORCE_REMOTE",
            supportsWebSearch: true,
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [forcedRemoteHostedStep],
            180_000,
        )
    },
)

// -------------------------------------------------------------------------------------------
// Anthropic transport + Auto: one launch, five scenarios
// -------------------------------------------------------------------------------------------

async function startHostedTask({ dlineDocsDir, sidebar }: RuntimeJourney, text: string): Promise<string> {
    const before = await snapshotTaskIds(dlineDocsDir)
    await sendTask(sidebar, text)
    return waitForNewTaskId(dlineDocsDir, before)
}

async function finishHostedTask({ dlineDocsDir, sidebar }: RuntimeJourney, taskId: string): Promise<void> {
    await finishStep(sidebar)
    await waitForTaskRelease(dlineDocsDir, taskId)
}

const anthropicHostedSearchStep = step("Anthropic Auto uses one hosted Web Search and renders its lifecycle", async (journey) => {
    expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
    const { server, sidebar } = journey
    server.resetOpenAiMock()
    const query = "Dline Anthropic hosted search"
    const completion = "E2E_ANTHROPIC_HOSTED_WEB_SEARCH_OK"
    server.enqueueResponses("anthropic-messages", {
        type: "hosted-web-search",
        id: "srv_web_anthropic_e2e",
        query,
        results: [{ title: "Anthropic hosted result", url: "https://example.test/anthropic-hosted" }],
        followupTools: [{ id: "call_anthropic_hosted_done", name: "attempt_completion", arguments: { result: completion } }],
    })

    await setAutoApproveAction(sidebar, "Use Web", true)
    const taskId = await startHostedTask(journey, "Use Anthropic hosted search and finish the task.")
    await expectHostedLifecycle(sidebar, query, {
        title: "Anthropic hosted result",
        url: "https://example.test/anthropic-hosted",
    })
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

    const [firstRequest] = server.getMockConsumptions("anthropic-messages")
    expect(firstRequest).toBeDefined()
    expectSingleSearchRoute(firstRequest, "hosted")
    expect(server.getSearxngSearchRequests()).toHaveLength(0)

    await journey.acceptErrors()
    await finishHostedTask(journey, taskId)
})

function pauseTurnStep(scenario: HostedScenario): StepFactory {
    return step(`${scenario.label} continues pause_turn with the hosted result exactly once`, async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const query = `Dline ${scenario.label} pause turn search`
        const resultTitle = `E2E_${scenario.marker}_PAUSE_TURN_RESULT`
        const resultUrl = `https://example.test/${scenario.marker.toLowerCase()}-pause-turn`
        const completion = `E2E_${scenario.marker}_PAUSE_TURN_OK`
        server.enqueueResponses(
            scenario.target,
            {
                type: "hosted-web-search",
                id: `srv_web_${scenario.marker.toLowerCase()}_pause_turn`,
                query,
                results: [{ title: resultTitle, url: resultUrl }],
                anthropicStopReason: "pause_turn",
            },
            {
                type: "tool",
                id: `call_${scenario.marker.toLowerCase()}_pause_turn_done`,
                name: "attempt_completion",
                arguments: { result: completion },
                expectedRequestIncludes: ["server_tool_use", "web_search_tool_result", resultTitle, resultUrl],
            },
            {
                type: "error",
                status: 500,
                code: "unexpected_pause_turn_replay",
                message: "Hosted pause_turn continuation was sent more than once",
            },
        )

        await setAutoApproveAction(sidebar, "Use Web", true)
        const taskId = await startHostedTask(journey, `Use ${scenario.label} hosted search, consume its result, and finish.`)
        await expectHostedLifecycle(sidebar, query, { title: resultTitle, url: resultUrl })
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getMockConsumptions(scenario.target).length).toBe(2)

        const [initial, continuation] = server.getMockConsumptions(scenario.target)
        expectSingleSearchRoute(initial, "hosted")
        expectSingleSearchRoute(continuation, "hosted")
        expect(initial.contractError).toBeUndefined()
        expect(continuation.contractError).toBeUndefined()
        const continuationBody = continuation.requestBody as {
            messages?: Array<{ role?: string; content?: unknown }>
        }
        const replayedAssistant = continuationBody.messages?.at(-1)
        expect(replayedAssistant?.role).toBe("assistant")
        expect(JSON.stringify(replayedAssistant?.content)).toContain("server_tool_use")
        expect(JSON.stringify(replayedAssistant?.content)).toContain("web_search_tool_result")
        expect(JSON.stringify(replayedAssistant?.content)).toContain(resultTitle)
        expect(server.getSearxngSearchRequests()).toHaveLength(0)
        await expect(sidebar.getByText("API Request Failed", { exact: true })).toHaveCount(0)

        await journey.acceptErrors()
        await finishHostedTask(journey, taskId)
    })
}

function deferredSearchStep(scenario: HostedScenario): StepFactory {
    return step(
        `${scenario.label} resumes a hosted search deferred behind a client tool in the next request`,
        async (journey) => {
            expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
            const { server, sidebar } = journey
            server.resetOpenAiMock()
            const marker = scenario.marker.toLowerCase()
            const searchId = `srv_web_${marker}_deferred`
            const readCallId = `call_${marker}_deferred_read`
            const query = `Dline ${scenario.label} deferred search`
            const resultTitle = `E2E_${scenario.marker}_DEFERRED_RESULT`
            const resultUrl = `https://example.test/${marker}-deferred`
            const completion = `E2E_${scenario.marker}_DEFERRED_SEARCH_OK`
            server.enqueueResponses(
                scenario.target,
                {
                    type: "anthropic-deferred-web-search",
                    id: searchId,
                    query,
                    followupTools: [{ id: readCallId, name: "read_file", arguments: { path: "README.md" } }],
                },
                {
                    // The provider runs the deferred search first, so the next response opens with its result.
                    type: "anthropic-orphan-web-search-result",
                    id: searchId,
                    results: [{ title: resultTitle, url: resultUrl }],
                    followupTools: [
                        { id: `call_${marker}_deferred_done`, name: "attempt_completion", arguments: { result: completion } },
                    ],
                    expectedToolResults: [{ callId: readCallId, contentIncludes: "# Test Workspace" }],
                    expectedRequestIncludes: [searchId],
                },
                {
                    type: "error",
                    status: 500,
                    code: "unexpected_deferred_search_request",
                    message: "The deferred hosted search was resumed more than once",
                },
            )

            await setAutoApproveAction(sidebar, "Use Web", true)
            const taskId = await startHostedTask(
                journey,
                `Use ${scenario.label} hosted search while reading the README, then finish.`,
            )
            await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
            await expectHostedLifecycle(sidebar, query, { title: resultTitle, url: resultUrl })
            await expect(sidebar.getByTestId("web-search-card").filter({ hasText: query })).toHaveCount(1)
            await expect(sidebar.getByTestId("web-search-deferred")).toHaveCount(0)
            await expect.poll(() => server.getMockConsumptions(scenario.target).length).toBe(2)

            const [deferred, resumed] = server.getMockConsumptions(scenario.target)
            expect(deferred.contractError).toBeUndefined()
            expect(resumed.contractError).toBeUndefined()
            const resumedMessages =
                (resumed.requestBody as { messages?: Array<{ role?: string; content?: unknown }> }).messages ?? []
            const followUp = resumedMessages.at(-1)
            const carriedAssistant = resumedMessages.at(-2)
            // The Messages API only runs the deferred call when the follow-up turn holds nothing but tool results.
            expect(followUp?.role).toBe("user")
            expect(Array.isArray(followUp?.content)).toBe(true)
            expect((followUp?.content as Array<{ type?: string }>).every((block) => block.type === "tool_result")).toBe(true)
            expect(carriedAssistant?.role).toBe("assistant")
            const carriedBlocks = carriedAssistant?.content as Array<{ type?: string; id?: string }>
            expect(carriedBlocks.some((block) => block.type === "server_tool_use" && block.id === searchId)).toBe(true)
            expect(JSON.stringify(carriedBlocks)).not.toContain("web_search_tool_result")
            expect(server.getSearxngSearchRequests()).toHaveLength(0)
            await expect(sidebar.getByText("API Request Failed", { exact: true })).toHaveCount(0)

            await journey.acceptErrors()
            await finishHostedTask(journey, taskId)
        },
    )
}

const versionedWebSearchStep = step(
    "Anthropic Auto advertises versioned web search without inventing a hosted action",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const completion = "E2E_ANTHROPIC_NO_HOSTED_ACTION_OK"
        server.enqueueResponses("anthropic-messages", {
            type: "tool",
            id: "call_anthropic_no_hosted_action_done",
            name: "attempt_completion",
            arguments: { result: completion },
        })

        await setAutoApproveAction(sidebar, "Use Web", true)
        const taskId = await startHostedTask(journey, "Finish without executing web search.")
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const firstRequest = await E2ETestHelper.waitForValue(
            async () => server.getMockConsumptions("anthropic-messages")[0],
            30_000,
        )
        expect(searchMechanisms(firstRequest).hosted).toEqual([
            { type: "web_search_20260318", name: "web_search", allowed_callers: ["direct"] },
        ])
        await expect(sidebar.getByText("Dline searched the web for:", { exact: true })).toHaveCount(0)
        await expect(sidebar.getByTestId("web-search-card")).toHaveCount(0)
        expect(server.getSearxngSearchRequests()).toHaveLength(0)

        await journey.acceptErrors()
        await finishHostedTask(journey, taskId)
    },
)

const orphanHostedResultStep = step("Anthropic ignores an orphan hosted Web Search result", async (journey) => {
    expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
    const { server, sidebar } = journey
    server.resetOpenAiMock()
    const completion = "E2E_ANTHROPIC_ORPHAN_HOSTED_RESULT_IGNORED"
    server.enqueueResponses("anthropic-messages", {
        type: "anthropic-orphan-web-search-result",
        id: "srv_web_anthropic_orphan_e2e",
        results: [{ title: "Orphan result", url: "https://example.test/anthropic-orphan" }],
        followupTools: [
            {
                id: "call_anthropic_orphan_done",
                name: "attempt_completion",
                arguments: { result: completion },
            },
        ],
    })

    await setAutoApproveAction(sidebar, "Use Web", true)
    const taskId = await startHostedTask(journey, "Finish without executing web search.")
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

    await expect(sidebar.getByText("Dline searched the web for:", { exact: true })).toHaveCount(0)
    await expect(sidebar.getByTestId("web-search-card")).toHaveCount(0)
    expect(server.getSearxngSearchRequests()).toHaveLength(0)

    await journey.acceptErrors()
    await finishHostedTask(journey, taskId)
})

e2e(
    "ServerTool runtime - Anthropic Auto keeps hosted search, pause_turn, deferred search and declarations in one launch",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockAnthropic, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_AUTO",
            supportsWebSearch: true,
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [
                anthropicHostedSearchStep,
                pauseTurnStep(HOSTED_SCENARIOS.anthropic),
                deferredSearchStep(HOSTED_SCENARIOS.anthropic),
                versionedWebSearchStep,
                orphanHostedResultStep,
            ],
            900_000,
        )
    },
)

e2e(
    "ServerTool runtime - Claude Code Auto keeps pause_turn and deferred hosted search in one launch",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockClaudeCode, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_AUTO",
            modelId: "claude-sonnet-5",
            supportsWebSearch: true,
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [pauseTurnStep(HOSTED_SCENARIOS.claudeCode), deferredSearchStep(HOSTED_SCENARIOS.claudeCode)],
            360_000,
        )
    },
)

const deepSeekHostedStep = step(
    "DeepSeek Responses Auto projects built-in Web Search metadata and renders its lifecycle",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const query = "Dline DeepSeek hosted search"
        const completion = "E2E_DEEPSEEK_HOSTED_WEB_SEARCH_OK"
        server.enqueueResponses("deepseek-responses", {
            type: "hosted-web-search",
            id: "ws_deepseek_e2e",
            query,
            results: [{ title: "DeepSeek hosted result", url: "https://example.test/deepseek-hosted" }],
            followupTools: [{ id: "call_deepseek_hosted_done", name: "attempt_completion", arguments: { result: completion } }],
        })

        await setAutoApproveAction(sidebar, "Use Web", true)
        await sendTask(sidebar, "Use DeepSeek provider-hosted search and finish the task.")
        await expectHostedLifecycle(sidebar, query, {
            title: "DeepSeek hosted result",
            url: "https://example.test/deepseek-hosted",
        })
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const [firstRequest] = server.getMockConsumptions("deepseek-responses")
        expect(firstRequest).toBeDefined()
        expectSingleSearchRoute(firstRequest, "hosted")
        expect(server.getSearxngSearchRequests()).toHaveLength(0)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

e2e(
    "ServerTool runtime - DeepSeek Responses Auto projects built-in Web Search metadata and renders its lifecycle",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        // DeepSeek runs hosted web_search only for deepseek-v4-pro; the shared profile's
        // deepseek-flash deliberately declares no hosted tool, so Auto routes it locally.
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockDeepSeek, {
            apiFormat: "OPENAI_RESPONSES",
            baseUrl: getE2EMockProviderBaseUrl(server.baseUrl, "deepseek-responses"),
            enabled: true,
            mode: "WEB_TOOLS_MODE_AUTO",
            modelId: "deepseek-v4-pro",
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [deepSeekHostedStep],
            180_000,
        )
    },
)

// -------------------------------------------------------------------------------------------
// OpenAI Chat + Auto: one launch, three scenarios
// -------------------------------------------------------------------------------------------

const localFallbackStep = step("Auto falls back to local Web Search and returns its result to the provider", async (journey) => {
    expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
    const { dlineDocsDir, server, sidebar } = journey
    server.resetOpenAiMock()
    const query = "Dline local fallback search"
    const resultMarker = `E2E local result for ${query}`
    const completion = "E2E_LOCAL_WEB_SEARCH_RESULT_REPLAYED"
    server.enqueueResponses(
        "openai-compatible-chat",
        { type: "tool", id: "call_local_web_search", name: "web_search", arguments: { query } },
        {
            type: "tool",
            id: "call_local_web_search_done",
            name: "attempt_completion",
            arguments: { result: completion },
            expectedToolResults: [{ callId: "call_local_web_search", contentIncludes: resultMarker }],
        },
    )

    await setAutoApproveAction(sidebar, "Use the browser", true)
    await setAutoApproveAction(sidebar, "Use Web", false)
    const tasksBefore = await snapshotTaskIds(dlineDocsDir)
    await sendTask(sidebar, "Search locally when hosted search is unavailable, then finish.")
    await expect(sidebar.getByText("Dline wants to search the web for:", { exact: true })).toBeVisible()
    await sidebar.getByText("Approve", { exact: true }).click()
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
    const searchCard = sidebar.getByTestId("web-search-card").filter({ hasText: query })
    await expect(searchCard).toHaveCount(1)
    await expect(searchCard.getByText("SearXNG (Dline)", { exact: true })).toBeVisible()
    const searchToggle = searchCard.getByTestId("web-search-details-toggle")
    await expect(searchToggle).toHaveAttribute("aria-expanded", "false")
    await expect(searchCard.getByTestId("web-search-results")).toHaveCount(0)
    await expect(searchCard.getByText(resultMarker, { exact: true })).toHaveCount(0)
    await searchToggle.click()
    await expect(searchToggle).toHaveAttribute("aria-expanded", "true")
    await expect(searchCard.getByText(resultMarker, { exact: true })).toBeVisible()
    await expect(searchCard.getByText("https://example.test/dline-local-search", { exact: true })).toBeVisible()
    await expect40VhCard(searchCard, true)

    const consumptions = server.getMockConsumptions("openai-compatible-chat")
    expect(consumptions).toHaveLength(2)
    expectSingleSearchRoute(consumptions[0], "local")
    const [searchRequest] = server.getSearxngSearchRequests()
    expect(searchRequest).toMatchObject({ query, format: "json" })
    expect(searchRequest.authorization).toBeUndefined()
    expect(JSON.stringify(consumptions[1].requestBody)).toContain(resultMarker)

    await journey.acceptErrors()
    const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)
    await finishStep(sidebar)
    // Do not spend the next task's send assertion waiting for this task's deferred close.
    await waitForTaskRelease(dlineDocsDir, taskId)
})

const webFetchFailureReplayStep = step(
    "A local Web Fetch failure is replayed to the model and restored as one terminal card",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const url = "http://127.0.0.1:1/e2e-web-fetch-failure"
        const taskText = "Attempt the unreachable local Web Fetch, report its error, then finish."
        const completion = "E2E_LOCAL_WEB_FETCH_FAILURE_REPLAYED"
        server.enqueueResponses(
            "openai-compatible-chat",
            { type: "tool", id: "call_failed_web_fetch", name: "web_fetch", arguments: { url } },
            {
                type: "tool",
                id: "call_failed_web_fetch_done",
                name: "attempt_completion",
                arguments: { result: completion },
                expectedToolResults: [{ callId: "call_failed_web_fetch", contentIncludes: ["Error fetching web content", url] }],
            },
        )

        await setAutoApproveAction(sidebar, "Use Web", true)
        await sendTask(sidebar, taskText)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const fetchCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: url })
        await expect(fetchCard).toHaveCount(1)
        await expect(fetchCard).toContainText(/ERR_UNSAFE_PORT|unsafe port/i)
        await expect(fetchCard.getByTestId("web-fetch-results")).toHaveCount(0)
        await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)

        const consumptions = server.getMockConsumptions("openai-compatible-chat")
        expect(consumptions).toHaveLength(2)
        expect(consumptions[1].contractError).toBeUndefined()
        expect(JSON.stringify(consumptions[1].requestBody)).toContain("Error fetching web content")

        await closeCurrentTask(sidebar)
        await reopenTask(sidebar, taskText)
        const restoredCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: url })
        await expect(restoredCard).toHaveCount(1)
        await expect(restoredCard).toContainText(/ERR_UNSAFE_PORT|unsafe port/i)
        await expect(restoredCard.getByTestId("web-fetch-results")).toHaveCount(0)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

webFetchE2e(
    "ServerTool runtime - OpenAI Chat Auto keeps local fallback and both Web Fetch outcomes in one launch",
    async ({
        dlineDir,
        dlineDocsDir,
        dlineHomeDir,
        helper,
        openVSCode,
        server,
        userDataDir,
        webFetchChromiumSeed,
        workspaceDir,
    }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAi, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_AUTO",
            supportsWebSearch: true,
        })
        await configureSearxngSearch(dlineDir, server.baseUrl)
        await prepareWebFetchBrowser(dlineDir, dlineHomeDir, webFetchChromiumSeed)

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [localFallbackStep, webFetchWithoutLoginStep(WEB_FETCH_NO_LOGIN_CASES.chat), webFetchFailureReplayStep],
            780_000,
        )
    },
)

// -------------------------------------------------------------------------------------------
// Configurations that must expose no search mechanism at all
// -------------------------------------------------------------------------------------------

function noSearchStep(scenario: NoSearchScenario): StepFactory {
    return step(`No search mechanism is exposed when ${scenario.title}`, async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { server, sidebar } = journey
        server.resetOpenAiMock()
        const completion = `E2E_NO_SEARCH_${scenario.mode}_${scenario.enabled ? "ON" : "OFF"}`
        server.enqueueResponses(scenario.target, {
            type: "tool",
            id: `call_${scenario.mode.toLowerCase()}_done`,
            name: "attempt_completion",
            arguments: { result: completion },
        })

        await sendTask(sidebar, `Finish without web search because ${scenario.title}.`)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()

        const [firstRequest] = server.getMockConsumptions(scenario.target)
        expect(firstRequest).toBeDefined()
        expectSingleSearchRoute(firstRequest, "none")
        expect(server.getSearxngSearchRequests()).toHaveLength(0)
        await expect(sidebar.getByText(/search(ed)? the web for:/i)).toHaveCount(0)

        await journey.acceptErrors()
        await finishStep(sidebar)
    })
}

e2e(
    "ServerTool runtime - exposes no search mechanism when the global Web Tools switch is off",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAiResponses, {
            enabled: NO_SEARCH_SCENARIOS.webToolsOff.enabled,
            mode: NO_SEARCH_SCENARIOS.webToolsOff.mode,
            supportsWebSearch: true,
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [noSearchStep(NO_SEARCH_SCENARIOS.webToolsOff)],
            150_000,
        )
    },
)

e2e(
    "ServerTool runtime - exposes no search mechanism when the provider mode is Off",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAi, {
            enabled: NO_SEARCH_SCENARIOS.providerOff.enabled,
            mode: NO_SEARCH_SCENARIOS.providerOff.mode,
            supportsWebSearch: true,
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [noSearchStep(NO_SEARCH_SCENARIOS.providerOff)],
            150_000,
        )
    },
)

e2e(
    "ServerTool runtime - exposes no search mechanism when Force Remote is selected for an unsupported transport",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAi, {
            enabled: NO_SEARCH_SCENARIOS.unsupportedForceRemote.enabled,
            mode: NO_SEARCH_SCENARIOS.unsupportedForceRemote.mode,
            supportsWebSearch: true,
        })

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [noSearchStep(NO_SEARCH_SCENARIOS.unsupportedForceRemote)],
            150_000,
        )
    },
)

// -------------------------------------------------------------------------------------------
// PreToolUse cancellation: the hook cancels every tool call of its launch, so it stays alone
// -------------------------------------------------------------------------------------------

const preToolUseCancellationStep = step(
    "PreToolUse cancellation terminates and restores the local Web Fetch card",
    async (journey) => {
        expectIsolatedDirectories(journey.dlineDir, journey.dlineHomeDir, journey.dlineDocsDir)
        const { dlineDocsDir, server, sidebar } = journey
        server.resetOpenAiMock()
        const errorMessage = "E2E Web Fetch blocked by PreToolUse hook"
        const url = `${server.baseUrl}/mock/web-fetch/page`
        const taskText = "Run the Web Fetch that the workspace policy will block."
        server.enqueueResponses("openai-compatible-responses", {
            type: "tool",
            id: "call_hook_cancelled_web_fetch",
            name: "web_fetch",
            arguments: { url },
        })

        const tasksBefore = await snapshotTaskIds(dlineDocsDir)
        await setAutoApproveAction(sidebar, "Use Web", true)
        await sendTask(sidebar, taskText)

        const fetchCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: url })
        await expect(fetchCard.getByText(errorMessage, { exact: true })).toBeVisible()
        await expect(fetchCard).toHaveCount(1)
        await expect(fetchCard.getByTestId("web-fetch-results")).toHaveCount(0)
        await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
        expect(server.getWebFetchPageRequests()).toHaveLength(0)
        expect(server.getMockConsumptions("openai-compatible-responses")).toHaveLength(1)

        const taskId = await waitForNewTaskId(dlineDocsDir, tasksBefore)
        await closeCurrentTask(sidebar)
        await waitForTaskRelease(dlineDocsDir, taskId, 5_000)
        const savedCards = (await readTaskUiMessages(dlineDocsDir, taskId)).flatMap((row) => {
            if (row.type !== "say" || row.say !== "tool" || !row.text) return []
            const tool = JSON.parse(row.text) as UiSayTool
            return tool.tool === "webFetch" && tool.path === url ? [tool] : []
        })
        expect(savedCards, "Web Fetch card persisted on close").toHaveLength(1)
        expect(savedCards[0].webFetch).toMatchObject({ status: "failed", error: errorMessage, url })

        await reopenTask(sidebar, taskText)
        const restoredCard = sidebar.getByTestId("web-fetch-card").filter({ hasText: url })
        await expect(restoredCard).toHaveCount(1)
        await expect(restoredCard.getByText(errorMessage, { exact: true })).toBeVisible()
        await expect(restoredCard.getByTestId("web-fetch-results")).toHaveCount(0)
        expect(server.getWebFetchPageRequests()).toHaveLength(0)
        expect(server.getMockConsumptions("openai-compatible-responses")).toHaveLength(1)

        await journey.acceptErrors()
        await finishStep(sidebar)
    },
)

e2e(
    "ServerTool runtime - PreToolUse cancellation terminates and restores the local Web Fetch card",
    async ({ dlineDir, dlineDocsDir, dlineHomeDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        await prepareRuntimeProfile(dlineDir, E2E_PROFILE_NAMES.mockOpenAiResponses, {
            enabled: true,
            mode: "WEB_TOOLS_MODE_AUTO",
            supportsWebSearch: true,
        })
        // The hook cancels every tool call of this launch, so no other scenario may share it.
        await configureCancelingPreToolUseHook(dlineDir, workspaceDir, "E2E Web Fetch blocked by PreToolUse hook")

        await launchJourney(
            { openVSCode, workspaceDir, helper, server, dlineDir, dlineHomeDir, dlineDocsDir, userDataDir },
            [preToolUseCancellationStep],
            180_000,
        )
    },
)
