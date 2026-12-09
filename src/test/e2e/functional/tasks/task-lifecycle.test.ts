import { readdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { MockApiConsumption, OpenAiMockResponse } from "@e2e/fixtures/server"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerText } from "@e2e/utils/composer"
import { type FunctionalStep, functionalJourney } from "@e2e/utils/functional-steps"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { readTaskConversationText, readTaskUiMessagesText, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import {
    readBlankMessageRows,
    startFooterActionStabilityObserver,
    stopFooterActionStabilityObserver,
} from "@e2e/utils/ui-stability"
import { expect, type Frame } from "@playwright/test"

async function sendTask(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await input.fill(text)
    await sidebar.getByTestId("send-button").click()
    // Four parallel VS Code windows make the first render slower than the default 5s assertion budget.
    await expect(sidebar.getByText(text, { exact: true }).first()).toBeVisible({ timeout: 30_000 })
}

async function submitWithEnter(sidebar: Frame, text: string): Promise<void> {
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled()
    await input.fill(text)
    await input.press("Enter")
    await expectComposerText(input, "")
    await expectSingleUserFeedback(sidebar, text)
}

async function expectSingleUserFeedback(sidebar: Frame, text: string): Promise<void> {
    const feedback = sidebar.getByTestId(/^(?:user|queued)-input-markdown-scroll$/).filter({ hasText: text })
    await expect(feedback).toHaveCount(1)
    await expect(feedback).toHaveText(text)
}

/** Read only user-authored text, never tool outputs, assistant calls, or tool schemas. */
function requestUserTextBlocks(consumption: MockApiConsumption): string[] {
    const body = consumption.requestBody as { messages?: unknown[]; input?: unknown[] }
    return [...(body.messages ?? []), ...(body.input ?? [])].flatMap((value) => {
        if (typeof value !== "object" || value === null) return []
        const message = value as { role?: unknown; content?: unknown }
        if (message.role !== "user") return []
        if (typeof message.content === "string") return [message.content]
        if (!Array.isArray(message.content)) return []
        return message.content.flatMap((value) => {
            if (typeof value !== "object" || value === null) return []
            const block = value as { type?: unknown; text?: unknown }
            return (block.type === "text" || block.type === "input_text") && typeof block.text === "string" ? [block.text] : []
        })
    })
}

function expectRequestUserFeedbackOnce(consumption: MockApiConsumption, ...markers: readonly string[]): void {
    expect(consumption.contractError).toBeUndefined()
    expect(consumption.requestToolPairing.complete).toBe(true)
    const text = requestUserTextBlocks(consumption).join("\n")
    for (const marker of markers) {
        expect(text.split(marker), `User feedback must occur exactly once: ${marker}`).toHaveLength(2)
        for (const result of consumption.requestToolResults) expect(result.content).not.toContain(marker)
    }
}

async function closeCurrentTask(sidebar: Frame): Promise<void> {
    const closeButton = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await expect(closeButton).toBeVisible()
    await closeButton.click()
    await expect(closeButton).toHaveCount(0)
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
}

async function reopenTask(sidebar: Frame, taskText: string): Promise<void> {
    const historyTask = sidebar.getByText(taskText, { exact: true }).last()
    await expect(historyTask).toBeVisible({ timeout: 30_000 })
    await historyTask.click()
    // Readiness must come from the task view: the Recent history item carries the same text
    // (so follow-up input could still land in the Home composer), and the reopened task's
    // first message may sit outside the rendered message window.
    await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible({ timeout: 30_000 })
}

async function onlyTaskId(dlineDocsDir: string): Promise<string> {
    const entries = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true })
    const taskIds = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    if (taskIds.length !== 1 || !taskIds[0]) {
        throw new Error(`Expected exactly one persisted task, found ${taskIds.length}`)
    }
    return taskIds[0]
}

async function configureGpt56ResponsesProfile(dlineDir: string): Promise<void> {
    const profilesPath = path.join(dlineDir, "data", "settings", "api_profiles.json")
    const profiles = JSON.parse(await readFile(profilesPath, "utf8")) as Array<{
        name: string
        modelId?: string
        webToolsMode?: string
        openai?: { capabilities?: { contextWindow?: number } }
    }>
    const profile = profiles.find((candidate) => candidate.name === E2E_PROFILE_NAMES.mockOpenAiResponses)
    if (!profile?.openai?.capabilities) throw new Error("Missing configurable OpenAI Responses E2E profile")
    profile.modelId = "gpt-5.6-sol"
    profile.openai.capabilities.contextWindow = 372_000
    profile.webToolsMode = "WEB_TOOLS_MODE_FORCE_OFF"
    await writeFile(profilesPath, `${JSON.stringify(profiles, null, 2)}\n`, "utf8")
}

async function expectNoDecisionButtons(sidebar: Frame): Promise<void> {
    const taskFooter = sidebar.getByRole("contentinfo")
    for (const label of ["Start New Task", "Approve", "Reject", "Acknowledge", "Stop"]) {
        await expect(taskFooter.getByText(label, { exact: true })).toHaveCount(0)
    }
    await expect(taskFooter.locator('[data-testid="send-button"][data-action="resume"]')).toHaveCount(0)
}

async function expectNoConflictingDecisionButtons(sidebar: Frame): Promise<void> {
    const taskFooter = sidebar.getByRole("contentinfo")
    for (const label of ["Start New Task", "Approve", "Reject", "Acknowledge", "Stop"]) {
        await expect(taskFooter.getByText(label, { exact: true })).toHaveCount(0)
    }
}

async function selectProfile(sidebar: Frame, profileName: string): Promise<void> {
    const modelSwitcher = sidebar.getByRole("button", { name: "Select model" })
    if ((await modelSwitcher.innerText()).trim() === profileName) return
    await modelSwitcher.click()
    await expect(sidebar.getByText("Available Models", { exact: true })).toBeVisible()
    const profileOption = sidebar.getByRole("option").filter({ has: sidebar.getByText(profileName, { exact: true }) })
    await expect(profileOption).toHaveCount(1)
    await profileOption.click()
    await expect(modelSwitcher).toHaveText(profileName)
    await expect(sidebar.getByText("Available Models", { exact: true })).not.toBeVisible()
}

e2e(
    "Task lifecycle - chat input, draft ownership and turn-end tools share one session",
    async ({ helper, page, server, sidebar, userDataDir }) => {
        e2e.setTimeout(900_000)
        await helper.signin(sidebar)

        /** Return to the empty composer so the next step starts its own task. */
        const returnToEmptyChat = async (): Promise<void> => {
            const closeButton = sidebar.getByRole("button", { name: "Close Task", exact: true })
            if (await closeButton.isVisible()) {
                await closeButton.click()
                await expect(closeButton).toHaveCount(0)
            }
            const input = sidebar.getByTestId("chat-input")
            await input.fill("")
            await expectComposerText(input, "")
        }

        const steps: FunctionalStep[] = [
            {
                name: "Ctrl+Z and Ctrl+Y preserve bounded edit history without sending",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses({
                        type: "tool",
                        name: "attempt_completion",
                        arguments: { result: "E2E_INPUT_HISTORY_SEND_OK" },
                    })

                    const input = sidebar.getByTestId("chat-input")
                    await input.click()
                    await input.pressSequentially("alpha", { delay: 20 })
                    await page.waitForTimeout(1_000)
                    await input.pressSequentially(" beta", { delay: 20 })

                    await input.press("Control+z")
                    await expectComposerText(input, "alpha")
                    await input.press("Control+z")
                    await expectComposerText(input, "")
                    await input.press("Control+y")
                    await expectComposerText(input, "alpha")
                    await input.press("Control+y")
                    await expectComposerText(input, "alpha beta")
                    expect(server.openAiRequestCount).toBe(0)

                    await input.press("Control+z")
                    await input.pressSequentially(" branch", { delay: 20 })
                    await input.press("Control+y")
                    await expectComposerText(input, "alpha branch")

                    await sidebar.getByTestId("send-button").click()
                    await expect(sidebar.getByText("alpha branch", { exact: true }).first()).toBeVisible()
                    await expect(sidebar.getByText("E2E_INPUT_HISTORY_SEND_OK", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expectComposerText(input, "")
                    await expect.poll(() => server.openAiRequestCount).toBe(1)

                    await input.press("Control+z")
                    await expectComposerText(input, "alpha branch")
                    await input.press("Control+y")
                    await expectComposerText(input, "")
                    await page.waitForTimeout(500)
                    expect(server.openAiRequestCount).toBe(1)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "An unsent draft stays local while a running task completes",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            name: "attempt_completion",
                            arguments: { result: "E2E_UNSENT_DRAFT_TASK_DONE" },
                            delayMs: 5_000,
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_unsent_draft_request",
                            message: "An unsent draft triggered an API request",
                        },
                    )

                    await sendTask(sidebar, "E2E_UNSENT_DRAFT_RUNNING_TASK")
                    await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                    await expect(sidebar.locator('[data-testid="send-button"][data-action="cancel"]')).toBeVisible({
                        timeout: 30_000,
                    })

                    const unsentDraft = "E2E_DRAFT_MUST_STAY_IN_INPUT"
                    const input = sidebar.getByTestId("chat-input")
                    await input.fill(unsentDraft)
                    await expectComposerText(input, unsentDraft)

                    await expect(sidebar.getByText("E2E_UNSENT_DRAFT_TASK_DONE", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await page.waitForTimeout(1_000)

                    await expectComposerText(input, unsentDraft)
                    const submittedFeedback = sidebar
                        .getByTestId(/^(?:direct|queued)-user-input$/)
                        .filter({ hasText: unsentDraft })
                    await expect(submittedFeedback).toHaveCount(0)
                    expect(server.openAiRequestCount).toBe(1)
                    expect(JSON.stringify(server.getOpenAiRequestBodies())).not.toContain(unsentDraft)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "Turn-end rendering during typing never replays the previous input history",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        { type: "tool", name: "qna_respond", arguments: { response: "E2E_HISTORY_RACE_TURN_END_0" } },
                        {
                            type: "tool",
                            name: "qna_respond",
                            arguments: { response: "E2E_HISTORY_RACE_TURN_END_1" },
                            delayMs: 1_000,
                        },
                        {
                            type: "tool",
                            name: "qna_respond",
                            arguments: { response: "E2E_HISTORY_RACE_TURN_END_2" },
                            delayMs: 1_000,
                        },
                        {
                            type: "tool",
                            name: "attempt_completion",
                            arguments: { result: "E2E_HISTORY_RACE_COMPLETION_3" },
                            delayMs: 1_000,
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_stale_input_history_request",
                            message: "Turn-end rendering replayed input history without an explicit submit",
                        },
                    )

                    await sendTask(sidebar, "E2E_HISTORY_RACE_TASK")
                    await expect(sidebar.getByText("E2E_HISTORY_RACE_TURN_END_0", { exact: true })).toBeVisible({
                        timeout: 60_000,
                    })
                    await submitWithEnter(sidebar, "E2E_PREVIOUS_INPUT_HISTORY_0")

                    const submittedHistory = ["E2E_PREVIOUS_INPUT_HISTORY_0"]
                    const input = sidebar.getByTestId("chat-input")
                    let finalDraft = ""
                    for (let turn = 1; turn <= 3; turn++) {
                        const expectedRequestCount = turn + 1
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(expectedRequestCount)

                        finalDraft = `E2E_CURRENT_DRAFT_${turn}_MUST_STAY_LOCAL_WHILE_THE_TURN_END_TOOL_IS_RENDERING`
                        const splitIndex = 12
                        const prefix = finalDraft.slice(0, splitIndex)
                        await input.click()
                        await input.pressSequentially(prefix, { delay: 20 })
                        const turnEndText = turn === 3 ? "E2E_HISTORY_RACE_COMPLETION_3" : `E2E_HISTORY_RACE_TURN_END_${turn}`
                        await expect(sidebar.getByText(turnEndText, { exact: true })).toBeVisible({ timeout: 60_000 })
                        await expectComposerText(input, prefix)
                        await input.pressSequentially(finalDraft.slice(splitIndex), { delay: 20 })
                        await page.waitForTimeout(500)

                        await expectComposerText(input, finalDraft)
                        expect(server.openAiRequestCount).toBe(expectedRequestCount)
                        if (turn < 3) {
                            await input.press("Enter")
                            await expectComposerText(input, "")
                            await expectSingleUserFeedback(sidebar, finalDraft)
                            submittedHistory.push(finalDraft)
                        }
                    }

                    const requestBodies = server.getOpenAiRequestBodies().map((body) => JSON.stringify(body))
                    expect(requestBodies).toHaveLength(4)
                    for (const [index, submitted] of submittedHistory.entries()) {
                        expect(requestBodies[index + 1]).toContain(submitted)
                    }
                    expect(requestBodies.join("\n")).not.toContain(finalDraft)
                    await expect(
                        sidebar.getByTestId(/^(?:direct|queued)-user-input$/).filter({ hasText: finalDraft }),
                    ).toHaveCount(0)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "A keyboard-typed draft stays local across an automatic task turn",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        {
                            type: "message",
                            text: "E2E_UNSENT_DRAFT_INTERMEDIATE_TURN",
                            delayMs: 5_000,
                        },
                        {
                            type: "tool",
                            name: "attempt_completion",
                            arguments: { result: "E2E_UNSENT_DRAFT_MULTI_TURN_DONE" },
                            delayMs: 5_000,
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_unsent_draft_multi_turn_request",
                            message: "An unsent draft triggered an extra multi-turn API request",
                        },
                    )

                    await sendTask(sidebar, "E2E_UNSENT_DRAFT_MULTI_TURN_TASK")
                    await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                    await expect(sidebar.locator('[data-testid="send-button"][data-action="cancel"]')).toBeVisible({
                        timeout: 30_000,
                    })

                    const unsentDraft = "E2E_KEYBOARD_DRAFT_MUST_STAY_LOCAL"
                    const input = sidebar.getByTestId("chat-input")
                    await input.click()
                    await input.pressSequentially(unsentDraft, { delay: 20 })
                    await expectComposerText(input, unsentDraft)

                    await expect(sidebar.getByText("E2E_UNSENT_DRAFT_INTERMEDIATE_TURN", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(2)
                    await expectComposerText(input, unsentDraft)
                    await expect(sidebar.getByText("E2E_UNSENT_DRAFT_MULTI_TURN_DONE", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await page.waitForTimeout(1_000)

                    await expectComposerText(input, unsentDraft)
                    const submittedFeedback = sidebar
                        .getByTestId(/^(?:direct|queued)-user-input$/)
                        .filter({ hasText: unsentDraft })
                    await expect(submittedFeedback).toHaveCount(0)
                    expect(server.openAiRequestCount).toBe(2)
                    expect(JSON.stringify(server.getOpenAiRequestBodies())).not.toContain(unsentDraft)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "An unsent draft stays local when turn-end tools hand control back",
                run: async () => {
                    await returnToEmptyChat()

                    async function verifyDraft(response: Extract<OpenAiMockResponse, { type: "tool" }>, visibleText: string) {
                        const { name } = response
                        await e2e.step(`${name} leaves the current draft unsent`, async () => {
                            const input = sidebar.getByTestId("chat-input")
                            await expectComposerText(input, "")
                            server.resetOpenAiMock()
                            const replyGate = `unsent-draft-${name}`
                            server.enqueueOpenAiResponses(
                                { ...response, holdUntilReleased: replyGate },
                                {
                                    type: "error",
                                    status: 500,
                                    code: `unexpected_unsent_${name}_request`,
                                    message: `An unsent draft triggered a request after ${name}`,
                                },
                            )

                            await sendTask(sidebar, `E2E_UNSENT_${name.toUpperCase()}_TASK`)
                            await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                            const cancelButton = sidebar.locator('[data-testid="send-button"][data-action="cancel"]')
                            await expect(cancelButton).toBeVisible({ timeout: 30_000 })

                            const unsentDraft = `E2E_${name.toUpperCase()}_DRAFT_MUST_STAY_LOCAL`
                            await input.click()
                            await input.pressSequentially(unsentDraft, { delay: 20 })
                            await expectComposerText(input, unsentDraft)
                            server.releaseResponseGate(replyGate)

                            await expect(sidebar.getByText(visibleText, { exact: false }).last()).toBeVisible({
                                timeout: 60_000,
                            })
                            await page.waitForTimeout(1_000)
                            await expectComposerText(input, unsentDraft)
                            const submittedFeedback = sidebar
                                .getByTestId(/^(?:direct|queued)-user-input$/)
                                .filter({ hasText: unsentDraft })
                            await expect(submittedFeedback).toHaveCount(0)
                            expect(server.openAiRequestCount).toBe(1)
                            expect(JSON.stringify(server.getOpenAiRequestBodies())).not.toContain(unsentDraft)

                            await input.fill("")
                            await closeCurrentTask(sidebar)
                            expect(server.openAiRequestCount).toBe(1)
                        })
                    }

                    await verifyDraft(
                        { type: "tool", name: "qna_respond", arguments: { response: "E2E_UNSENT_QNA_TURN_END" } },
                        "E2E_UNSENT_QNA_TURN_END",
                    )
                    await verifyDraft(
                        {
                            type: "tool",
                            name: "generate_report",
                            arguments: { title: "E2E_UNSENT_REPORT_TURN_END", content: "E2E_UNSENT_REPORT_CONTENT" },
                        },
                        "E2E_UNSENT_REPORT_TURN_END",
                    )
                    await verifyDraft(
                        {
                            type: "tool",
                            name: "make_plan",
                            arguments: { response: "E2E_UNSENT_PLAN_TURN_END", needs_more_exploration: false },
                        },
                        "E2E_UNSENT_PLAN_TURN_END",
                    )
                    await verifyDraft(
                        {
                            type: "tool",
                            name: "ask_followup_question",
                            arguments: {
                                question: "E2E_UNSENT_FOLLOWUP_TURN_END",
                                options: ["E2E_UNSENT_FOLLOWUP_OPTION_A", "E2E_UNSENT_FOLLOWUP_OPTION_B"],
                            },
                        },
                        "E2E_UNSENT_FOLLOWUP_TURN_END",
                    )
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
        ]

        await functionalJourney(steps)
    },
)

e2e(
    "Task lifecycle - streaming draft ownership shares one DeepSeek session",
    async ({ helper, page, server, sidebar, userDataDir }) => {
        e2e.setTimeout(600_000)
        await helper.signin(sidebar)
        await selectProfile(sidebar, E2E_PROFILE_NAMES.mockDeepSeek)
        await functionalJourney([
            {
                name: "A keyboard-typed draft stays local when a partial stream ends with attempt_completion",
                run: async () => {
                    server.resetOpenAiMock()
                    server.enqueueResponses(
                        "deepseek-chat",
                        {
                            type: "tool",
                            id: "call_unsent_draft_stream_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_UNSENT_DRAFT_STREAM_DONE" },
                            reasoning: "E2E_UNSENT_DRAFT_PARTIAL_REASONING",
                            afterReasoningDelayMs: 5_000,
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_unsent_draft_stream_request",
                            message: "An unsent draft triggered an extra request after a streamed turn end",
                        },
                    )

                    await sendTask(sidebar, "E2E_UNSENT_DRAFT_STREAM_TASK")
                    await expect(sidebar.getByText("E2E_UNSENT_DRAFT_PARTIAL_REASONING", { exact: false })).toHaveCount(1, {
                        timeout: 60_000,
                    })
                    await expect.poll(() => server.getRequestCount("deepseek-chat")).toBe(1)
                    await expect(sidebar.locator('[data-testid="send-button"][data-action="cancel"]')).toBeVisible()

                    const unsentDraft = "E2E_STREAM_TURN_END_DRAFT_MUST_STAY_LOCAL"
                    const input = sidebar.getByTestId("chat-input")
                    await input.click()
                    await input.pressSequentially(unsentDraft, { delay: 20 })
                    await expectComposerText(input, unsentDraft)

                    await expect(sidebar.getByText("E2E_UNSENT_DRAFT_STREAM_DONE", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await page.waitForTimeout(1_000)

                    await expectComposerText(input, unsentDraft)
                    const submittedFeedback = sidebar
                        .getByTestId(/^(?:direct|queued)-user-input$/)
                        .filter({ hasText: unsentDraft })
                    await expect(submittedFeedback).toHaveCount(0)
                    expect(server.getRequestCount("deepseek-chat")).toBe(1)
                    expect(
                        JSON.stringify(server.getMockConsumptions("deepseek-chat").map((entry) => entry.requestBody)),
                    ).not.toContain(unsentDraft)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "Cancel after a visible partial stream stops it and resumes exactly once",
                run: async () => {
                    const closeButton = sidebar.getByRole("button", { name: "Close Task", exact: true })
                    if (await closeButton.isVisible()) {
                        await closeButton.click()
                        await expect(closeButton).toHaveCount(0)
                    }
                    const composer = sidebar.getByTestId("chat-input")
                    await composer.fill("")
                    await expectComposerText(composer, "")
                    server.resetOpenAiMock()
                    const tailGate = "cancel-after-reasoning"
                    server.enqueueResponses(
                        "deepseek-chat",
                        {
                            type: "tool",
                            id: "call_stream_cancelled_before_delivery",
                            name: "attempt_completion",
                            arguments: { result: "E2E_STREAM_CANCELLED_TOOL_MUST_NOT_RENDER" },
                            reasoning: "E2E_STREAM_PARTIAL_BEFORE_CANCEL",
                            afterReasoningGate: tailGate,
                        },
                        {
                            type: "tool",
                            id: "call_stream_cancel_resumed_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_STREAM_CANCEL_RESUME_OK" },
                            expectedRequestIncludes: ["E2E_STREAM_CANCEL_RESUME_DRAFT"],
                            expectedRequestExcludes: ["E2E_STREAM_CANCELLED_TOOL_MUST_NOT_RENDER"],
                        },
                    )

                    await sendTask(sidebar, "E2E_STREAM_CANCEL_TASK")
                    const partial = sidebar.getByText("E2E_STREAM_PARTIAL_BEFORE_CANCEL", { exact: false })
                    await expect(partial).toHaveCount(1, { timeout: 60_000 })
                    await expect.poll(() => server.getRequestCount("deepseek-chat")).toBe(1)

                    const taskFooter = sidebar.getByRole("contentinfo")
                    const cancelButton = taskFooter.locator('[data-testid="send-button"][data-action="cancel"]')
                    await expect(cancelButton).toBeVisible({ timeout: 30_000 })
                    await startFooterActionStabilityObserver(sidebar, ["Cancel task"], '[data-testid="send-button"]')
                    await sidebar.page().waitForTimeout(1_000)
                    const footerStabilityEvents = await stopFooterActionStabilityObserver(sidebar)
                    expect(footerStabilityEvents).toEqual([])
                    await cancelButton.click()
                    await expect
                        .poll(() => server.getMockConsumptions("deepseek-chat")[0]?.abortedAtMs)
                        .toEqual(expect.any(Number))
                    server.releaseResponseGate(tailGate)

                    const resumeButton = taskFooter.locator('[data-testid="send-button"][data-action="resume"]')
                    await expect(resumeButton).toBeVisible({ timeout: 30_000 })
                    await expect(cancelButton).toHaveCount(0)
                    await expect(sidebar.getByText("E2E_STREAM_CANCELLED_TOOL_MUST_NOT_RENDER", { exact: false })).toHaveCount(0)
                    await expect(partial).toHaveCount(1)
                    expect(server.getRequestCount("deepseek-chat")).toBe(1)

                    const input = sidebar.getByTestId("chat-input")
                    await expect(input).toBeEnabled()
                    await input.fill("E2E_STREAM_CANCEL_RESUME_DRAFT")
                    await resumeButton.click()
                    await expectComposerText(input, "")
                    await expectSingleUserFeedback(sidebar, "E2E_STREAM_CANCEL_RESUME_DRAFT")
                    await expect(sidebar.getByText("E2E_STREAM_CANCEL_RESUME_OK", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expect.poll(() => server.getRequestCount("deepseek-chat")).toBe(2)
                    expect(server.getMockConsumptions("deepseek-chat")[1].contractError).toBeUndefined()
                    const thinkingButton = sidebar.getByRole("button", { name: "Thinking", exact: true }).last()
                    await expect(thinkingButton).toBeVisible()
                    await thinkingButton.click()
                    await expect(partial).toHaveCount(1)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
        ])
    },
)

e2e(
    "Task lifecycle - cancel, resume and follow-up replies share one session",
    async ({ helper, page, server, sidebar, userDataDir }) => {
        e2e.setTimeout(900_000)
        await helper.signin(sidebar)

        /** Return to the empty composer so the next step starts its own task. */
        const returnToEmptyChat = async (): Promise<void> => {
            const closeButton = sidebar.getByRole("button", { name: "Close Task", exact: true })
            if (await closeButton.isVisible()) {
                await closeButton.click()
                await expect(closeButton).toHaveCount(0)
            }
            const input = sidebar.getByTestId("chat-input")
            await input.fill("")
            await expectComposerText(input, "")
        }

        const steps: FunctionalStep[] = [
            {
                name: "Cancel, Resume, and a post-completion turn preserve draft ownership",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    const replyGate = "cancel-before-output"
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            name: "attempt_completion",
                            arguments: { result: "E2E_CANCELLED_RESPONSE_MUST_NOT_RENDER" },
                            holdUntilReleased: replyGate,
                        },
                        {
                            type: "tool",
                            id: "call_cancel_resume_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_RESUME_CONTINUATION_OK" },
                        },
                        {
                            type: "tool",
                            name: "attempt_completion",
                            arguments: { result: "E2E_POST_COMPLETION_TURN_OK" },
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_additional_request",
                            message: "Unexpected request after post-completion turn",
                        },
                    )

                    await sendTask(sidebar, "E2E_CANCEL_RESUME_TASK")
                    await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                    const cancelButton = sidebar.locator('[data-testid="send-button"][data-action="cancel"]')
                    await expect(cancelButton).toBeVisible({ timeout: 30_000 })
                    await cancelButton.click()
                    await expect
                        .poll(() => server.getMockConsumptions("openai-compatible-chat")[0]?.abortedAtMs)
                        .toEqual(expect.any(Number))
                    server.releaseResponseGate(replyGate)

                    const resumeButton = sidebar.locator('[data-testid="send-button"][data-action="resume"]').first()
                    await expect(resumeButton).toBeVisible({ timeout: 30_000 })
                    const input = sidebar.getByTestId("chat-input")
                    await expect(input).toBeEnabled()
                    await input.fill("E2E_RESUME_DRAFT")
                    await resumeButton.click()
                    await expectComposerText(input, "")
                    await expectSingleUserFeedback(sidebar, "E2E_RESUME_DRAFT")
                    await expect(sidebar.getByText("E2E_RESUME_CONTINUATION_OK", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expect(sidebar.getByText("E2E_CANCELLED_RESPONSE_MUST_NOT_RENDER", { exact: false })).toHaveCount(0)
                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    expect(JSON.stringify(server.getOpenAiRequestBodies()[1])).toContain("E2E_RESUME_DRAFT")
                    await expect(resumeButton).not.toBeVisible()
                    const taskFooter = sidebar.getByRole("contentinfo")
                    await expect(taskFooter.getByText("Start New Task", { exact: true })).toBeVisible()

                    await submitWithEnter(sidebar, "E2E_POST_COMPLETION_INPUT")
                    await expect(sidebar.getByText("E2E_POST_COMPLETION_TURN_OK", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expect.poll(() => server.openAiRequestCount).toBe(3)
                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    expectRequestUserFeedbackOnce(consumptions[2], "E2E_POST_COMPLETION_INPUT")
                    expect(consumptions[2].requestToolResults).toEqual([
                        {
                            callId: consumptions[1].toolCallId,
                            content: expect.stringContaining("[attempt_completion] Result: Done"),
                        },
                    ])
                    await expect(taskFooter.getByText("Start New Task", { exact: true })).toBeVisible()

                    await closeCurrentTask(sidebar)
                    await reopenTask(sidebar, "E2E_CANCEL_RESUME_TASK")
                    await expect(taskFooter.getByText("Start New Task", { exact: true })).toBeVisible({ timeout: 30_000 })
                    await expect(taskFooter.locator('[data-testid="send-button"][data-action="resume"]')).toHaveCount(0)
                    await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                    await page.waitForTimeout(500)
                    expect(server.openAiRequestCount).toBe(3)
                    expect(await readBlankMessageRows(sidebar)).toEqual([])
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "Consecutive QNA and report feedback submit with Enter",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_turn_end_first_qna",
                            name: "qna_respond",
                            arguments: { response: "E2E_QNA_FIRST" },
                        },
                        {
                            type: "tool",
                            id: "call_turn_end_second_qna",
                            name: "qna_respond",
                            arguments: { response: "E2E_QNA_SECOND" },
                        },
                        {
                            type: "tool",
                            id: "call_turn_end_report",
                            name: "generate_report",
                            arguments: { title: "E2E_REPORT_TITLE", content: "E2E_REPORT_CONTENT" },
                        },
                        { type: "tool", name: "attempt_completion", arguments: { result: "E2E_TURN_END_INPUT_OK" } },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_additional_request",
                            message: "Unexpected request after turn-end input test",
                        },
                    )

                    await sendTask(sidebar, "E2E_TURN_END_INPUT_TASK")
                    await expect(sidebar.getByText("E2E_QNA_FIRST", { exact: true })).toBeVisible({ timeout: 60_000 })
                    await expectNoConflictingDecisionButtons(sidebar)
                    await closeCurrentTask(sidebar)
                    await reopenTask(sidebar, "E2E_TURN_END_INPUT_TASK")
                    await expect(sidebar.getByText("E2E_QNA_FIRST", { exact: true })).toBeVisible()
                    await expectNoConflictingDecisionButtons(sidebar)
                    await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                    expect(server.openAiRequestCount).toBe(1)
                    await submitWithEnter(sidebar, "E2E_QNA_FIRST_FEEDBACK")
                    await expect(sidebar.getByText("E2E_QNA_SECOND", { exact: true })).toBeVisible({ timeout: 60_000 })
                    await expectNoConflictingDecisionButtons(sidebar)
                    await submitWithEnter(sidebar, "E2E_QNA_SECOND_FEEDBACK")
                    await expect(sidebar.getByText("E2E_REPORT_TITLE", { exact: true })).toBeVisible({ timeout: 60_000 })
                    await expect(sidebar.getByText("E2E_REPORT_CONTENT", { exact: true })).toBeVisible()
                    await expectNoConflictingDecisionButtons(sidebar)
                    await closeCurrentTask(sidebar)
                    await reopenTask(sidebar, "E2E_TURN_END_INPUT_TASK")
                    await expect(sidebar.getByText("E2E_REPORT_TITLE", { exact: true })).toBeVisible()
                    await expect(sidebar.getByText("E2E_REPORT_CONTENT", { exact: true })).toBeVisible()
                    await expectNoConflictingDecisionButtons(sidebar)
                    await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                    expect(server.openAiRequestCount).toBe(3)
                    await submitWithEnter(sidebar, "E2E_REPORT_FEEDBACK")
                    await expect(sidebar.getByText("E2E_TURN_END_INPUT_OK", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expect(sidebar.getByRole("contentinfo").getByText("Start New Task", { exact: true })).toBeVisible()

                    await expect.poll(() => server.openAiRequestCount).toBe(4)
                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    const feedbacks = ["E2E_QNA_FIRST_FEEDBACK", "E2E_QNA_SECOND_FEEDBACK", "E2E_REPORT_FEEDBACK"]
                    for (const [index] of feedbacks.entries()) {
                        const request = consumptions[index + 1]
                        expectRequestUserFeedbackOnce(request, ...feedbacks.slice(0, index + 1))
                        expect(request.requestToolResults.map((result) => result.callId)).toEqual(
                            consumptions.slice(0, index + 1).map((entry) => entry.toolCallId),
                        )
                    }
                    await page.waitForTimeout(500)
                    expect(server.openAiRequestCount).toBe(4)
                    expect(await readBlankMessageRows(sidebar)).toEqual([])
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "Restored options, free text and live replies each reach the provider once",
                run: async () => {
                    await returnToEmptyChat()

                    const finishStage = async (requests: number) => {
                        await closeCurrentTask(sidebar)
                        const input = sidebar.getByTestId("chat-input")
                        await expect(input).toBeEnabled()
                        await expectComposerText(input, "")
                        await expect(sidebar.getByTestId("direct-user-input")).toHaveCount(0)
                        expect(server.openAiRequestCount).toBe(requests)
                        const consumptions = server.getMockConsumptions("openai-compatible-chat")
                        expect(consumptions).toHaveLength(requests)
                        expect(consumptions.filter((entry) => entry.contractError !== undefined)).toEqual([])
                    }

                    await e2e.step("History restore preserves selection and combines the current draft", async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                id: "call_followup_history",
                                name: "ask_followup_question",
                                arguments: {
                                    question: "E2E_FOLLOWUP_HISTORY_QUESTION",
                                    options: ["E2E_FOLLOWUP_OPTION_A", "E2E_FOLLOWUP_OPTION_B"],
                                },
                            },
                            {
                                type: "tool",
                                id: "call_followup_qna",
                                name: "qna_respond",
                                arguments: { response: "E2E_FOLLOWUP_SELECTION_ACCEPTED" },
                                expectedRequestIncludes: ["E2E_FOLLOWUP_OPTION_B", "E2E_FOLLOWUP_DRAFT_NOTE"],
                                expectedToolResultCount: 1,
                                // The restored follow-up settles its call without repeating the reply body.
                                expectedToolResults: [{ callId: "call_followup_history", contentIncludes: "<feedback>" }],
                                requireCompleteToolPairing: true,
                            },
                            {
                                type: "tool",
                                id: "call_followup_completion",
                                name: "attempt_completion",
                                arguments: { result: "E2E_FOLLOWUP_HISTORY_OK" },
                                expectedRequestIncludes: ["E2E_FOLLOWUP_QNA_FEEDBACK"],
                                expectedToolResultCount: 2,
                                // This reopened Q&A already owns a durable cancellation result; its reply is a new user input.
                                expectedToolResults: [
                                    {
                                        callId: "call_followup_qna",
                                        contentIncludes: "Tool call cancelled before a canonical result was accepted.",
                                    },
                                ],
                                requireCompleteToolPairing: true,
                            },
                        )

                        const taskText = "E2E_FOLLOWUP_HISTORY_TASK"
                        await sendTask(sidebar, taskText)
                        await expect(sidebar.getByText("E2E_FOLLOWUP_HISTORY_QUESTION", { exact: true })).toBeVisible({
                            timeout: 60_000,
                        })
                        await expect(sidebar.getByText("E2E_FOLLOWUP_OPTION_A", { exact: true })).toBeVisible()
                        await expect(sidebar.getByText("E2E_FOLLOWUP_OPTION_B", { exact: true })).toBeVisible()
                        await expectNoDecisionButtons(sidebar)

                        await closeCurrentTask(sidebar)
                        await reopenTask(sidebar, taskText)
                        await expect(sidebar.getByText("E2E_FOLLOWUP_HISTORY_QUESTION", { exact: true })).toBeVisible()
                        await expect(sidebar.getByText("E2E_FOLLOWUP_OPTION_A", { exact: true })).toBeVisible()
                        const selectedOption = sidebar.getByRole("button", {
                            name: "E2E_FOLLOWUP_OPTION_B",
                            exact: true,
                        })
                        await expect(selectedOption).toBeEnabled()
                        await expectNoDecisionButtons(sidebar)
                        await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                        await page.waitForTimeout(500)
                        expect(server.openAiRequestCount).toBe(1)

                        const input = sidebar.getByTestId("chat-input")
                        await input.fill("E2E_FOLLOWUP_DRAFT_NOTE")
                        await selectedOption.click()
                        await expectComposerText(input, "")
                        await expect(sidebar.getByText("E2E_FOLLOWUP_SELECTION_ACCEPTED", { exact: true })).toBeVisible({
                            timeout: 60_000,
                        })
                        await expectSingleUserFeedback(sidebar, "E2E_FOLLOWUP_OPTION_B: E2E_FOLLOWUP_DRAFT_NOTE")
                        await expect(selectedOption).toHaveAttribute("aria-pressed", "true")
                        await expect.poll(() => server.openAiRequestCount).toBe(2)
                        expectRequestUserFeedbackOnce(
                            server.getMockConsumptions("openai-compatible-chat")[1],
                            "E2E_FOLLOWUP_OPTION_B: E2E_FOLLOWUP_DRAFT_NOTE",
                        )

                        await closeCurrentTask(sidebar)
                        await reopenTask(sidebar, taskText)
                        await expectSingleUserFeedback(sidebar, "E2E_FOLLOWUP_OPTION_B: E2E_FOLLOWUP_DRAFT_NOTE")
                        await expect(selectedOption).toHaveAttribute("aria-pressed", "true")
                        expect(server.openAiRequestCount).toBe(2)

                        await submitWithEnter(sidebar, "E2E_FOLLOWUP_QNA_FEEDBACK")
                        await expect(sidebar.getByText("E2E_FOLLOWUP_HISTORY_OK", { exact: false }).last()).toBeVisible({
                            timeout: 60_000,
                        })
                        await expect.poll(() => server.openAiRequestCount).toBe(3)
                        expectRequestUserFeedbackOnce(
                            server.getMockConsumptions("openai-compatible-chat")[2],
                            "E2E_FOLLOWUP_OPTION_B: E2E_FOLLOWUP_DRAFT_NOTE",
                            "E2E_FOLLOWUP_QNA_FEEDBACK",
                        )
                        await finishStage(3)
                    })

                    await e2e.step("Restored free-text Enter leaves no empty continuation row", async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                id: "call_restored_followup_free_text",
                                name: "ask_followup_question",
                                arguments: {
                                    question: "E2E_RESTORED_FOLLOWUP_FREE_TEXT_QUESTION",
                                    options: ["E2E_RESTORED_FOLLOWUP_A", "E2E_RESTORED_FOLLOWUP_B"],
                                },
                            },
                            {
                                type: "tool",
                                id: "call_restored_followup_free_text_done",
                                name: "attempt_completion",
                                arguments: { result: "E2E_RESTORED_FOLLOWUP_FREE_TEXT_OK" },
                                expectedRequestIncludes: ["E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY"],
                                expectedToolResultCount: 1,
                                expectedToolResults: [
                                    { callId: "call_restored_followup_free_text", contentIncludes: "<feedback>" },
                                ],
                                requireCompleteToolPairing: true,
                            },
                        )

                        const taskText = "E2E_RESTORED_FOLLOWUP_FREE_TEXT_TASK"
                        await sendTask(sidebar, taskText)
                        await expect(sidebar.getByText("E2E_RESTORED_FOLLOWUP_FREE_TEXT_QUESTION", { exact: true })).toBeVisible({
                            timeout: 60_000,
                        })

                        await closeCurrentTask(sidebar)
                        await reopenTask(sidebar, taskText)
                        await submitWithEnter(sidebar, "E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY")
                        await expect(
                            sidebar.getByText("E2E_RESTORED_FOLLOWUP_FREE_TEXT_OK", { exact: false }).last(),
                        ).toBeVisible({ timeout: 60_000 })
                        expectRequestUserFeedbackOnce(
                            server.getMockConsumptions("openai-compatible-chat")[1],
                            "E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY",
                        )
                        await expectSingleUserFeedback(sidebar, "E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY")
                        const directInputs = sidebar.getByTestId("direct-user-input")
                        await expect(directInputs).toHaveCount(2)
                        expect((await directInputs.allTextContents()).map((text) => text.trim())).toEqual([
                            taskText,
                            "E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY",
                        ])

                        await closeCurrentTask(sidebar)
                        await reopenTask(sidebar, taskText)
                        await expectSingleUserFeedback(sidebar, "E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY")
                        await expect(directInputs).toHaveCount(2)
                        expect((await directInputs.allTextContents()).map((text) => text.trim())).toEqual([
                            taskText,
                            "E2E_RESTORED_FOLLOWUP_CUSTOM_REPLY",
                        ])
                        expect(await readBlankMessageRows(sidebar)).toEqual([])
                        await finishStage(2)
                    })

                    await e2e.step("Live option and free-text Enter render once and reach the next user input", async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                id: "call_followup_option_only",
                                name: "ask_followup_question",
                                arguments: {
                                    question: "E2E_FOLLOWUP_OPTION_ONLY_QUESTION",
                                    options: ["E2E_FOLLOWUP_OPTION_ONLY_A", "E2E_FOLLOWUP_OPTION_ONLY_B"],
                                },
                            },
                            {
                                type: "tool",
                                id: "call_followup_free_text",
                                name: "ask_followup_question",
                                arguments: {
                                    question: "E2E_FOLLOWUP_FREE_TEXT_QUESTION",
                                    options: ["E2E_FOLLOWUP_FREE_TEXT_A", "E2E_FOLLOWUP_FREE_TEXT_B"],
                                },
                                expectedRequestIncludes: ["E2E_FOLLOWUP_OPTION_ONLY_B"],
                                expectedToolResultCount: 1,
                                expectedToolResults: [
                                    { callId: "call_followup_option_only", contentIncludes: "The user response was received." },
                                ],
                                requireCompleteToolPairing: true,
                            },
                            {
                                type: "tool",
                                id: "call_followup_visible_completion",
                                name: "attempt_completion",
                                arguments: { result: "E2E_FOLLOWUP_VISIBLE_FEEDBACK_OK" },
                                expectedRequestIncludes: ["E2E_FOLLOWUP_CUSTOM_FEEDBACK"],
                                expectedToolResultCount: 2,
                                expectedToolResults: [
                                    { callId: "call_followup_free_text", contentIncludes: "The user response was received." },
                                ],
                                requireCompleteToolPairing: true,
                            },
                        )

                        const taskText = "E2E_FOLLOWUP_VISIBLE_FEEDBACK_TASK"
                        await sendTask(sidebar, taskText)
                        await expect(sidebar.getByText("E2E_FOLLOWUP_OPTION_ONLY_QUESTION", { exact: true })).toBeVisible({
                            timeout: 60_000,
                        })

                        await sidebar.getByRole("button", { name: "E2E_FOLLOWUP_OPTION_ONLY_B", exact: true }).click()
                        await expect(sidebar.getByText("E2E_FOLLOWUP_FREE_TEXT_QUESTION", { exact: true })).toBeVisible({
                            timeout: 60_000,
                        })
                        await expectSingleUserFeedback(sidebar, "E2E_FOLLOWUP_OPTION_ONLY_B")

                        await submitWithEnter(sidebar, "E2E_FOLLOWUP_CUSTOM_FEEDBACK")
                        await expect(sidebar.getByText("E2E_FOLLOWUP_VISIBLE_FEEDBACK_OK", { exact: false }).last()).toBeVisible({
                            timeout: 60_000,
                        })
                        await expectSingleUserFeedback(sidebar, "E2E_FOLLOWUP_CUSTOM_FEEDBACK")
                        await expect.poll(() => server.openAiRequestCount).toBe(3)
                        const consumptions = server.getMockConsumptions("openai-compatible-chat")
                        expectRequestUserFeedbackOnce(consumptions[1], "E2E_FOLLOWUP_OPTION_ONLY_B")
                        expectRequestUserFeedbackOnce(
                            consumptions[2],
                            "E2E_FOLLOWUP_OPTION_ONLY_B",
                            "E2E_FOLLOWUP_CUSTOM_FEEDBACK",
                        )

                        await closeCurrentTask(sidebar)
                        await reopenTask(sidebar, taskText)
                        await expectSingleUserFeedback(sidebar, "E2E_FOLLOWUP_OPTION_ONLY_B")
                        await expectSingleUserFeedback(sidebar, "E2E_FOLLOWUP_CUSTOM_FEEDBACK")
                        await finishStage(3)
                    })

                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "A recorded request for acknowledgment shows the report and never blocks the run",
                run: async () => {
                    await returnToEmptyChat()
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_status_report",
                            name: "status_update",
                            arguments: { response: "E2E_STATUS_REPORT", requires_acknowledgment: true },
                        },
                        {
                            type: "tool",
                            id: "call_status_read",
                            name: "read_file",
                            arguments: { path: "README.md" },
                            expectedToolResults: [{ callId: "call_status_report", contentIncludes: "[Message displayed." }],
                        },
                        {
                            type: "tool",
                            id: "call_status_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_STATUS_REPORT_OK" },
                            expectedToolResults: [{ callId: "call_status_read", contentIncludes: "# Test Workspace" }],
                        },
                    )

                    await sendTask(sidebar, "E2E_STATUS_REPORT_TASK")
                    await expect(
                        sidebar.getByTestId("phase-report-row").getByText("E2E_STATUS_REPORT", { exact: true }),
                    ).toBeVisible({ timeout: 60_000 })
                    await expect(sidebar.getByText("E2E_STATUS_REPORT_OK", { exact: false }).last()).toBeVisible({
                        timeout: 60_000,
                    })
                    await expect(sidebar.getByRole("contentinfo").getByText("Acknowledge", { exact: true })).toHaveCount(0)
                    await expect.poll(() => server.openAiRequestCount).toBe(3)
                    await page.waitForTimeout(500)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
        ]

        await functionalJourney(steps)
    },
)

e2e(
    "OpenAI Responses - completed make_plan stops post-tool reasoning before handing control back",
    async ({ dlineDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configureGpt56ResponsesProfile(dlineDir)
        server.resetOpenAiMock()

        const planText = "E2E_TURN_END_PLAN_READY"
        const forbiddenReasoning = "E2E_REASONING_AFTER_COMPLETED_MAKE_PLAN_MUST_NOT_STREAM"
        server.enqueueResponses("openai-compatible-responses", {
            type: "tool-with-completion-snapshots",
            id: "call_completed_make_plan",
            name: "make_plan",
            arguments: { response: planText, needs_more_exploration: false },
            reasoning: "E2E_REASONING_BEFORE_MAKE_PLAN",
            afterToolCompletionReasoning: forbiddenReasoning,
            afterToolCompletionDelayMs: 2_000,
            afterToolCompletionHoldMs: 30_000,
        })

        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await selectProfile(sidebar, E2E_PROFILE_NAMES.mockOpenAiResponses)

            await sendTask(sidebar, "E2E_COMPLETED_MAKE_PLAN_STOPS_STREAM_TASK")
            await expect(sidebar.getByText(planText, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
            await expect
                .poll(() => server.getMockConsumptions("openai-compatible-responses")[0]?.abortedAtMs, { timeout: 10_000 })
                .not.toBeUndefined()
            await expect(sidebar.getByTestId("chat-input")).toBeEnabled({ timeout: 30_000 })
            await page.waitForTimeout(750)
            await expect(sidebar.getByText(forbiddenReasoning, { exact: false })).toHaveCount(0)
            const consumption = server.getMockConsumptions("openai-compatible-responses")[0]
            expect(consumption?.requestBody).toMatchObject({ model: "gpt-5.6-sol" })
            expect(consumption?.contractError).toBeUndefined()
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await app.close()
        }
    },
)

e2e(
    "Task history - reopening an awaiting make_plan preserves stores without rewriting them",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        await configureGpt56ResponsesProfile(dlineDir)
        server.resetOpenAiMock()

        const taskText = "E2E_MAKE_PLAN_READ_ONLY_REOPEN_TASK"
        const reasoningText = "E2E_MAKE_PLAN_PERSISTED_REASONING"
        const planText = "E2E_MAKE_PLAN_PERSISTED_RESPONSE"
        server.enqueueResponses("openai-compatible-responses", {
            type: "tool-with-completion-snapshots",
            id: "call_persisted_make_plan",
            name: "make_plan",
            arguments: { response: planText, needs_more_exploration: false },
            reasoning: reasoningText,
        })

        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await selectProfile(sidebar, E2E_PROFILE_NAMES.mockOpenAiResponses)

            await sendTask(sidebar, taskText)
            await expect(sidebar.getByText(planText, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
            await expect(sidebar.getByTestId("chat-input")).toBeEnabled({ timeout: 30_000 })
            const taskId = await onlyTaskId(dlineDocsDir)
            await expect
                .poll(async () => (await readTaskConversationText(dlineDocsDir, taskId)).includes(planText), { timeout: 30_000 })
                .toBe(true)
            // The baseline checkpoint commits after the plan is on screen and then
            // stamps its hash onto the checkpoint row. Closing does not cancel it,
            // so wait for that write; otherwise it lands between the two snapshots.
            await expect
                .poll(async () => (await readTaskUiMessagesText(dlineDocsDir, taskId)).includes('"lastCheckpointHash"'), {
                    timeout: 30_000,
                })
                .toBe(true)
            await closeCurrentTask(sidebar)
            await waitForTaskRelease(dlineDocsDir, taskId)

            const [uiBefore, apiBefore] = await Promise.all([
                readTaskUiMessagesText(dlineDocsDir, taskId),
                readTaskConversationText(dlineDocsDir, taskId),
            ])
            expect(uiBefore).toContain(reasoningText)
            expect(uiBefore).toContain(planText)
            expect(apiBefore).toContain(reasoningText)
            expect(apiBefore).toContain(planText)

            await reopenTask(sidebar, taskText)
            await expect(sidebar.getByText(planText, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
            await page.waitForTimeout(1_250)

            const [uiAfter, apiAfter] = await Promise.all([
                readTaskUiMessagesText(dlineDocsDir, taskId),
                readTaskConversationText(dlineDocsDir, taskId),
            ])
            expect(uiAfter).toBe(uiBefore)
            // Reopening a finished task must not append to or rewrite its conversation.
            expect(apiAfter).toBe(apiBefore)

            await sidebar.getByRole("button", { name: "Thinking", exact: true }).last().click()
            await expect(sidebar.getByText(reasoningText, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
            const consumption = server.getMockConsumptions("openai-compatible-responses")[0]
            expect(consumption?.requestBody).toMatchObject({ model: "gpt-5.6-sol" })
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await app.close()
        }
    },
)

e2e(
    "Thinking restore - gpt-5.6-sol survives cancel, close, reopen, and explicit resume without losing reasoning",
    async ({ dlineDir, dlineDocsDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(240_000)
        await configureGpt56ResponsesProfile(dlineDir)
        server.resetOpenAiMock()

        const firstReasoning = "E2E_GPT56_REASONING_BEFORE_CANCEL"
        const secondReasoning = "E2E_GPT56_REASONING_BEFORE_CLOSE"
        const intermediateDraft = "E2E_GPT56_CANCEL_RESUME_DRAFT"
        const finalDraft = "E2E_GPT56_HISTORY_RESUME_DRAFT"
        server.enqueueResponses(
            "openai-compatible-responses",
            {
                type: "tool-with-completion-snapshots",
                id: "call_gpt56_cancelled_completion",
                name: "attempt_completion",
                arguments: { result: "E2E_GPT56_CANCELLED_RESPONSE_MUST_NOT_RENDER" },
                reasoning: firstReasoning,
                afterReasoningDelayMs: 30_000,
            },
            {
                type: "tool-with-completion-snapshots",
                id: "call_gpt56_closed_completion",
                name: "attempt_completion",
                arguments: { result: "E2E_GPT56_CLOSED_RESPONSE_MUST_NOT_RENDER" },
                reasoning: secondReasoning,
                afterReasoningDelayMs: 30_000,
                expectedRequestIncludes: [intermediateDraft],
            },
            {
                type: "tool-with-completion-snapshots",
                id: "call_gpt56_restored_completion",
                name: "attempt_completion",
                arguments: { result: "E2E_GPT56_HISTORY_RESUME_OK" },
                expectedRequestIncludes: ["The previous task session was closed and has now been restored.", finalDraft],
            },
        )

        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await selectProfile(sidebar, E2E_PROFILE_NAMES.mockOpenAiResponses)

            const taskText = "E2E_GPT56_CANCEL_CLOSE_HISTORY_TASK"
            await sendTask(sidebar, taskText)
            await expect(sidebar.getByText(firstReasoning, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
            await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(1)

            const taskFooter = sidebar.getByRole("contentinfo")
            const cancelButton = taskFooter.locator('[data-testid="send-button"][data-action="cancel"]')
            await expect(cancelButton).toBeVisible({ timeout: 30_000 })
            await cancelButton.click()
            await expect
                .poll(() => server.getMockConsumptions("openai-compatible-responses")[0]?.abortedAtMs, { timeout: 30_000 })
                .not.toBeUndefined()

            const resumeAfterCancel = taskFooter.locator('[data-testid="send-button"][data-action="resume"]')
            await expect(resumeAfterCancel).toBeVisible({ timeout: 30_000 })
            const input = sidebar.getByTestId("chat-input")
            await input.fill(intermediateDraft)
            await resumeAfterCancel.click()
            await expectComposerText(input, "")
            await expectSingleUserFeedback(sidebar, intermediateDraft)
            await expect(sidebar.getByText(secondReasoning, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
            await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(2)

            const taskId = await onlyTaskId(dlineDocsDir)
            await closeCurrentTask(sidebar)
            await expect
                .poll(() => server.getMockConsumptions("openai-compatible-responses")[1]?.abortedAtMs, { timeout: 30_000 })
                .not.toBeUndefined()
            await expect
                .poll(async () => (await readTaskConversationText(dlineDocsDir, taskId)).includes(secondReasoning), {
                    timeout: 30_000,
                })
                .toBe(true)
            // The closing runtime still settles rows (the round's checkpoint) until it releases the
            // task, so the baseline must be taken from the released task.
            await waitForTaskRelease(dlineDocsDir, taskId)

            const [uiBefore, apiBefore] = await Promise.all([
                readTaskUiMessagesText(dlineDocsDir, taskId),
                readTaskConversationText(dlineDocsDir, taskId),
            ])
            expect(uiBefore).toContain(firstReasoning)
            expect(uiBefore).toContain(secondReasoning)
            expect(apiBefore).toContain(firstReasoning)
            expect(apiBefore).toContain(secondReasoning)
            expect(apiBefore.match(/Response interrupted by user/g)?.length).toBe(2)

            await reopenTask(sidebar, taskText)
            const resumeAfterClose = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
            await expect(resumeAfterClose).toBeVisible({ timeout: 30_000 })
            await expect(sidebar.getByText("E2E_GPT56_CANCELLED_RESPONSE_MUST_NOT_RENDER", { exact: false })).toHaveCount(0)
            await expect(sidebar.getByText("E2E_GPT56_CLOSED_RESPONSE_MUST_NOT_RENDER", { exact: false })).toHaveCount(0)
            await page.waitForTimeout(1_250)

            const [uiAfter, apiAfter] = await Promise.all([
                readTaskUiMessagesText(dlineDocsDir, taskId),
                readTaskConversationText(dlineDocsDir, taskId),
            ])
            // Viewing a task from history is read-only: the Resume interaction is
            // synthesized for display and nothing is written until the user acts,
            // so a window that does not hold the task lock never writes its history.
            expect(uiAfter).toBe(uiBefore)
            expect(apiAfter).toBe(apiBefore)

            const thinkingButtons = sidebar.getByRole("button", { name: "Thinking", exact: true })
            await expect(thinkingButtons).toHaveCount(2)
            await thinkingButtons.first().click()
            await expect(sidebar.getByText(firstReasoning, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
            await thinkingButtons.last().click()
            await expect(sidebar.getByText(secondReasoning, { exact: false }).last()).toBeVisible({ timeout: 30_000 })

            await input.fill(finalDraft)
            await resumeAfterClose.click()
            await expectComposerText(input, "")
            await expectSingleUserFeedback(sidebar, finalDraft)
            await expect(sidebar.getByText("E2E_GPT56_HISTORY_RESUME_OK", { exact: false }).last()).toBeVisible({
                timeout: 60_000,
            })
            await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(3)
            const consumptions = server.getMockConsumptions("openai-compatible-responses")
            expect(consumptions).toHaveLength(3)
            for (const consumption of consumptions) {
                expect(consumption.requestBody).toMatchObject({ model: "gpt-5.6-sol" })
                expect(consumption.contractError).toBeUndefined()
            }
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await app.close()
        }
    },
)
