import { readdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { MAX_AUTO_RETRY_ATTEMPTS } from "@core/task/auto-retry-schedule"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerText } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { quitElectronHost } from "@e2e/utils/host-lifecycle"
import { readHistoryDisplay, readTaskUiMessages, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { expect, type Frame, type Page, type TestInfo } from "@playwright/test"

interface StoredProfile {
    id: string
    name: string
}

interface CaseContext {
    dlineDocsDir: string
    server: ClineApiServerMock
    sidebar: Frame
    target: StoredProfile
}

interface RetryState {
    snapshot?: {
        state?: {
            dialog?: { primary?: { interactionId?: string; kind?: string; status?: string } }
            turn?: { blocks?: Array<{ blockId?: string }> }
        }
    }
}

const CHAT = "openai-compatible-chat"
const RESPONSES = "openai-compatible-responses"
const RETRY_REQUESTS = 1 + MAX_AUTO_RETRY_ATTEMPTS
const NO_SEND_WINDOW_MS = 5_000
const TOOL_FAILURE = "E2E_PROFILE_SWITCH_ERROR_RETRY_FAILURE"
const AUTH_FAILURE = "E2E_PROFILE_SWITCH_AUTH_FAILURE"
const RATE_LIMIT = "E2E_PROFILE_SWITCH_429_RATE_LIMIT"

async function configureProfiles(dlineDir: string): Promise<{ source: StoredProfile; target: StoredProfile }> {
    const settingsDir = path.join(dlineDir, "data", "settings")
    const profiles = JSON.parse(await readFile(path.join(settingsDir, "api_profiles.json"), "utf8")) as StoredProfile[]
    const source = profiles.find((profile) => profile.name === E2E_PROFILE_NAMES.mockOpenAi)
    const target = profiles.find((profile) => profile.name === E2E_PROFILE_NAMES.mockOpenAiResponses)
    if (!source || !target) throw new Error("Missing OpenAI E2E Profiles for failure recovery")

    const settingsPath = path.join(settingsDir, "settings.json")
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>
    await writeFile(
        settingsPath,
        `${JSON.stringify(
            {
                ...settings,
                planActSeparateModelsSetting: false,
                planModeProfileId: source.id,
                planModeProfile: source.name,
                actModeProfileId: source.id,
                actModeProfile: source.name,
            },
            null,
            2,
        )}\n`,
        "utf8",
    )
    return { source, target }
}

async function taskIds(dlineDocsDir: string): Promise<string[]> {
    try {
        const entries = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true })
        return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
    }
}

async function startTask({ dlineDocsDir, sidebar }: CaseContext, text: string): Promise<string> {
    const before = new Set(await taskIds(dlineDocsDir))
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEditable()
    await input.fill(text)
    await sidebar.getByTestId("send-button").click()

    return E2ETestHelper.waitForValue(async () => {
        const addedIds = (await taskIds(dlineDocsDir)).filter((id) => !before.has(id))
        if (addedIds.length !== 1) return undefined
        const [id] = addedIds
        const messages = await readTaskUiMessages(dlineDocsDir, id)
        return messages.some((message) => message.type === "say" && message.say === "task" && message.text === text)
            ? id
            : undefined
    }, 30_000)
}

function readTaskSettings(dlineDocsDir: string, taskId: string): Promise<unknown> {
    return readFile(path.join(dlineDocsDir, "tasks", taskId, "settings.json"), "utf8").then(JSON.parse)
}

async function readRetryState(dlineDocsDir: string, taskId: string): Promise<RetryState | undefined> {
    try {
        return JSON.parse(await readFile(path.join(dlineDocsDir, "tasks", taskId, "state.json"), "utf8")) as RetryState
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        throw error
    }
}

async function expectTargetBinding({ dlineDocsDir, target }: CaseContext, taskId: string) {
    await expect
        .poll(() => readTaskSettings(dlineDocsDir, taskId))
        .toMatchObject({
            planModeProfileId: target.id,
            planModeProfile: target.name,
            actModeProfileId: target.id,
            actModeProfile: target.name,
        })
}

async function switchProfile(context: CaseContext, taskId: string): Promise<void> {
    const { sidebar, target } = context
    const selector = sidebar.getByRole("button", { name: "Select model", exact: true })
    await selector.click()
    await expect(sidebar.getByText("Available Models", { exact: true })).toBeVisible()
    const option = sidebar.getByRole("option").filter({ has: sidebar.getByText(target.name, { exact: true }) })
    await expect(option).toHaveCount(1)
    await option.click()
    await expect(selector).toHaveText(target.name)
    await expectTargetBinding(context, taskId)
}

async function closeTask({ dlineDocsDir, sidebar }: CaseContext, taskId: string): Promise<void> {
    const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await close.click()
    await expect(close).toHaveCount(0)
    await waitForTaskRelease(dlineDocsDir, taskId)
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEditable()
    await expectComposerText(input, "")
}

async function expectCompletedRequests(server: ClineApiServerMock, target: typeof CHAT | typeof RESPONSES, count: number) {
    await expect
        .poll(() => server.getMockConsumptions(target).filter((entry) => entry.completedAtMs !== undefined).length)
        .toBe(count)
    expect(server.getRequestCount(target)).toBe(count)
    const consumptions = server.getMockConsumptions(target)
    expect(consumptions).toHaveLength(count)
    for (const entry of consumptions) {
        expect(entry.abortedAtMs).toBeUndefined()
        expect(entry.contractError).toBeUndefined()
    }
    return consumptions
}

function rateLimitReplies(code: string, message: string) {
    return Array.from({ length: RETRY_REQUESTS }, () => ({ type: "error" as const, status: 429, code, message }))
}

async function expectExhaustedRetries(sidebar: Frame) {
    // Verify manual recovery only after all five scheduled retries, including their 23-second E2E backoff.
    await expect(sidebar.getByTestId("error-retry-countdown")).toContainText("automatic attempts were used", { timeout: 30_000 })
    await expect(sidebar.locator('vscode-button[aria-label="Retry"]')).toBeVisible()
}

async function checkToolRetry(context: CaseContext) {
    const { dlineDocsDir, server, sidebar } = context
    const text = "E2E_PROFILE_SWITCH_ERROR_RETRY_TASK"
    server.enqueueResponses(
        CHAT,
        {
            type: "tool",
            name: "read_file",
            arguments: { path: "README.md" },
            expectedRequestIncludes: [text],
        },
        ...rateLimitReplies("e2e_profile_switch_error_retry", `Profile not valid: ${TOOL_FAILURE}`),
    )
    const taskId = await startTask(context, text)
    await expectExhaustedRetries(sidebar)

    const state = await E2ETestHelper.waitForValue(async () => {
        const snapshot = (await readRetryState(dlineDocsDir, taskId))?.snapshot?.state
        const primary = snapshot?.dialog?.primary
        return primary?.kind === "error_retry" && primary.status === "awaiting" ? snapshot : undefined
    }, 60_000)
    const interactionId = state.dialog?.primary?.interactionId
    const blocks = state.turn?.blocks ?? []
    expect(interactionId).toBeTruthy()
    expect(blocks.length).toBeGreaterThan(0)
    expect(blocks.some((block) => block.blockId === interactionId)).toBe(false)

    await switchProfile(context, taskId)
    await expect(sidebar.getByTestId("chat-input")).toBeEditable()
    await expect(sidebar.getByTestId("error-retry-box")).toHaveCount(0)
    await expect(sidebar.getByText(/Profile not valid:/)).toHaveCount(0)
    await closeTask(context, taskId)
    const [tool, ...failures] = await expectCompletedRequests(server, CHAT, 1 + RETRY_REQUESTS)
    expect(tool).toMatchObject({ responseType: "tool", toolName: "read_file" })
    expect(failures.every((entry) => entry.status === 429)).toBe(true)
    await expectCompletedRequests(server, RESPONSES, 0)
}

async function checkAuthFailure(context: CaseContext) {
    const { dlineDocsDir, server, sidebar } = context
    const text = "E2E_PROFILE_SWITCH_AUTH_FAILURE_TASK"
    const replyText = "E2E_PROFILE_SWITCH_AUTH_FAILURE_REPLY"
    const completion = "E2E_PROFILE_SWITCH_AUTH_FAILURE_COMPLETED"
    server.enqueueResponses(CHAT, {
        type: "error",
        status: 401,
        code: "invalid_api_key",
        message: `Incorrect API key provided: ${AUTH_FAILURE}`,
        expectedRequestIncludes: [text],
    })
    const taskId = await startTask(context, text)
    await expect
        .poll(async () => (await readRetryState(dlineDocsDir, taskId))?.snapshot?.state?.dialog?.primary)
        .toMatchObject({ kind: "profile_failure", status: "awaiting" })
    await expect(sidebar.getByText(new RegExp(AUTH_FAILURE)).last()).toBeVisible()
    await expect(sidebar.locator('vscode-button[aria-label="Retry"]')).toHaveCount(0)
    expect(server.getRequestCount(CHAT)).toBe(1)

    const input = sidebar.getByTestId("chat-input")
    await input.focus()
    await input.press("Enter")
    await sidebar.page().waitForTimeout(NO_SEND_WINDOW_MS)
    expect(server.getRequestCount(CHAT)).toBe(1)
    expect(server.getRequestCount(RESPONSES)).toBe(0)

    await switchProfile(context, taskId)
    await sidebar.page().waitForTimeout(NO_SEND_WINDOW_MS)
    expect(server.getRequestCount(CHAT)).toBe(1)
    expect(server.getRequestCount(RESPONSES)).toBe(0)
    await expect
        .poll(async () => (await readRetryState(dlineDocsDir, taskId))?.snapshot?.state?.dialog?.primary?.kind)
        .toBeUndefined()

    server.enqueueResponses(RESPONSES, {
        type: "tool",
        name: "attempt_completion",
        arguments: { result: completion },
        expectedRequestIncludes: [replyText],
    })
    await expect(input).toBeEditable()
    await input.fill(replyText)
    await sidebar.getByTestId("send-button").click()
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
    await closeTask(context, taskId)
    const [rejection] = await expectCompletedRequests(server, CHAT, 1)
    expect(rejection.status).toBe(401)
    await expectCompletedRequests(server, RESPONSES, 1)
}

async function checkHistoryResume(context: CaseContext, page: Page) {
    const { dlineDocsDir, server, sidebar, target } = context
    const text = "E2E_PROFILE_SWITCH_429_TASK"
    const retryDraft = "E2E_PROFILE_SWITCH_429_RETRY_DRAFT"
    const resumeDraft = "E2E_PROFILE_SWITCH_429_RESUME_DRAFT"
    const interrupted = "E2E_PROFILE_SWITCH_429_INTERRUPTED_RESPONSE_MUST_NOT_RENDER"
    const completion = "E2E_PROFILE_SWITCH_429_TARGET_OK"
    const gate = "profile-switch-retry-before-response"
    server.enqueueResponses(CHAT, ...rateLimitReplies("e2e_profile_switch_429", RATE_LIMIT))
    const taskId = await startTask(context, text)
    await expectExhaustedRetries(sidebar)
    const failures = await expectCompletedRequests(server, CHAT, RETRY_REQUESTS)
    expect(failures.every((entry) => entry.status === 429)).toBe(true)
    await switchProfile(context, taskId)
    const retry = sidebar.locator('vscode-button[aria-label="Retry"]')
    await expect(retry).toBeVisible()

    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEditable()
    server.enqueueResponses(RESPONSES, {
        type: "tool",
        name: "attempt_completion",
        arguments: { result: interrupted },
        expectedRequestIncludes: [retryDraft],
        holdUntilReleased: gate,
    })
    await input.fill(retryDraft)
    await retry.click()
    await expectComposerText(input, "")
    await expect.poll(() => server.getRequestCount(RESPONSES)).toBe(1)
    await closeTask(context, taskId)
    await expect.poll(() => server.getMockConsumptions(RESPONSES)[0]?.abortedAtMs).not.toBeUndefined()
    server.releaseResponseGate(gate)

    await page.getByRole("button", { name: "History", exact: true }).click()
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    const historyItem = sidebar.locator(".history-item").filter({ hasText: text })
    await expect(historyItem).toHaveCount(1)
    await historyItem.click()
    await expect(sidebar.getByRole("button", { name: "Select model", exact: true })).toHaveText(target.name)
    await expect(sidebar.getByText(interrupted, { exact: false })).toHaveCount(0)
    const resume = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
    await expect(resume).toBeVisible()
    await expect
        .poll(async () => (await readHistoryDisplay(dlineDocsDir, taskId)).view)
        .toMatchObject({
            phase: "paused",
            interactionKind: "resume",
            interactionStatus: "awaiting",
        })

    server.enqueueResponses(RESPONSES, {
        type: "tool",
        name: "attempt_completion",
        arguments: { result: completion },
        expectedRequestIncludes: [resumeDraft],
    })
    await input.fill(resumeDraft)
    await resume.click()
    await expectComposerText(input, "")
    await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
    await expectTargetBinding(context, taskId)
    await closeTask(context, taskId)
    await expect.poll(() => server.getMockConsumptions(RESPONSES)[1]?.completedAtMs).not.toBeUndefined()
    const requests = server.getMockConsumptions(RESPONSES)
    expect(requests).toHaveLength(2)
    expect(requests[0]).toMatchObject({ protocol: "openai-responses", abortedAtMs: expect.any(Number) })
    expect(requests[0].completedAtMs).toBeUndefined()
    expect(requests[1]).toMatchObject({ protocol: "openai-responses", responseType: "tool", toolName: "attempt_completion" })
    expect(requests[1].abortedAtMs).toBeUndefined()
    expect(requests.every((entry) => entry.contractError === undefined)).toBe(true)
    await expectCompletedRequests(server, CHAT, RETRY_REQUESTS)
    return taskId
}

async function attachJson(testInfo: TestInfo, name: string, evidence: unknown) {
    await testInfo.attach(name, { body: JSON.stringify(evidence, null, 2), contentType: "application/json" })
}

e2e(
    "Profile failures recover through task-local Profile switches and History Resume",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, userDataDir, workspaceDir }, testInfo) => {
        e2e.setTimeout(480_000)
        const { source, target } = await configureProfiles(dlineDir)
        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            const context: CaseContext = { dlineDocsDir, server, sidebar, target }
            const selector = sidebar.getByRole("button", { name: "Select model", exact: true })
            const expectSource = async () => {
                await E2ETestHelper.revealSidebarControl(sidebar, selector)
                await expect(selector).toHaveText(source.name)
            }

            await e2e.step("Switch after the retry interaction follows a real tool turn", async () => {
                await expectSource()
                server.resetOpenAiMock()
                await checkToolRetry(context)
            })
            await e2e.step("Switch after authentication rejection and continue only on explicit reply", async () => {
                await expectSource()
                server.resetOpenAiMock()
                await checkAuthFailure(context)
            })
            await e2e.step("Interrupt Retry and resume from History with the saved target Profile", async () => {
                await expectSource()
                server.resetOpenAiMock()
                const taskId = await checkHistoryResume(context, page)
                await attachJson(testInfo, "profile-switch-429-task-settings.json", await readTaskSettings(dlineDocsDir, taskId))
                await attachJson(
                    testInfo,
                    "profile-switch-429-snapshot.json",
                    (await readHistoryDisplay(dlineDocsDir, taskId)).view,
                )
                await attachJson(testInfo, "profile-switch-429-consumptions.json", {
                    sourceProfile: source,
                    targetProfile: target,
                    chat: server.getMockConsumptions(CHAT),
                    responses: server.getMockConsumptions(RESPONSES),
                })
                await testInfo.attach("profile-switch-429-dline-output.log", {
                    body: await E2ETestHelper.readDlineOutput(userDataDir),
                    contentType: "text/plain",
                })
            })
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir, [
                new RegExp(TOOL_FAILURE),
                /e2e_profile_switch_error_retry/,
                new RegExp(AUTH_FAILURE),
                /invalid_api_key/,
                new RegExp(RATE_LIMIT),
                /Dline instance aborted/,
            ])
        } finally {
            await quitElectronHost(app)
        }
    },
)
