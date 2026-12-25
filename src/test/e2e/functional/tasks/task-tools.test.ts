import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectOwnedUserFeedback } from "@e2e/utils/compaction-request-oracle"
import { expectComposerText } from "@e2e/utils/composer"
import { type FunctionalStep, functionalJourney } from "@e2e/utils/functional-steps"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { captureRegion } from "@e2e/utils/region-screenshot"
import { readTaskActivities, readTaskConversationText } from "@e2e/utils/task-instance-store"
import { sendTask, setAutoApproveAction } from "@e2e/utils/task-tool-fixture"
import { startFooterActionStabilityObserver, stopFooterActionStabilityObserver } from "@e2e/utils/ui-stability"
import { expect, type Frame, type Page } from "@playwright/test"
import { type ApprovalFixtures, checkLineMatching, checkReplaceText } from "./file-approval-scenarios"
import {
    checkApprovedRead,
    checkApprovedWrite,
    checkBackgroundCancel,
    checkBatchCancel,
    checkForegroundCancel,
    seedBackgroundAgent,
} from "./task-cancel-scenarios"

/**
 * How long an approved file edit may take to reach the disk.
 *
 * The write cannot land sooner than about four seconds after Approve:
 * WriteToFileToolHandler waits 300 ms for the diff view and 3.5 s for
 * diagnostics before saving, and a task's first edit also waits for the
 * checkpoint baseline, which is often still initializing when Approve is
 * clicked. The default 5 s poll left well under a second for all of that.
 */
const APPROVED_WRITE_TIMEOUT_MS = 10_000

/** Terminal execution modes the settings dropdown offers for `execute_command`. */
type TerminalExecutionMode = "vscodeTerminal" | "backgroundExec"

const TERMINAL_EXECUTION_MODE_LABELS: Record<TerminalExecutionMode, string> = {
    vscodeTerminal: "VS Code Terminal",
    backgroundExec: "Background Exec",
}

/**
 * Select the terminal execution mode for the tasks that start afterwards.
 *
 * The mode is global state that outlives a task, so a journey step that needs
 * commands in the VS Code terminal must restore `vscodeTerminal` explicitly
 * instead of assuming the installation default.
 */
async function selectTerminalExecutionMode(page: Page, sidebar: Frame, mode: TerminalExecutionMode): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
    await sidebar.getByTestId("tab-terminal").click()
    const dropdown = sidebar.locator("#terminal-execution-mode")
    const currentMode = () => dropdown.evaluate((element) => (element as HTMLSelectElement).value)
    if ((await currentMode()) !== mode) {
        await dropdown.click()
        await sidebar.getByRole("option", { name: TERMINAL_EXECUTION_MODE_LABELS[mode], exact: true }).click()
    }
    await expect.poll(currentMode).toBe(mode)
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
}

async function expectSingleUserFeedback(sidebar: Frame, text: string): Promise<void> {
    const feedback = sidebar.getByTestId(/^(?:user|queued)-input-markdown-scroll$/).filter({ hasText: text })
    await expect(feedback).toHaveCount(1)
    await expect(feedback).toHaveText(text)
}

async function expectComposerSendReady(sidebar: Frame): Promise<void> {
    await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
    await expect(sidebar.getByTestId("send-button")).toHaveAttribute("data-action", /^(?:send|resume)$/)
}

/**
 * End a journey step at the Home composer.
 *
 * Steps share one launch, so the next step must start from an empty composer
 * instead of a finished task. The close is conditional because a step may have
 * closed its own task already, and because a step that resized the webview can
 * leave the task header out of reach.
 */
async function finishTaskStep(sidebar: Frame): Promise<void> {
    const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
    if ((await close.count()) > 0 && (await close.first().isVisible())) {
        // A step may already have closed its task, leaving the previous task's busy button behind
        // until it unmounts. Wait a bounded time for a clickable button and otherwise treat the
        // task as already closing instead of failing on a disabled control.
        await expect(close.first())
            .toBeEnabled({ timeout: 10_000 })
            .catch(() => undefined)
        if (
            await close
                .first()
                .isEnabled()
                .catch(() => false)
        ) {
            await close.first().click()
            await expect(close).toHaveCount(0)
        }
    }
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeVisible()
    await expect(input).toBeEditable()
    await expectComposerText(input, "")
}

e2e(
    "Tools - approvals, drafts and parallel tool results share one session",
    async ({ app, dlineDocsDir, helper, page, server, sidebar, userDataDir, workspaceDir }) => {
        await helper.signin(sidebar)

        const input = sidebar.getByTestId("chat-input")
        const approvalFixtures: ApprovalFixtures = { server, sidebar, workspaceDir }

        async function finishApprovalTask(toolNames: string[]) {
            const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
            await expect(close).toBeVisible()
            await close.click()
            await expect(close).toHaveCount(0)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            const input = sidebar.getByTestId("chat-input")
            await expect(input).toBeEnabled()
            await expectComposerText(input, "")
            await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
            await expect(sidebar.getByText("Reject", { exact: true })).toHaveCount(0)
            const consumptions = server.getMockConsumptions()
            expect(consumptions.map((entry) => entry.toolName)).toEqual(toolNames)
            for (const entry of consumptions) {
                expect(entry.target).toBe("openai-compatible-chat")
                expect(entry.completedAtMs).toBeGreaterThanOrEqual(entry.receivedAtMs)
                expect(entry.abortedAtMs).toBeUndefined()
                expect(entry.contractError).toBeUndefined()
            }
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
            server.resetOpenAiMock()
        }

        const steps: FunctionalStep[] = [
            {
                // Runs first: the persisted task is located by being the only directory on disk.
                name: "rejecting a missing external path between project reads persists skipped results",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Read project files", true)
                    server.resetOpenAiMock()

                    const missingExternalPath = path.join(dlineDocsDir, "missing-external", "does-not-exist.txt")
                    const skippedReason = "The tool was skipped after an earlier interaction was rejected."
                    server.enqueueOpenAiResponses(
                        {
                            type: "tools",
                            tools: [
                                { id: "call_batch_local_before", name: "read_file", arguments: { path: "README.md" } },
                                {
                                    id: "call_batch_missing_external",
                                    name: "read_file",
                                    arguments: { path: missingExternalPath },
                                },
                                { id: "call_batch_local_after", name: "read_file", arguments: { path: "test.ts" } },
                                {
                                    id: "call_batch_search_after",
                                    name: "search_files",
                                    arguments: { path: ".", regex: "Test Workspace" },
                                },
                            ],
                        },
                        {
                            type: "tool",
                            id: "call_batch_missing_external_continuation",
                            name: "attempt_completion",
                            arguments: { result: "E2E_MISSING_EXTERNAL_REJECTION_CONTINUED" },
                            // Every call is answered and the refused one carries the denial.
                            // The two calls after it are deliberately not pinned to a branch:
                            // auto-approved work runs while an earlier block waits for the
                            // user, so whether they finished before the click is a matter of
                            // how fast the click was. Both outcomes are honest, and asserting
                            // one of them would be asserting the tester's reflexes.
                            expectedToolResultCount: 4,
                            expectedToolResults: [
                                { callId: "call_batch_local_before", contentIncludes: "# Test Workspace" },
                                { callId: "call_batch_missing_external", contentIncludes: "The user denied this operation." },
                            ],
                            expectedRequestExcludes: ["prior session ended before it was stored"],
                        },
                    )

                    await sendTask(sidebar, "Read the requested project files and the external path in one batch.")
                    const rejectButton = sidebar.getByText("Reject", { exact: true })
                    await expect(rejectButton).toBeVisible()
                    await rejectButton.click()

                    await expect(
                        sidebar.getByText("E2E_MISSING_EXTERNAL_REJECTION_CONTINUED", { exact: false }).last(),
                    ).toBeVisible()
                    await expect.poll(() => server.openAiRequestCount).toBe(2)

                    const taskId = await E2ETestHelper.waitForValue(async () => {
                        const entries = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true }).catch(() => [])
                        const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
                        return ids.length === 1 ? ids[0] : undefined
                    }, 30_000)
                    if (!taskId) throw new Error("E2E task directory was not created")

                    await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
                    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
                    const durableHistory = await E2ETestHelper.waitForValue(async () => {
                        const content = await readTaskConversationText(dlineDocsDir, taskId)
                        return content.includes('"function_id":"call_batch_search_after"') ? content : undefined
                    }, 30_000)
                    if (!durableHistory) throw new Error("Skipped tool results were not flushed to durable history")
                    expect(durableHistory).toContain('"function_id":"call_batch_local_after"')
                    // A block that never started reports the skip exactly once; one that ran
                    // reports what it did. What must not happen is a block reporting neither,
                    // or the same block reporting twice.
                    expect(durableHistory.split(skippedReason).length).toBeLessThanOrEqual(3)
                    expect(durableHistory).not.toContain("prior session ended before it was stored")
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "project reads, opaque mention results and approval drafts follow the read setting",
                run: async () => {
                    // Each step restates the auto-approve setting: the launch keeps it across steps.
                    await setAutoApproveAction(sidebar, "Read project files", true)
                    server.resetOpenAiMock()

                    async function closeReadTask() {
                        const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
                        await expect(close).toBeVisible()
                        await close.click()
                        await expect(close).toHaveCount(0)
                        await E2ETestHelper.dismissWhatsNewModal(sidebar)
                        await expectComposerText(input, "")
                        expect(server.openAiRequestCount).toBe(2)
                        server.resetOpenAiMock()
                    }

                    await e2e.step("auto-approve a project read and return the contents", async () => {
                        server.enqueueOpenAiResponses(
                            { type: "tool", id: "call_auto_read", name: "read_file", arguments: { path: "README.md" } },
                            {
                                type: "tool",
                                id: "call_auto_read_completion",
                                name: "attempt_completion",
                                arguments: { result: "E2E read completed after the tool result." },
                                expectedToolResults: [{ callId: "call_auto_read", contentIncludes: "# Test Workspace" }],
                            },
                            {
                                type: "error",
                                status: 500,
                                code: "unexpected_additional_request",
                                message: "Unexpected additional request after read completion",
                            },
                        )
                        await sendTask(sidebar, "Read the project README and report that the read completed.")
                        await expect(
                            sidebar.getByText("E2E read completed after the tool result.", { exact: false }).last(),
                        ).toBeVisible()
                        expect(server.getMockConsumptions("openai-compatible-chat").map((entry) => entry.toolName)).toEqual([
                            "read_file",
                            "attempt_completion",
                        ])
                        await expect(input).toBeEnabled()
                        await closeReadTask()
                    })

                    await e2e.step("keep mention-like text in an ordinary tool result opaque", async () => {
                        const sourceFile = "mention-source.txt"
                        const targetFile = "mention-target.txt"
                        const literalMention = "@/mention-target.txt"
                        const secretMarker = "E2E_TOOL_RESULT_MENTION_SECRET_MUST_NOT_LEAK"
                        const completion = "E2E_TOOL_RESULT_MENTION_OPAQUE_OK"
                        await writeFile(
                            path.join(workspaceDir, sourceFile),
                            `This ordinary tool output contains ${literalMention}.\n`,
                            "utf8",
                        )
                        await writeFile(path.join(workspaceDir, targetFile), `${secretMarker}\n`, "utf8")
                        server.enqueueOpenAiResponses(
                            { type: "tool", id: "call_opaque_mention_read", name: "read_file", arguments: { path: sourceFile } },
                            {
                                type: "tool",
                                id: "call_opaque_mention_completion",
                                name: "attempt_completion",
                                arguments: { result: completion },
                                expectedToolResults: [{ callId: "call_opaque_mention_read", contentIncludes: literalMention }],
                                expectedRequestIncludes: [literalMention],
                                expectedRequestExcludes: [secretMarker],
                            },
                        )
                        await sendTask(
                            sidebar,
                            "Read mention-source.txt and confirm completion without following references inside it.",
                        )
                        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
                        expect(server.getMockConsumptions("openai-compatible-chat").map((entry) => entry.toolName)).toEqual([
                            "read_file",
                            "attempt_completion",
                        ])
                        await closeReadTask()
                    })

                    await setAutoApproveAction(sidebar, "Read project files", false)
                    await e2e.step("carry the draft and file contents after manual approval", async () => {
                        server.enqueueOpenAiResponses(
                            { type: "tool", id: "call_approved_read", name: "read_file", arguments: { path: "README.md" } },
                            {
                                type: "tool",
                                id: "call_approved_read_completion",
                                name: "attempt_completion",
                                arguments: { result: "E2E_READ_APPROVAL_DRAFT_OK" },
                                expectedToolResults: [{ callId: "call_approved_read", contentIncludes: "# Test Workspace" }],
                                expectedRequestIncludes: ["E2E_READ_APPROVAL_NOTE"],
                            },
                        )
                        await sendTask(sidebar, "Request an explicitly approved project read.")
                        const approveButton = sidebar.getByText("Approve", { exact: true })
                        await expect(approveButton).toBeVisible()
                        await startFooterActionStabilityObserver(sidebar, ["Approve"])
                        await sidebar.page().waitForTimeout(750)
                        expect(await stopFooterActionStabilityObserver(sidebar)).toEqual([])
                        await input.fill("E2E_READ_APPROVAL_NOTE")
                        await approveButton.click()

                        await expectComposerText(input, "")
                        await expectSingleUserFeedback(sidebar, "E2E_READ_APPROVAL_NOTE")
                        await expect(sidebar.getByText("E2E_READ_APPROVAL_DRAFT_OK", { exact: false }).last()).toBeVisible()
                        await expect.poll(() => server.openAiRequestCount).toBe(2)
                        const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                        expect(continuation.requestToolResults).toContainEqual(
                            expect.objectContaining({
                                callId: "call_approved_read",
                                content: expect.stringContaining("# Test Workspace"),
                            }),
                        )
                        await closeReadTask()
                    })

                    await e2e.step("send rejection feedback without reading the file", async () => {
                        server.enqueueOpenAiResponses(
                            { type: "tool", id: "call_rejected_read", name: "read_file", arguments: { path: "README.md" } },
                            {
                                type: "tool",
                                id: "call_rejected_read_completion",
                                name: "attempt_completion",
                                arguments: { result: "E2E_READ_REJECTION_CONTINUED" },
                                expectedToolResults: [
                                    { callId: "call_rejected_read", contentIncludes: "The user denied this operation." },
                                ],
                                expectedRequestIncludes: ["E2E_READ_REJECT_FEEDBACK"],
                                requireCompleteToolPairing: true,
                            },
                        )
                        await sendTask(sidebar, "Request a project read that will be rejected.")
                        const rejectButton = sidebar.getByText("Reject", { exact: true })
                        await expect(rejectButton).toBeVisible()
                        await input.fill("E2E_READ_REJECT_FEEDBACK")
                        await rejectButton.click()

                        await expectComposerText(input, "")
                        await expectSingleUserFeedback(sidebar, "E2E_READ_REJECT_FEEDBACK")
                        await expect(sidebar.getByText("E2E_READ_REJECTION_CONTINUED", { exact: false }).last()).toBeVisible()
                        await expect.poll(() => server.openAiRequestCount).toBe(2)
                        const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                        expect(continuation.requestToolResults).toContainEqual(
                            expect.objectContaining({
                                callId: "call_rejected_read",
                                content: expect.stringContaining("The user denied this operation."),
                            }),
                        )
                        expectOwnedUserFeedback(continuation, ["call_rejected_read"], ["E2E_READ_REJECT_FEEDBACK"])
                        expect(JSON.stringify(continuation.requestBody)).not.toContain(
                            "This workspace is used for testing the extension",
                        )
                    })

                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "Process Anyway preserves successful parallel tool results at the mistake limit",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Read project files", true)

                    const callIds = [
                        "call_mistake_limit_read_1",
                        "call_mistake_limit_read_2",
                        "call_mistake_limit_read_3",
                        "call_mistake_limit_parallel_read_4",
                        "call_mistake_limit_parallel_read_5",
                    ] as const
                    const readCall = (id: (typeof callIds)[number]) => ({
                        id,
                        name: "read_file",
                        arguments: { path: "README.md" },
                    })
                    const expectedResults = (ids: readonly (typeof callIds)[number][]) =>
                        ids.map((callId) => ({ callId, contentIncludes: "# Test Workspace" }))
                    const guidance = "E2E_PROCESS_ANYWAY_PRESERVE_RESULTS_GUIDANCE"

                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        { type: "tool", ...readCall(callIds[0]) },
                        {
                            type: "tool",
                            ...readCall(callIds[1]),
                            expectedToolResultCount: 1,
                            expectedToolResults: expectedResults(callIds.slice(0, 1)),
                        },
                        {
                            type: "tool",
                            ...readCall(callIds[2]),
                            expectedToolResultCount: 2,
                            expectedToolResults: expectedResults(callIds.slice(0, 2)),
                        },
                        {
                            type: "tools",
                            tools: [readCall(callIds[3]), readCall(callIds[4])],
                            expectedToolResultCount: 3,
                            expectedToolResults: expectedResults(callIds.slice(0, 3)),
                        },
                        {
                            type: "tool",
                            id: "call_mistake_limit_preserved_results_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_PROCESS_ANYWAY_PRESERVED_RESULTS_OK" },
                            expectedToolResultCount: 5,
                            expectedToolResults: expectedResults(callIds),
                            expectedRequestIncludes: [guidance],
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_additional_request",
                            message: "Unexpected request after Process Anyway preserved the parallel tool results",
                        },
                    )

                    await sendTask(sidebar, "Repeat the same project read until the mistake-limit recovery is required.")
                    await expect.poll(() => server.openAiRequestCount).toBe(4)

                    const attention = sidebar.getByTestId("error-message-box")
                    await expect(attention.getByText("Task Needs Attention", { exact: true })).toBeVisible()
                    const processAnyway = sidebar.getByRole("contentinfo").locator('vscode-button[aria-label="Process Anyway"]')
                    await expect(processAnyway).toBeVisible()

                    await input.fill(guidance)
                    await processAnyway.click()
                    await expectComposerText(input, "")
                    await expectSingleUserFeedback(sidebar, guidance)
                    await expect(
                        sidebar.getByText("E2E_PROCESS_ANYWAY_PRESERVED_RESULTS_OK", { exact: false }).last(),
                    ).toBeVisible()
                    await expect.poll(() => server.openAiRequestCount).toBe(5)

                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    expect(consumptions.map((entry) => entry.responseType)).toEqual(["tool", "tool", "tool", "tools", "tool"])
                    const continuation = consumptions[4]
                    expect(continuation.contractError).toBeUndefined()
                    expect(continuation.requestToolResults).toHaveLength(5)
                    for (const callId of callIds) {
                        expect(continuation.requestToolResults.filter((result) => result.callId === callId)).toHaveLength(1)
                    }
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "file edits and draft rejections respect approval settings",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Edit all files", false)
                    await setAutoApproveAction(sidebar, "Edit project files", false)
                    server.resetOpenAiMock()

                    await e2e.step("approve a write, reject an edit, and approve its retry", async () => {
                        await checkWriteAndRetry(approvalFixtures)
                        await finishApprovalTask(["write_to_file", "replace_in_file", "replace_in_file", "attempt_completion"])
                    })
                    await e2e.step("execute replace_text after manual approval", async () => {
                        await checkReplaceText(approvalFixtures, "manual")
                        await finishApprovalTask(["replace_text", "attempt_completion"])
                    })
                    await e2e.step("apply a line-prefix SKIP range and reject an ambiguous SEARCH", async () => {
                        await checkLineMatching(approvalFixtures)
                        await finishApprovalTask(["replace_in_file", "replace_in_file", "attempt_completion"])
                    })
                    await e2e.step("reject pending read, write, and command approvals with an Enter draft", async () => {
                        await checkDraftRejections(approvalFixtures)
                        await finishApprovalTask(["read_file", "write_to_file", "execute_command", "attempt_completion"])
                    })
                    await e2e.step("auto-approve replace_text with only project edit permission", async () => {
                        await checkReplaceText(approvalFixtures, "project")
                        await finishApprovalTask(["replace_text", "attempt_completion"])
                    })

                    await finishTaskStep(sidebar)
                },
            },
            {
                name: "parallel read, write, replace, and command return one complete result batch",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Read project files", true)
                    await setAutoApproveAction(sidebar, "Edit project files", true)
                    await setAutoApproveAction(sidebar, "Execute safe commands", true)

                    const writtenRelativePath = "e2e-parallel-written.txt"
                    const writtenPath = path.join(workspaceDir, writtenRelativePath)
                    const replacedRelativePath = "e2e-parallel-replaced.txt"
                    const replacedPath = path.join(workspaceDir, replacedRelativePath)
                    await writeFile(replacedPath, "before\n", "utf8")
                    const toolCalls = [
                        { id: "call_parallel_read", name: "read_file", arguments: { path: "README.md" } },
                        {
                            id: "call_parallel_write",
                            name: "write_to_file",
                            arguments: { path: writtenRelativePath, content: "parallel write persisted\n" },
                        },
                        {
                            id: "call_parallel_replace",
                            name: "replace_in_file",
                            arguments: {
                                path: replacedRelativePath,
                                diff: "------- SEARCH\nbefore\n=======\nafter\n+++++++ REPLACE",
                            },
                        },
                        {
                            id: "call_parallel_command",
                            name: "execute_command",
                            arguments: {
                                command: `node -e "process.stdout.write('E2E_PARALLEL_COMMAND_STDOUT')"`,
                                workdirectory: ".",
                                requires_approval: false,
                                synchronous: true,
                                timeout: 60,
                            },
                        },
                    ] as const

                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        { type: "tools", tools: toolCalls },
                        {
                            type: "tool",
                            id: "call_parallel_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_PARALLEL_TOOL_RESULTS_OK" },
                            expectedToolResultCount: 4,
                            expectedToolResults: [
                                { callId: "call_parallel_read", contentIncludes: "# Test Workspace" },
                                { callId: "call_parallel_write", contentIncludes: "successfully saved" },
                                { callId: "call_parallel_replace", contentIncludes: "successfully replaced" },
                                {
                                    callId: "call_parallel_command",
                                    contentIncludes: [
                                        "Command executed successfully (exit code 0).",
                                        "E2E_PARALLEL_COMMAND_STDOUT",
                                    ],
                                },
                            ],
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_additional_request",
                            message: "Unexpected request after parallel tools completed",
                        },
                    )

                    await sendTask(sidebar, "Run four independent tools in one parallel response.")
                    await expect(sidebar.getByText("E2E_PARALLEL_TOOL_RESULTS_OK", { exact: false }).last()).toBeVisible()
                    expect((await readFile(writtenPath, "utf8")).replaceAll("\r\n", "\n")).toBe("parallel write persisted\n")
                    expect((await readFile(replacedPath, "utf8")).replaceAll("\r\n", "\n")).toBe("after\n")

                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    expect(consumptions).toHaveLength(2)
                    expect(consumptions[0]).toMatchObject({ responseType: "tools", responseToolCalls: toolCalls })
                    expect(consumptions[1].contractError).toBeUndefined()
                    expect(consumptions[1].requestToolResults).toHaveLength(4)
                    for (const tool of toolCalls) {
                        expect(consumptions[1].requestToolResults.filter((result) => result.callId === tool.id)).toHaveLength(1)
                    }
                    await expect(sidebar.getByRole("button", { name: "Copy command" }).last()).toBeVisible()
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "keyboard-typed draft stays local while a foreground command finishes",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    server.resetOpenAiMock()
                    const command = `node -e "console.log('E2E_DRAFT_COMMAND_STARTED'); setTimeout(() => console.log('E2E_DRAFT_COMMAND_FINISHED'), 2000)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_unsent_draft_foreground_command",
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
                            id: "call_unsent_draft_foreground_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_UNSENT_DRAFT_FOREGROUND_DONE" },
                            expectedToolResults: [
                                {
                                    callId: "call_unsent_draft_foreground_command",
                                    contentIncludes: ["E2E_DRAFT_COMMAND_STARTED", "E2E_DRAFT_COMMAND_FINISHED"],
                                },
                            ],
                        },
                        {
                            type: "error",
                            status: 500,
                            code: "unexpected_unsent_draft_foreground_request",
                            message: "An unsent draft triggered an extra request after a foreground command",
                        },
                    )

                    await sendTask(sidebar, "E2E_UNSENT_DRAFT_FOREGROUND_TASK")
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await approveButton.click()
                    const copyCommandButton = sidebar.getByRole("button", { name: "Copy command" }).last()
                    await expect(copyCommandButton).toBeVisible()
                    const commandActions = copyCommandButton.locator(
                        "xpath=ancestor::div[.//button[normalize-space()='Cancel']][1]",
                    )
                    await expect(commandActions.getByRole("button", { name: "Cancel", exact: true })).toBeVisible()
                    await expect(sidebar.getByTestId("command-execution-mode").last()).toHaveText("Foreground")

                    const unsentDraft = "E2E_FOREGROUND_DRAFT_MUST_STAY_LOCAL"
                    await input.click()
                    await input.pressSequentially(unsentDraft, { delay: 20 })
                    await expectComposerText(input, unsentDraft)

                    await expect(
                        sidebar.getByTestId("completion-output-scroll").filter({ hasText: "E2E_UNSENT_DRAFT_FOREGROUND_DONE" }),
                    ).toBeVisible()
                    await page.waitForTimeout(1_000)

                    await expectComposerText(input, unsentDraft)
                    const submittedFeedback = sidebar
                        .getByTestId(/^(?:direct|queued)-user-input$/)
                        .filter({ hasText: unsentDraft })
                    await expect(submittedFeedback).toHaveCount(0)
                    expect(server.openAiRequestCount).toBe(2)
                    expect(JSON.stringify(server.getOpenAiRequestBodies())).not.toContain(unsentDraft)
                    expect(server.getMockConsumptions("openai-compatible-chat")[1].contractError).toBeUndefined()

                    // The draft proved the product's behavior; discard it so the step ends empty.
                    await input.fill("")
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                // Runs last: it narrows the webview to 72% and never restores it.
                name: "no-timeout muted commands hide successful stdout but preserve failure diagnostics",
                run: async () => {
                    await expect(readFile(path.join(workspaceDir, ".agents", "bashrc.yml"), "utf8")).rejects.toMatchObject({
                        code: "ENOENT",
                    })
                    await setAutoApproveAction(sidebar, "Execute safe commands", true)
                    server.resetOpenAiMock()
                    const successMarker = "E2E_MUTED_SUCCESS_STDOUT"
                    const failureMarker = "E2E_MUTED_FAILURE_STDERR"
                    const environmentName = "e2e-environment-name-that-is-intentionally-long"
                    const successCommand = `node -e "console.log(['E2E','MUTED','SUCCESS','STDOUT'].join('_'))"`
                    const failureCommand = `node -e "console.error('${failureMarker}'); process.stderr.write('\\x1b]0;E2E PowerShell\\x07\\x1b[0m(${environmentName})\\x1b[0m\\n'); process.exit(7)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_muted_success",
                            name: "execute_command",
                            arguments: {
                                command: successCommand,
                                workdirectory: ".",
                                requires_approval: false,
                                synchronous: true,
                                timeout: 0,
                                mute_stdout: true,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_muted_failure",
                            name: "execute_command",
                            arguments: {
                                command: failureCommand,
                                workdirectory: ".",
                                requires_approval: false,
                                synchronous: true,
                                timeout: 60,
                                mute_stdout: true,
                            },
                            expectedToolResults: [
                                { callId: "call_muted_success", contentIncludes: "Command executed successfully (exit code 0)." },
                            ],
                            expectedRequestExcludes: [successMarker],
                        },
                        {
                            type: "tool",
                            id: "call_muted_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_MUTED_COMMANDS_COMPLETE" },
                            expectedToolResults: [{ callId: "call_muted_failure", contentIncludes: failureMarker }],
                        },
                    )

                    await sendTask(sidebar, "Run one successful muted command without a timeout, then one failing muted command.")
                    await expect.poll(() => server.openAiRequestCount).toBe(3)
                    await expect(sidebar.getByText(failureMarker, { exact: false }).last()).toBeVisible()
                    await sidebar.getByRole("button", { name: successCommand, exact: true }).click()
                    await expect(sidebar.getByText(successMarker, { exact: false }).last()).toBeVisible()

                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    const successActivity = sidebar.getByTestId("activity-item").filter({ hasText: successCommand })
                    const failureActivity = sidebar.getByTestId("activity-item").filter({ hasText: failureCommand })
                    await expect(successActivity).toHaveCount(1)
                    await expect(failureActivity).toHaveCount(1)
                    await expect(failureActivity.getByTestId("command-preview")).toHaveText(failureCommand)
                    await expect(failureActivity.getByTestId("command-output-scroll")).toHaveCount(0)
                    await expect(successActivity.getByTestId("activity-environment-label")).toHaveCount(0)
                    const environmentMode = failureActivity.getByTestId("activity-environment-mode")
                    await expect(failureActivity.getByTestId("activity-environment-label")).toHaveText(`(${environmentName})`)
                    const environmentModeLayout = await environmentMode.evaluate((group) => {
                        const environment = group.querySelector<HTMLElement>('[data-testid="activity-environment-label"]')
                        const mode = group.querySelector<HTMLElement>('[data-testid="activity-execution-mode"]')
                        if (!environment || !mode) throw new Error("Environment and execution mode group is incomplete")
                        const environmentRect = environment.getBoundingClientRect()
                        const modeRect = mode.getBoundingClientRect()
                        return {
                            centerDelta: Math.abs(
                                environmentRect.top + environmentRect.height / 2 - (modeRect.top + modeRect.height / 2),
                            ),
                            environmentWidth: environmentRect.width,
                            groupWidth: group.getBoundingClientRect().width,
                            ordered: environmentRect.left < modeRect.left,
                            groupOverflows: group.scrollWidth > group.clientWidth + 1,
                            environmentTruncated: environment.scrollWidth > environment.clientWidth,
                        }
                    })
                    expect(environmentModeLayout.centerDelta).toBeLessThanOrEqual(1)
                    expect(environmentModeLayout.ordered).toBe(true)
                    expect(environmentModeLayout.groupOverflows).toBe(false)
                    expect(environmentModeLayout.environmentTruncated).toBe(true)
                    await expect(successActivity.getByText("Command", { exact: true })).toHaveCount(0)
                    await expect(successActivity.getByTestId("activity-kind-icon")).toHaveCount(1)
                    await expect(successActivity.getByLabel(/Command timeout:/)).toHaveCount(0)
                    const timeoutIndicator = failureActivity.getByLabel("Command timeout: 60 s")
                    const timeoutLayout = await timeoutIndicator.evaluate((indicator) => {
                        if (!(indicator instanceof HTMLElement)) {
                            throw new Error("Command timeout indicator must be an HTML element")
                        }
                        const icon = indicator.querySelector("svg")
                        const label = indicator.querySelector("span")
                        if (!icon || !label) throw new Error("Command timeout indicator is incomplete")
                        const iconRect = icon.getBoundingClientRect()
                        const labelRect = label.getBoundingClientRect()
                        const indicatorRect = indicator.getBoundingClientRect()
                        const scale = indicator.offsetWidth > 0 ? indicatorRect.width / indicator.offsetWidth : 1
                        const expectedHeight = Number.parseFloat(getComputedStyle(label).fontSize) * scale
                        return {
                            iconHeight: iconRect.height,
                            labelHeight: labelRect.height,
                            fontSize: Number.parseFloat(getComputedStyle(label).fontSize),
                            scale,
                            expectedHeight,
                            heightDelta: Math.abs(iconRect.height - expectedHeight),
                            centerDelta: Math.abs(iconRect.top + iconRect.height / 2 - (labelRect.top + labelRect.height / 2)),
                        }
                    })
                    expect(timeoutLayout.heightDelta, JSON.stringify(timeoutLayout)).toBeLessThanOrEqual(1)
                    expect(timeoutLayout.centerDelta).toBeLessThanOrEqual(1)
                    await successActivity.getByTestId("activity-toggle").click()
                    await failureActivity.getByTestId("activity-toggle").click()
                    await expect(successActivity.getByTestId("command-output-scroll")).toContainText(successMarker)
                    await expect(failureActivity.getByTestId("command-output-scroll")).toContainText(failureMarker)
                    await expect(successActivity.getByTestId("activity-command-line")).toContainText(successCommand)
                    await expect(failureActivity.getByTestId("activity-command-line")).toContainText(failureCommand)
                    await expect(successActivity.getByTestId("activity-header")).toBeVisible()
                    await expect(failureActivity.getByTestId("activity-header")).toBeVisible()
                    const activityHierarchy = await failureActivity.evaluate((first) => {
                        const list = first.parentElement
                        if (!list) throw new Error("Activity list is missing")
                        const items = Array.from(list.querySelectorAll<HTMLElement>('[data-testid="activity-item"]'))
                        if (items.length < 2) throw new Error("Expected at least two Activity cards")
                        const second = items.find((item) => item !== first)
                        if (!second) throw new Error("Second Activity card is missing")
                        const firstBody = first.querySelector<HTMLElement>('[data-testid="activity-body"]')
                        const firstCommand = first.querySelector<HTMLElement>('[data-testid="activity-command-line"]')
                        const firstHeader = first.querySelector<HTMLElement>('[data-testid="activity-header"]')
                        const rail = first.querySelector<HTMLElement>('[data-testid="activity-status-accent"]')
                        const status = first.querySelector<HTMLElement>('[data-testid="tool-status-label"]')
                        const output = first.querySelector<HTMLElement>('[data-testid="activity-command-output"]')
                        if (!firstBody || !firstCommand || !firstHeader || !rail || !status || !output) {
                            throw new Error("Expanded Activity hierarchy is incomplete")
                        }
                        const firstRect = first.getBoundingClientRect()
                        const secondRect = second.getBoundingClientRect()
                        const upperRect = firstRect.top <= secondRect.top ? firstRect : secondRect
                        const lowerRect = firstRect.top <= secondRect.top ? secondRect : firstRect
                        const outerBorder = Number.parseFloat(getComputedStyle(first).borderTopWidth)
                        const innerBorder = Number.parseFloat(getComputedStyle(firstBody).borderTopWidth)
                        return {
                            cardGap: lowerRect.top - upperRect.bottom,
                            expectedCardGap: Number.parseFloat(getComputedStyle(document.documentElement).fontSize) * 0.5,
                            outerBorder,
                            innerBorder,
                            railColor: getComputedStyle(rail).backgroundColor,
                            statusColor: getComputedStyle(status).color,
                            railHeight: rail.getBoundingClientRect().height,
                            railLeft: rail.getBoundingClientRect().left,
                            itemHeight: firstRect.height,
                            itemLeft: firstRect.left,
                            outputBackground: getComputedStyle(output).backgroundColor,
                            overflows: items.some((item) => item.scrollWidth > item.clientWidth + 1),
                            commandBackground: getComputedStyle(firstCommand).backgroundColor,
                            headerBackground: getComputedStyle(firstHeader).backgroundColor,
                        }
                    })
                    expect(activityHierarchy.cardGap).toBeCloseTo(activityHierarchy.expectedCardGap, 1)
                    expect(activityHierarchy.outerBorder).toBe(0)
                    expect(activityHierarchy.innerBorder).toBe(0)
                    expect(activityHierarchy.railColor).toBe(activityHierarchy.statusColor)
                    expect(activityHierarchy.railHeight).toBeCloseTo(activityHierarchy.itemHeight, 1)
                    expect(activityHierarchy.railLeft).toBeCloseTo(activityHierarchy.itemLeft, 1)
                    expect(activityHierarchy.commandBackground).not.toBe(activityHierarchy.outputBackground)
                    expect(activityHierarchy.overflows).toBe(false)
                    expect(activityHierarchy.commandBackground).not.toBe(activityHierarchy.headerBackground)
                    const activityList = sidebar.getByTestId("activity-list")
                    const desktopActivityScreenshot = e2e.info().outputPath("activity-command-hierarchy-desktop.png")
                    await captureRegion(app, activityList, desktopActivityScreenshot)
                    await e2e.info().attach("activity-command-hierarchy-desktop", {
                        path: desktopActivityScreenshot,
                        contentType: "image/png",
                    })
                    const desktopWidth = await sidebar.evaluate(() => document.documentElement.getBoundingClientRect().width)
                    const targetNarrowWidth = Math.max(160, Math.floor(desktopWidth * 0.72))
                    const narrowWidth = await sidebar.evaluate((width) => {
                        document.documentElement.style.width = `${width}px`
                        document.body.style.width = `${width}px`
                        return document.documentElement.getBoundingClientRect().width
                    }, targetNarrowWidth)
                    expect(narrowWidth).toBeLessThan(desktopWidth)
                    await expect(successActivity).toBeVisible()
                    expect(await successActivity.evaluate((item) => item.scrollWidth <= item.clientWidth + 1)).toBe(true)
                    const narrowEnvironmentModeLayout = await environmentMode.evaluate((group) => {
                        const environment = group.querySelector<HTMLElement>('[data-testid="activity-environment-label"]')
                        const mode = group.querySelector<HTMLElement>('[data-testid="activity-execution-mode"]')
                        if (!environment || !mode) throw new Error("Environment and execution mode group is incomplete")
                        const environmentRect = environment.getBoundingClientRect()
                        const modeRect = mode.getBoundingClientRect()
                        return {
                            centerDelta: Math.abs(
                                environmentRect.top + environmentRect.height / 2 - (modeRect.top + modeRect.height / 2),
                            ),
                            environmentWidth: environmentRect.width,
                            groupWidth: group.getBoundingClientRect().width,
                            groupOverflows: group.scrollWidth > group.clientWidth + 1,
                            environmentTruncated: environment.scrollWidth > environment.clientWidth,
                        }
                    })
                    expect(narrowEnvironmentModeLayout.centerDelta).toBeLessThanOrEqual(1)
                    expect(narrowEnvironmentModeLayout.groupOverflows).toBe(false)
                    expect(narrowEnvironmentModeLayout.environmentTruncated).toBe(true)
                    expect(narrowEnvironmentModeLayout.groupWidth).toBeLessThan(environmentModeLayout.groupWidth)
                    expect(narrowEnvironmentModeLayout.environmentWidth).toBeLessThan(environmentModeLayout.environmentWidth)
                    const narrowActivityScreenshot = e2e.info().outputPath("activity-command-hierarchy-narrow.png")
                    await captureRegion(app, activityList, narrowActivityScreenshot)
                    await e2e.info().attach("activity-command-hierarchy-narrow", {
                        path: narrowActivityScreenshot,
                        contentType: "image/png",
                    })
                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    const successResult = consumptions[1].requestToolResults.find(({ callId }) => callId === "call_muted_success")
                    expect(successResult?.content).toContain("Command executed successfully (exit code 0).")
                    expect(successResult?.content).not.toContain(successMarker)
                    const failureResult = consumptions[2].requestToolResults.find(({ callId }) => callId === "call_muted_failure")
                    expect(failureResult?.content).toContain(failureMarker)
                    expect(failureResult?.content).toMatch(/Command failed with exit code [1-9]\d*\./)
                    expect(failureResult?.content).not.toContain("Command executed successfully")
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
        ]

        await functionalJourney(steps, { timeoutMs: 1_200_000 })
    },
)

async function checkDraftRejections({ server, sidebar, workspaceDir }: ApprovalFixtures) {
    await setAutoApproveAction(sidebar, "Read project files", false)
    await setAutoApproveAction(sidebar, "Execute safe commands", false)
    const relativePath = "e2e-enter-rejected-write.txt"
    const filePath = path.join(workspaceDir, relativePath)
    const commandMarker = "E2E_ENTER_REJECTED_COMMAND_MUST_NOT_RUN"
    server.enqueueOpenAiResponses(
        { type: "tool", id: "call_enter_rejected_read", name: "read_file", arguments: { path: "README.md" } },
        {
            type: "tool",
            id: "call_enter_rejected_write",
            name: "write_to_file",
            arguments: { path: relativePath, content: "must be reverted\n" },
            expectedToolResults: [{ callId: "call_enter_rejected_read", contentIncludes: "The user denied this operation." }],
            expectedRequestIncludes: ["E2E_ENTER_READ_FEEDBACK"],
        },
        {
            type: "tool",
            id: "call_enter_rejected_command",
            name: "execute_command",
            arguments: {
                command: `node -e "console.log('${commandMarker}')"`,
                workdirectory: ".",
                requires_approval: true,
                synchronous: true,
                timeout: 60,
            },
            expectedToolResults: [{ callId: "call_enter_rejected_write", contentIncludes: "The user denied this operation." }],
            expectedRequestIncludes: ["E2E_ENTER_WRITE_FEEDBACK"],
        },
        {
            type: "tool",
            id: "call_enter_rejected_completion",
            name: "attempt_completion",
            arguments: { result: "E2E_ENTER_APPROVAL_REJECTION_OK" },
            expectedToolResults: [{ callId: "call_enter_rejected_command", contentIncludes: "The user denied this operation." }],
            expectedRequestIncludes: ["E2E_ENTER_COMMAND_FEEDBACK"],
        },
    )

    await sendTask(sidebar, "Reject three approval tools by pressing Enter with feedback.")
    const input = sidebar.getByTestId("chat-input")
    await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
    await expectComposerSendReady(sidebar)
    await input.fill("E2E_ENTER_READ_FEEDBACK")
    await input.press("Enter")
    await expectComposerText(input, "")
    await expectSingleUserFeedback(sidebar, "E2E_ENTER_READ_FEEDBACK")
    await expect(sidebar.getByText(relativePath, { exact: false }).last()).toBeVisible()

    await expectComposerSendReady(sidebar)
    await input.fill("E2E_ENTER_WRITE_FEEDBACK")
    await input.press("Enter")
    await expectComposerText(input, "")
    await expectSingleUserFeedback(sidebar, "E2E_ENTER_WRITE_FEEDBACK")
    await expect(sidebar.getByRole("button", { name: "Copy command" }).last()).toBeVisible()
    await expect
        .poll(() =>
            readFile(filePath, "utf8")
                .then(() => true)
                .catch(() => false),
        )
        .toBe(false)

    await expectComposerSendReady(sidebar)
    await input.fill("E2E_ENTER_COMMAND_FEEDBACK")
    await input.press("Enter")
    await expectComposerText(input, "")
    await expectSingleUserFeedback(sidebar, "E2E_ENTER_COMMAND_FEEDBACK")
    await expect(sidebar.getByText("E2E_ENTER_APPROVAL_REJECTION_OK", { exact: false }).last()).toBeVisible()
    const skippedCommand = sidebar.getByTestId("command-card").filter({ hasText: "Skipped" }).last()
    await expect(skippedCommand).toBeVisible()
    await expect(skippedCommand.getByTestId("command-status-icon")).toBeVisible()
    await expect(sidebar.getByText(commandMarker, { exact: true })).toHaveCount(0)
    await expect.poll(() => server.openAiRequestCount).toBe(4)
}

async function checkWriteAndRetry({ server, sidebar, workspaceDir }: ApprovalFixtures) {
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: "call_write_file",
            name: "write_to_file",
            arguments: { path: "e2e-tool-file.txt", content: "alpha\n" },
        },
        {
            type: "tool",
            id: "call_rejected_replace",
            name: "replace_in_file",
            arguments: {
                path: "e2e-tool-file.txt",
                diff: "------- SEARCH\nalpha\n=======\nbeta\n+++++++ REPLACE",
            },
            expectedToolResults: [{ callId: "call_write_file", contentIncludes: "successfully saved" }],
            expectedRequestIncludes: ["E2E_WRITE_APPROVAL_NOTE"],
        },
        {
            type: "tool",
            id: "call_approved_replace",
            name: "replace_in_file",
            arguments: {
                path: "e2e-tool-file.txt",
                diff: "------- SEARCH\nalpha\n=======\nbeta\n+++++++ REPLACE",
            },
            expectedToolResults: [
                {
                    callId: "call_rejected_replace",
                    contentIncludes: ["The user denied this operation.", "file was not updated"],
                },
            ],
            expectedRequestIncludes: ["E2E_REPLACE_REJECT_FEEDBACK"],
        },
        {
            type: "tool",
            id: "call_write_replace_completion",
            name: "attempt_completion",
            arguments: { result: "E2E_WRITE_REPLACE_OK" },
            expectedToolResults: [{ callId: "call_approved_replace", contentIncludes: "successfully replaced" }],
        },
    )

    await sendTask(sidebar, "Create and then edit a project file with explicit approval.")
    const approveButton = sidebar.getByText("Approve", { exact: true })
    await expect(approveButton).toBeVisible()
    const input = sidebar.getByTestId("chat-input")
    await input.fill("E2E_WRITE_APPROVAL_NOTE")
    await approveButton.click()

    const filePath = path.join(workspaceDir, "e2e-tool-file.txt")
    await expect
        .poll(
            async () =>
                readFile(filePath, "utf8")
                    .then((text) => text.replaceAll("\r\n", "\n"))
                    .catch(() => ""),
            { timeout: APPROVED_WRITE_TIMEOUT_MS },
        )
        .toBe("alpha\n")
    const rejectButton = sidebar.getByText("Reject", { exact: true })
    await expect(rejectButton).toBeVisible()
    await input.fill("E2E_REPLACE_REJECT_FEEDBACK")
    await rejectButton.click()
    await expectComposerText(input, "")
    await expect.poll(async () => (await readFile(filePath, "utf8")).replaceAll("\r\n", "\n")).toBe("alpha\n")
    await expect(approveButton).toBeVisible()
    await approveButton.click()
    await expect
        .poll(async () => (await readFile(filePath, "utf8")).replaceAll("\r\n", "\n"), { timeout: APPROVED_WRITE_TIMEOUT_MS })
        .toBe("beta\n")
    await expect(sidebar.getByText("E2E_WRITE_REPLACE_OK", { exact: false }).last()).toBeVisible()

    await expect.poll(() => server.openAiRequestCount).toBe(4)
    const consumptions = server.getMockConsumptions("openai-compatible-chat")
    expect(consumptions.map((entry) => entry.toolName)).toEqual([
        "write_to_file",
        "replace_in_file",
        "replace_in_file",
        "attempt_completion",
    ])
    expect(consumptions[2].requestToolResults).toContainEqual(
        expect.objectContaining({
            callId: "call_rejected_replace",
            content: expect.stringContaining("file was not updated"),
        }),
    )
}

e2e(
    "Tools - cancellation preserves tool results and stops the selected model requests",
    async ({ dlineDocsDir, helper, server, sidebar, userDataDir, workspaceDir }) => {
        e2e.setTimeout(240_000)
        const fixtures = { dlineDocsDir, server, sidebar, userDataDir, workspaceDir }
        await seedBackgroundAgent(workspaceDir)
        await helper.signin(sidebar)
        server.resetOpenAiMock()

        await setAutoApproveAction(sidebar, "Edit project files", false)
        await e2e.step("Cancel after an approved write and resume without another write", () =>
            checkApprovedWrite(fixtures, APPROVED_WRITE_TIMEOUT_MS),
        )
        await setAutoApproveAction(sidebar, "Read project files", false)
        await e2e.step("Cancel after an approved read and resume with the durable read result", () => checkApprovedRead(fixtures))
        await e2e.step("Cancel one foreground subagent and return its retryable tool result", () =>
            checkForegroundCancel(fixtures),
        )
        await e2e.step("Cancel one batch subagent, keep siblings active, then Cancel all", () => checkBatchCancel(fixtures))
        await e2e.step("Cancel a background subagent and report it in the retryable roster", () =>
            checkBackgroundCancel(fixtures),
        )
    },
)

e2e(
    "Tools - foreground command rows report output and cancel only their own command",
    async ({ app, helper, server, sidebar, userDataDir }) => {
        await helper.signin(sidebar)

        const steps: FunctionalStep[] = [
            {
                name: "approved foreground command reports output, copies the command, and returns exit status",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    server.resetOpenAiMock()
                    // Copy must publish this run's command, not a value left on the shared OS clipboard.
                    const command = `node -e "/* ${Date.now()} */ process.stdout.write('E2E_COMMAND_STDOUT')"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_successful_command",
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
                            id: "call_successful_command_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_COMMAND_APPROVAL_OK" },
                            expectedToolResults: [
                                {
                                    callId: "call_successful_command",
                                    contentIncludes: ["Command executed successfully (exit code 0).", "E2E_COMMAND_STDOUT"],
                                },
                            ],
                            expectedRequestIncludes: ["E2E_COMMAND_APPROVAL_NOTE"],
                        },
                    )

                    await sendTask(sidebar, "Run a foreground command with explicit approval.")
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await startFooterActionStabilityObserver(sidebar, ["Approve"])
                    await sidebar.page().waitForTimeout(750)
                    const approvalStabilityEvents = await stopFooterActionStabilityObserver(sidebar)
                    expect(approvalStabilityEvents).toEqual([])
                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("E2E_COMMAND_APPROVAL_NOTE")
                    await approveButton.click()

                    await expect(sidebar.getByText("E2E_COMMAND_APPROVAL_OK", { exact: false }).last()).toBeVisible()
                    const commandCard = sidebar.getByTestId("command-card").filter({ hasText: "E2E_COMMAND_STDOUT" })
                    // Observe the Webview's copy output without using the shared OS clipboard.
                    const copies = await sidebar.evaluateHandle(() => {
                        const clipboard = navigator.clipboard
                        const original = clipboard.writeText
                        const writes: string[] = []
                        clipboard.writeText = async (text) => {
                            writes.push(text)
                        }
                        return {
                            writes,
                            restore: () => {
                                clipboard.writeText = original
                            },
                        }
                    })
                    try {
                        await commandCard.getByRole("button", { name: "Copy command", exact: true }).click()
                        await expect(commandCard.getByRole("button", { name: "Copied", exact: true })).toBeVisible()
                        expect(await copies.evaluate(({ writes }) => writes)).toEqual([command])
                    } finally {
                        await copies.evaluate(({ restore }) => restore())
                        await copies.dispose()
                    }
                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    const continuation = server.getMockConsumptions("openai-compatible-chat")[1]
                    expect(continuation.requestToolResults).toContainEqual(
                        expect.objectContaining({
                            callId: "call_successful_command",
                            content: expect.stringContaining("E2E_COMMAND_STDOUT"),
                        }),
                    )
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "command-row Cancel terminates only the running foreground command and returns cancellation",
                run: async () => {
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    server.resetOpenAiMock()
                    const command = `node -e "console.log('E2E_COMMAND_CANCEL_STARTED'); setInterval(() => {}, 1000)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_cancelled_command",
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
                            id: "call_cancelled_command_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_COMMAND_CANCEL_OK" },
                            expectedToolResults: [
                                { callId: "call_cancelled_command", contentIncludes: "Command was cancelled by the user." },
                            ],
                        },
                    )

                    await sendTask(sidebar, "Run a foreground command and wait for command-specific cancellation.")
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await approveButton.click()

                    const copyCommandButton = sidebar.getByRole("button", { name: "Copy command" }).last()
                    await expect(copyCommandButton).toBeVisible()
                    const commandActions = copyCommandButton.locator(
                        "xpath=ancestor::div[.//button[normalize-space()='Cancel']][1]",
                    )
                    const commandCancelButton = commandActions.getByRole("button", { name: "Cancel", exact: true })
                    await expect(commandCancelButton).toBeVisible()
                    await commandCancelButton.evaluate((element) =>
                        element.setAttribute("data-e2e-footer-stability", "command-cancel"),
                    )
                    await startFooterActionStabilityObserver(sidebar, ["Cancel"], '[data-e2e-footer-stability="command-cancel"]')
                    await sidebar.page().waitForTimeout(750)
                    const commandCancelStabilityEvents = await stopFooterActionStabilityObserver(sidebar)
                    expect(commandCancelStabilityEvents).toEqual([])
                    await commandCancelButton.click()

                    const cancelledCommand = sidebar.getByTestId("command-card").filter({ hasText: "Cancelled" }).last()
                    await expect(cancelledCommand).toBeVisible()
                    await expect(cancelledCommand.getByTestId("command-status-icon")).toBeVisible()
                    const cancelledScreenshotPath = e2e.info().outputPath("cancelled-command-neutral-icon.png")
                    await captureRegion(app, cancelledCommand, cancelledScreenshotPath)
                    await e2e.info().attach("cancelled-command-neutral-icon", {
                        path: cancelledScreenshotPath,
                        contentType: "image/png",
                    })
                    await expect(sidebar.getByText("E2E_COMMAND_CANCEL_OK", { exact: false }).last()).toBeVisible()
                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    expect(consumptions.map((entry) => entry.toolName)).toEqual(["execute_command", "attempt_completion"])
                    expect(consumptions[1].requestToolResults).toContainEqual(
                        expect.objectContaining({
                            callId: "call_cancelled_command",
                            content: expect.stringContaining("Command was cancelled by the user."),
                        }),
                    )
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
        ]

        await functionalJourney(steps, { timeoutMs: 360_000 })
    },
)

e2e(
    "Tools - background command rows drain, cancel, kill and close with their task",
    async ({ dlineDocsDir, helper, page, server, sidebar, userDataDir, workspaceDir }) => {
        await helper.signin(sidebar)

        const steps: FunctionalStep[] = [
            {
                // Runs first: the persisted activity is located by being the only task on disk.
                name: "background command cancellation drains tail output emitted during termination",
                run: async () => {
                    await selectTerminalExecutionMode(page, sidebar, "backgroundExec")
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)

                    const emittedPath = path.join(workspaceDir, "e2e-terminal-tail.emitted")
                    const parentScriptPath = path.join(workspaceDir, "e2e-terminal-tail-parent.cjs")
                    // Confirm only a completed write, and let the stream handle a full pipe rather than
                    // failing the fixture with EAGAIN. Append so a force kill cannot erase earlier confirmations.
                    await writeFile(
                        parentScriptPath,
                        `const fs = require("node:fs")
const emitted = ${JSON.stringify(emittedPath)}
let sequence = 0
function emitNext() {
  sequence += 1
  process.stdout.write(\`E2E_TERMINAL_CANCEL_TAIL_\${sequence}\\n\`, (error) => {
    if (error) throw error
    fs.appendFileSync(emitted, \`\${sequence}\\n\`)
    setTimeout(emitNext, 1)
  })
}
process.stdout.write("E2E_TERMINAL_CANCEL_DRAIN_STARTED\\n", emitNext)
`,
                        "utf8",
                    )
                    /** The greatest sequence whose confirmation line was written completely. */
                    const readConfirmedSequence = async (): Promise<number> => {
                        const confirmations = (await readFile(emittedPath, "utf8").catch(() => "")).split("\n").slice(0, -1)
                        return confirmations.reduce((latest, line) => Math.max(latest, Number(line) || 0), 0)
                    }

                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_background_cancel_drain",
                            name: "execute_command",
                            arguments: {
                                command: "node e2e-terminal-tail-parent.cjs",
                                workdirectory: ".",
                                requires_approval: true,
                                background: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_background_cancel_drain_ready",
                            name: "qna_respond",
                            arguments: { response: "E2E_TERMINAL_CANCEL_DRAIN_READY" },
                            expectedToolResults: [
                                {
                                    callId: "call_background_cancel_drain",
                                    contentIncludes: "Command is running in the background.",
                                },
                            ],
                        },
                        {
                            type: "tool",
                            id: "call_background_cancel_drain_complete",
                            name: "attempt_completion",
                            arguments: { result: "E2E_TERMINAL_CANCEL_DRAIN_COMPLETE" },
                        },
                    )

                    await sendTask(sidebar, "Start the terminal drain cancellation fixture.")
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await approveButton.click()
                    await expect(sidebar.getByText("E2E_TERMINAL_CANCEL_DRAIN_READY", { exact: true })).toBeVisible()

                    const copyCommandButton = sidebar.getByRole("button", { name: "Copy command" }).last()
                    const commandActions = copyCommandButton.locator(
                        "xpath=ancestor::div[.//button[normalize-space()='Cancel']][1]",
                    )
                    const commandCancelButton = commandActions.getByRole("button", { name: "Cancel", exact: true })
                    await expect(commandCancelButton).toBeVisible()
                    // An explicit background start reports "running" after the first output or after
                    // EXPLICIT_BACKGROUND_START_WINDOW_MS, whichever comes first. Windows PowerShell can spend
                    // longer than that loading the user profile under a parallel run, so READY does not prove the
                    // fixture is alive. Cancel only once the child has confirmed an emitted line; otherwise the
                    // kill lands on the shell before the fixture exists and there is no tail to drain. The short
                    // interval keeps pre-cancel output far inside the persisted activity output cap.
                    await expect.poll(readConfirmedSequence, { intervals: [50] }).toBeGreaterThan(0)
                    await commandCancelButton.click()
                    await expect(commandCancelButton).toHaveCount(0)
                    // Let the force-killed child's final confirmation settle before fixing the oracle bound.
                    await page.waitForTimeout(500)
                    const emittedSequence = await readConfirmedSequence()

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("E2E_TERMINAL_CANCEL_DRAIN_FEEDBACK")
                    await input.press("Enter")
                    await expect(sidebar.getByText("E2E_TERMINAL_CANCEL_DRAIN_COMPLETE", { exact: false }).last()).toBeVisible()

                    const taskId = await E2ETestHelper.waitForValue(async () => {
                        const entries = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true }).catch(() => [])
                        const ids = entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
                        return ids.length === 1 ? ids[0] : undefined
                    }, 30_000)
                    if (!taskId) throw new Error("Terminal drain E2E task directory was not created")
                    const persistedOutput = await E2ETestHelper.waitForValue(async () => {
                        const activity = (await readTaskActivities(dlineDocsDir, taskId)).find(
                            (candidate) => candidate.detail === "node e2e-terminal-tail-parent.cjs",
                        )
                        return activity?.status === "cancelled" && activity.output ? activity.output : undefined
                    }, 30_000)
                    if (!persistedOutput) throw new Error("Cancelled terminal activity was not persisted")
                    expect(persistedOutput).toContain("E2E_TERMINAL_CANCEL_DRAIN_STARTED")
                    const capturedSequences = [...persistedOutput.matchAll(/E2E_TERMINAL_CANCEL_TAIL_(\d+)/g)].map((match) =>
                        Number(match[1]),
                    )
                    expect(capturedSequences.length).toBeGreaterThan(0)
                    const capturedSequence = Math.max(...capturedSequences)
                    // The child updates the marker only after stdout accepts a line. A kill can land
                    // between that stdout write and the marker write, so captured output may lead by one,
                    // but it must never trail any line the child confirmed as emitted.
                    expect(capturedSequence).toBeGreaterThanOrEqual(emittedSequence)
                    expect(capturedSequences).toEqual(Array.from({ length: capturedSequence }, (_, index) => index + 1))

                    const continuation = server.getMockConsumptions("openai-compatible-chat")[2]
                    expect(continuation.contractError).toBeUndefined()
                    const continuationRequest = JSON.stringify(continuation.requestBody)
                    expect(continuationRequest).toContain("# Background Results")
                    expect(continuationRequest).toContain("cancelled")
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "command-row Cancel stops an explicit background command and injects its final status",
                run: async () => {
                    // The previous step left the launch in background-exec mode; this scenario
                    // asserts VS Code terminal semantics and restores the default explicitly.
                    await selectTerminalExecutionMode(page, sidebar, "vscodeTerminal")
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    server.resetOpenAiMock()
                    const command = `node -e "console.log('E2E_BACKGROUND_COMMAND_STARTED'); setInterval(() => {}, 1000)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_background_command",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: true,
                                background: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_background_command_qna",
                            name: "qna_respond",
                            arguments: { response: "E2E_BACKGROUND_COMMAND_READY_TO_CANCEL" },
                            expectedToolResults: [
                                { callId: "call_background_command", contentIncludes: "Command is running in the background." },
                            ],
                        },
                        {
                            type: "tool",
                            id: "call_background_command_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_BACKGROUND_COMMAND_CANCEL_OK" },
                            expectedRequestIncludes: [
                                "E2E_BACKGROUND_COMMAND_CANCEL_FEEDBACK",
                                "# Background Results",
                                "## Background Command Results",
                                "E2E_BACKGROUND_COMMAND_STARTED",
                                "cancelled",
                            ],
                        },
                    )

                    await sendTask(sidebar, "Start an explicit background command and wait for command-specific cancellation.")
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await approveButton.click()
                    await expect(sidebar.getByText("E2E_BACKGROUND_COMMAND_READY_TO_CANCEL", { exact: true })).toBeVisible()

                    const copyCommandButton = sidebar.getByRole("button", { name: "Copy command" }).last()
                    await expect(copyCommandButton).toBeVisible()
                    const commandActions = copyCommandButton.locator(
                        "xpath=ancestor::div[.//button[normalize-space()='Cancel']][1]",
                    )
                    const commandCancelButton = commandActions.getByRole("button", { name: "Cancel", exact: true })
                    await expect(commandCancelButton).toBeVisible()
                    await commandCancelButton.click()
                    await expect(sidebar.getByText("Cancelled", { exact: true }).last()).toBeVisible()

                    const input = sidebar.getByTestId("chat-input")
                    await input.fill("E2E_BACKGROUND_COMMAND_CANCEL_FEEDBACK")
                    await input.press("Enter")
                    await expectComposerText(input, "")
                    await expect(sidebar.getByText("E2E_BACKGROUND_COMMAND_CANCEL_OK", { exact: false }).last()).toBeVisible()

                    await expect.poll(() => server.openAiRequestCount).toBe(3)
                    const continuation = server.getMockConsumptions("openai-compatible-chat")[2]
                    expect(continuation.contractError).toBeUndefined()
                    const continuationRequest = JSON.stringify(continuation.requestBody)
                    expect(continuationRequest).toContain("# Background Results")
                    expect(continuationRequest).toContain("## Background Command Results")
                    expect(continuationRequest).toContain("E2E_BACKGROUND_COMMAND_STARTED")
                    expect(continuationRequest).toContain("cancelled")
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "kill_command terminates the exact background execute_command by function_id",
                run: async () => {
                    await selectTerminalExecutionMode(page, sidebar, "vscodeTerminal")
                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    server.resetOpenAiMock()
                    const executeFunctionId = "call_ai_kill_background_command"
                    const killFunctionId = "call_ai_kill_command"
                    const command = `node -e "console.log('E2E_AI_KILL_STARTED'); setInterval(() => {}, 1000)"`
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: executeFunctionId,
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: true,
                                background: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: killFunctionId,
                            name: "kill_command",
                            arguments: { function_id: executeFunctionId },
                            expectedToolResults: [
                                {
                                    callId: executeFunctionId,
                                    contentIncludes: [
                                        "Command is running in the background.",
                                        `function_id: ${executeFunctionId}`,
                                    ],
                                },
                            ],
                        },
                        {
                            type: "tool",
                            id: "call_ai_kill_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_AI_KILL_COMMAND_OK" },
                            expectedToolResults: [
                                { callId: killFunctionId, contentIncludes: "Termination was requested for the running command." },
                            ],
                        },
                    )

                    await sendTask(sidebar, "Start a background command, then terminate it with kill_command.")
                    const approveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(approveButton).toBeVisible()
                    await approveButton.click()

                    const killResult = sidebar.getByTestId("kill-command-result")
                    // The row follows the targeted command activity: it shows the request only until the
                    // activity's terminal status arrives, then the outcome the command reached.
                    await expect(killResult).toHaveAttribute("data-phase", "terminated")
                    await expect(killResult.getByText("Command terminated", { exact: true })).toBeVisible()
                    const toggle = killResult.getByTestId("kill-command-toggle")
                    await expect(toggle.getByText(command, { exact: true })).toBeVisible()
                    await toggle.click()
                    await expect(killResult.getByTestId("kill-command-scroll").getByText(command, { exact: true })).toBeVisible()
                    await expect(killResult.getByText(executeFunctionId, { exact: true })).toHaveCount(0)
                    await expect(sidebar.getByText("E2E_AI_KILL_COMMAND_OK", { exact: false }).last()).toBeVisible()
                    await killResult.getByRole("button", { name: "View command activity", exact: true }).click()
                    await expect(sidebar.getByRole("tab", { name: /Activities/ })).toHaveAttribute("aria-selected", "true")
                    const commandActivity = sidebar.getByTestId("activity-item").filter({ hasText: "E2E_AI_KILL_STARTED" })
                    await expect(commandActivity).toBeVisible()
                    await expect(commandActivity.getByRole("button", { name: /^Open log file / })).toBeVisible()
                    await expect.poll(() => server.openAiRequestCount).toBe(3)
                    const consumptions = server.getMockConsumptions("openai-compatible-chat")
                    expect(consumptions.map((entry) => entry.toolName)).toEqual([
                        "execute_command",
                        "kill_command",
                        "attempt_completion",
                    ])
                    expect(consumptions[2].contractError).toBeUndefined()
                    expect(consumptions[2].requestToolResults).toContainEqual(
                        expect.objectContaining({
                            callId: killFunctionId,
                            content: expect.stringContaining("Termination was requested for the running command."),
                        }),
                    )
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
            {
                name: "Cancel preserves background work and Close Task terminates it",
                run: async () => {
                    // Closing a task must terminate background work, which only the VS Code
                    // terminal mode exercises; the launch may still hold background-exec.
                    await selectTerminalExecutionMode(page, sidebar, "vscodeTerminal")
                    const taskText = "Start background work that must be terminated when this task is closed."
                    const subagentTask = "E2E_CLOSE_TASK_BACKGROUND_SUBAGENT"
                    const heartbeatPath = path.join(workspaceDir, "close-task-background-heartbeat.log")
                    const commandPath = heartbeatPath.replaceAll("\\", "/")
                    const command = `node -e "const fs=require('fs');const p='${commandPath}';fs.appendFileSync(p,String(process.pid)+'\\n');const timer=setInterval(()=>fs.appendFileSync(p,'tick\\n'),100);setTimeout(()=>{clearInterval(timer);process.exit(0)},60000)"`
                    const subagentDirectory = path.join(workspaceDir, ".agents", "subagents")
                    await mkdir(subagentDirectory, { recursive: true })
                    await writeFile(
                        path.join(subagentDirectory, "e2e-close-task.yml"),
                        `---
name: e2e-close-task
description: E2E Close Task lifecycle agent
tools: read_file
profile: ${E2E_PROFILE_NAMES.mockOpenAiResponses}
---

Remain active until the parent task is closed.`,
                        "utf8",
                    )

                    await setAutoApproveAction(sidebar, "Execute safe commands", false)
                    await setAutoApproveAction(sidebar, "Read project files", false)
                    server.resetOpenAiMock()
                    server.enqueueOpenAiResponses(
                        {
                            type: "tool",
                            id: "call_close_task_background_command",
                            name: "execute_command",
                            arguments: {
                                command,
                                workdirectory: ".",
                                requires_approval: true,
                                background: true,
                                timeout: 60,
                            },
                        },
                        {
                            type: "tool",
                            id: "call_close_task_background_subagent",
                            name: "use_subagent",
                            arguments: {
                                agent_name: "e2e-close-task",
                                task: subagentTask,
                                context: "Remain active until Close Task terminates this background subagent.",
                                background: true,
                                timeout: 60,
                            },
                            expectedToolResults: [
                                {
                                    callId: "call_close_task_background_command",
                                    contentIncludes: "Command is running in the background.",
                                },
                            ],
                        },
                        {
                            type: "tool",
                            id: "call_close_task_delayed_main_completion",
                            name: "attempt_completion",
                            arguments: { result: "E2E_CANCELLED_MAIN_RESPONSE_MUST_NOT_RENDER" },
                            holdUntilReleased: "cancel-main-response",
                            expectedToolResults: [
                                {
                                    callId: "call_close_task_background_subagent",
                                    contentIncludes: "Started background subagent job:",
                                },
                            ],
                        },
                    )
                    server.enqueueResponses("openai-compatible-responses", {
                        type: "tool",
                        id: "call_close_task_delayed_subagent_completion",
                        name: "attempt_completion",
                        arguments: { result: "E2E_CLOSE_TASK_SUBAGENT_MUST_NOT_COMPLETE" },
                        holdUntilReleased: "close-subagent-response",
                    })

                    await sendTask(sidebar, taskText)
                    const commandApproveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(commandApproveButton).toBeVisible()
                    await commandApproveButton.click()
                    await expect.poll(() => server.openAiRequestCount).toBe(2)
                    const subagentApproveButton = sidebar.getByText("Approve", { exact: true })
                    await expect(subagentApproveButton).toBeVisible()
                    await subagentApproveButton.click()
                    await expect.poll(() => server.openAiRequestCount).toBe(3)
                    await expect
                        .poll(() =>
                            readFile(heartbeatPath, "utf8")
                                .then((text) => text.length)
                                .catch(() => 0),
                        )
                        .toBeGreaterThan(0)
                    await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(1)
                    const taskFooter = sidebar.getByRole("contentinfo")
                    const taskCancelButton = taskFooter.locator('[data-testid="send-button"][data-action="cancel"]')
                    await expect(taskCancelButton).toBeVisible()
                    const heartbeatBeforeCancel = (await readFile(heartbeatPath, "utf8")).length
                    await taskCancelButton.click()
                    await expect(taskFooter.locator('[data-testid="send-button"][data-action="resume"]')).toBeVisible()
                    // Cancelling the task must leave the background command running. Poll the heartbeat
                    // instead of sleeping, so the assertion reacts to the next confirmed write rather than
                    // depending on how long that write takes after the cancel click.
                    await expect
                        .poll(
                            () =>
                                readFile(heartbeatPath, "utf8")
                                    .then((text) => text.length)
                                    .catch(() => 0),
                            { timeout: 10_000 },
                        )
                        .toBeGreaterThan(heartbeatBeforeCancel)
                    const mainResponse = server.getMockConsumptions("openai-compatible-chat")[2]
                    expect(mainResponse.contractError).toBeUndefined()
                    expect(mainResponse.abortedAtMs).toBeGreaterThanOrEqual(mainResponse.receivedAtMs)
                    const childResponse = server.getMockConsumptions("openai-compatible-responses")[0]
                    expect(childResponse.contractError).toBeUndefined()
                    expect(childResponse.abortedAtMs).toBeUndefined()
                    expect(childResponse.completedAtMs).toBeUndefined()
                    await expect(sidebar.getByText("E2E_CANCELLED_MAIN_RESPONSE_MUST_NOT_RENDER", { exact: false })).toHaveCount(
                        0,
                    )

                    await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
                    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
                    await E2ETestHelper.dismissWhatsNewModal(sidebar)

                    await page.waitForTimeout(800)
                    const heartbeatAfterClose = (await readFile(heartbeatPath, "utf8")).length
                    await page.waitForTimeout(800)
                    const heartbeatAfterSettle = (await readFile(heartbeatPath, "utf8")).length
                    const lifecycleResult = {
                        commandStopped: heartbeatAfterSettle === heartbeatAfterClose,
                        subagentAborted: childResponse.abortedAtMs !== undefined,
                    }
                    if (!lifecycleResult.commandStopped) {
                        const commandPid = Number((await readFile(heartbeatPath, "utf8")).split(/\r?\n/, 1)[0])
                        if (Number.isInteger(commandPid) && commandPid > 0) {
                            try {
                                process.kill(commandPid)
                            } catch {
                                // The process may exit between the heartbeat check and failure cleanup.
                            }
                        }
                        // Wait for the cleanup kill to take effect instead of sleeping for a fixed window.
                        await E2ETestHelper.waitUntil(() => {
                            try {
                                process.kill(commandPid, 0)
                                return false
                            } catch {
                                return true
                            }
                        }, 5_000)
                    }
                    expect(lifecycleResult).toEqual({ commandStopped: true, subagentAborted: true })

                    const historyTask = sidebar.getByText(taskText, { exact: true }).last()
                    await expect(historyTask).toBeVisible()
                    await historyTask.click()
                    await expect(sidebar.getByText(taskText, { exact: true }).first()).toBeVisible()
                    await sidebar.getByRole("tab", { name: /^Activities(?: \d+)?$/ }).click()
                    await sidebar.getByRole("button", { name: "All", exact: true }).first().click()
                    const commandActivity = sidebar
                        .getByTestId("activity-item")
                        .filter({ hasText: "close-task-background-heartbeat.log" })
                    const subagentActivity = sidebar.getByTestId("activity-item").filter({ hasText: "e2e-close-task" })
                    await expect(commandActivity).toHaveAttribute("data-activity-status", "cancelled")
                    await expect(subagentActivity).toHaveAttribute("data-activity-status", "cancelled")
                    await expect(commandActivity).toContainText("Cancelled")
                    await expect(subagentActivity).toContainText("Cancelled")
                    await expect(commandActivity.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0)
                    await expect(subagentActivity.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0)
                    await finishTaskStep(sidebar)
                    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                },
            },
        ]

        await functionalJourney(steps, { timeoutMs: 720_000 })
    },
)
