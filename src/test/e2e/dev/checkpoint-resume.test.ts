import { readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { readTaskRuntimeState, readTaskUiMessages } from "@e2e/utils/task-instance-store"
import { expect, type Frame } from "@playwright/test"

const TARGET = "openai-compatible-chat"
const BEFORE = "E2E_RESTORE_FILE_BEFORE\n"
const AFTER = "E2E_RESTORE_FILE_AFTER\n"
const FILE = "restore-resume.txt"
const modes = [
    { name: "Files", label: "Restore Files Only", files: true, chat: false },
    { name: "Chat", label: "Restore Task Only", files: false, chat: true },
    { name: "Combined", label: "Restore Files & Task", files: true, chat: true },
] as const

async function restoreFirst(sidebar: Frame, label: string): Promise<void> {
    const checkpoint = sidebar.getByText("Checkpoint", { exact: true }).first().locator("..").locator("..")
    await checkpoint.scrollIntoViewIfNeeded()
    await checkpoint.hover()
    await checkpoint.getByRole("button", { name: "Restore", exact: true }).click()
    const menu = sidebar.getByRole("group", { name: "Restore", exact: true })
    const actions = menu.getByRole("button", { name: /^Restore / })
    await expect(actions).toHaveText(["Restore Task Only"])
    if (label !== "Restore Task Only") {
        await menu.getByRole("button", { name: "More options", exact: true }).click()
        await expect(actions).toHaveText(["Restore Task Only", "Restore Files Only", "Restore Files & Task"])
    }
    const option = menu.getByRole("button", { name: label, exact: true })
    await expect(option).toBeEnabled({ timeout: 10_000 })
    await option.click()
    await expect(option).not.toBeVisible({ timeout: 30_000 })
}

for (const mode of modes) {
    e2e(
        `Restore ${mode.name} pauses running work and survives repeated restore and Close/reopen`,
        async ({ app, dlineDocsDir, helper, openVSCode, page, server, sidebar, userDataDir, workspaceDir }, testInfo) => {
            e2e.setTimeout(180_000)
            const title = `E2E_RESTORE_${mode.name.toUpperCase()}_TASK`
            const gate = `restore-${mode.name}-running`
            const draft = `E2E_RESTORE_${mode.name}_RESUME_INPUT`
            const result = `E2E_RESTORE_${mode.name}_FINISHED`
            let taskId: string | undefined
            let restarted: Awaited<ReturnType<typeof openVSCode>> | undefined
            const stages: unknown[] = []
            await helper.signin(sidebar)
            await writeFile(path.join(workspaceDir, FILE), BEFORE, "utf8")
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                {
                    type: "tool",
                    id: "call_restore_edit",
                    name: "replace_in_file",
                    arguments: {
                        path: FILE,
                        diff: `------- SEARCH\n${BEFORE}=======\n${AFTER}+++++++ REPLACE`,
                    },
                },
                { type: "message", text: "E2E_RESTORE_DISCARDED_REPLY", holdUntilReleased: gate },
                {
                    type: "tool",
                    id: "call_restore_finish",
                    name: "attempt_completion",
                    arguments: { result },
                    expectedRequestIncludes: [draft],
                    requireCompleteToolPairing: true,
                },
            )
            try {
                await sidebar.getByTestId("chat-input").fill(title)
                await sidebar.getByTestId("send-button").click()
                await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible({ timeout: 30_000 })
                await sidebar.getByText("Approve", { exact: true }).click()
                await expect.poll(() => server.getRequestCount(TARGET), { timeout: 30_000 }).toBe(2)
                await expect
                    .poll(async () => (await readFile(path.join(workspaceDir, FILE), "utf8")).replaceAll("\r\n", "\n"))
                    .toBe(AFTER)
                const directories = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true })
                const ids = directories.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
                expect(ids).toHaveLength(1)
                taskId = ids[0]
                await expect
                    .poll(async () => {
                        const checkpoint = (await readTaskUiMessages(dlineDocsDir, taskId!)).find(
                            (row) => row.say === "checkpoint_created",
                        )
                        return Boolean(checkpoint?.lastCheckpointHash)
                    })
                    .toBe(true)
                const before = await readTaskUiMessages(dlineDocsDir, taskId)
                await restoreFirst(sidebar, mode.label)
                const resume = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
                // Soft assertions preserve evidence of the broken surface while still
                // exercising the user's second symptom: Close followed by history reopen.
                await expect.soft(resume, `${mode.name} restore must offer Resume`).toBeVisible({ timeout: 10_000 })
                await expect.soft(sidebar.getByTestId("chat-input")).toBeEnabled()
                const restored = await readTaskRuntimeState(dlineDocsDir, taskId)
                stages.push({ stage: "first-restore", state: restored })
                expect.soft(restored?.flow.phase, "Successful restore must durably pause the canonical runtime").toBe("paused")
                expect.soft(restored?.dialog.primary?.kind).toBe("resume")
                expect.soft(server.getRequestCount(TARGET), "Restore must not start another API request").toBe(2)
                await expect(async () => {
                    expect(server.getMockConsumptions(TARGET)[1].abortedAtMs).toBeDefined()
                }).toPass({ timeout: 5_000 })
                expect
                    .soft((await readFile(path.join(workspaceDir, FILE), "utf8")).replaceAll("\r\n", "\n"))
                    .toBe(mode.files ? BEFORE : AFTER)
                if (!mode.chat) {
                    const restoredRows = await readTaskUiMessages(dlineDocsDir, taskId)
                    const retained = new Set(restoredRows.map((row) => row.ts))
                    expect
                        .soft(
                            before.every((row) => retained.has(row.ts)),
                            "Files restore must not rewind chat",
                        )
                        .toBe(true)
                } else {
                    // Repeating the same boundary must not reuse stale dialog.prepare
                    // work from an earlier runtime generation.
                    await restoreFirst(sidebar, mode.label)
                    await expect.soft(resume, "Repeated restore must retain a working Resume").toBeVisible({ timeout: 10_000 })
                    stages.push({ stage: "second-restore", state: await readTaskRuntimeState(dlineDocsDir, taskId) })
                }
                const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
                await close.click()
                await expect(close).toHaveCount(0, { timeout: 30_000 })
                await E2ETestHelper.dismissWhatsNewModal(sidebar)
                await page.getByRole("button", { name: "History", exact: true }).click()
                const history = sidebar.locator(".history-preview-item, .history-item").filter({ hasText: title })
                await expect(history).toHaveCount(1, { timeout: 30_000 })
                await history.click()
                await expect(resume, "History reopen after restore must offer Resume").toBeVisible({ timeout: 30_000 })
                let activeSidebar = sidebar
                if (mode.name === "Combined") {
                    // Reopen a new host too: the restored dialog must survive outside
                    // the Controller and Webview that performed the restore.
                    await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                    await app.close()
                    restarted = await openVSCode(workspaceDir)
                    const reopenedPage = await restarted.firstWindow()
                    await E2ETestHelper.openClineSidebar(reopenedPage)
                    activeSidebar = await helper.getSidebar(reopenedPage)
                    await E2ETestHelper.dismissWhatsNewModal(activeSidebar)
                    await helper.signin(activeSidebar)
                    await reopenedPage.getByRole("button", { name: "History", exact: true }).click()
                    const reopenedHistory = activeSidebar
                        .locator(".history-preview-item, .history-item")
                        .filter({ hasText: title })
                    await expect(reopenedHistory).toHaveCount(1, { timeout: 30_000 })
                    await reopenedHistory.click()
                    stages.push({ stage: "host-reopen", state: await readTaskRuntimeState(dlineDocsDir, taskId) })
                }
                const activeResume = activeSidebar
                    .getByRole("contentinfo")
                    .locator('[data-testid="send-button"][data-action="resume"]')
                await expect(activeResume).toBeVisible({ timeout: 30_000 })
                const input = activeSidebar.getByTestId("chat-input")
                await expect(input).toBeEnabled()
                await input.fill(draft)
                expect(server.getRequestCount(TARGET), "History/host reopen must remain paused").toBe(2)
                await activeResume.click()
                await expect(activeSidebar.getByText(result, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
                expect(server.getRequestCount(TARGET)).toBe(3)
                const request = server.getMockConsumptions(TARGET)[2]
                expect(request.contractError).toBeUndefined()
                expect(JSON.stringify(request.requestBody)).toContain(draft)
                expect(JSON.stringify(request.requestBody)).not.toContain("E2E_RESTORE_DISCARDED_REPLY")
                await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
            } finally {
                server.releaseResponseGate(gate)
                const evidence = testInfo.outputPath("restore-evidence.json")
                await writeFile(
                    evidence,
                    JSON.stringify(
                        {
                            mode: mode.name,
                            stages,
                            requests: server.getMockConsumptions(TARGET),
                            state: taskId ? await readTaskRuntimeState(dlineDocsDir, taskId) : undefined,
                            rows: taskId ? await readTaskUiMessages(dlineDocsDir, taskId) : undefined,
                        },
                        null,
                        2,
                    ),
                )
                await testInfo.attach("restore-evidence", { path: evidence, contentType: "application/json" })
                await restarted?.close()
            }
        },
    )
}

e2e(
    "Editing rendered input restores and continues automatically instead of pausing for Resume",
    async ({ helper, server, sidebar }) => {
        await helper.signin(sidebar)
        const original = "E2E_RESTORE_EDIT_ORIGINAL_INPUT"
        const edited = "E2E_RESTORE_EDIT_REPLACED_INPUT"
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            { type: "tool", name: "attempt_completion", arguments: { result: "E2E_RESTORE_EDIT_INITIAL_DONE" } },
            { type: "tool", name: "attempt_completion", arguments: { result: "E2E_RESTORE_EDIT_FOLLOWUP_DONE" } },
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_RESTORE_EDIT_NEW_DONE" },
                expectedRequestIncludes: [edited],
                expectedRequestExcludes: [original],
            },
        )
        await sidebar.getByTestId("chat-input").fill("E2E_RESTORE_EDIT_TASK")
        await sidebar.getByTestId("send-button").click()
        await expect(sidebar.getByText("E2E_RESTORE_EDIT_INITIAL_DONE", { exact: false }).last()).toBeVisible({ timeout: 30_000 })
        const completion = sidebar.getByRole("contentinfo").getByRole("button", { name: "Start New Task", exact: true }).first()
        await expect(completion).toBeVisible({ timeout: 30_000 })
        await sidebar.getByTestId("chat-input").fill(original)
        await sidebar.getByTestId("chat-input").press("Enter")
        await expect(sidebar.getByText("E2E_RESTORE_EDIT_FOLLOWUP_DONE", { exact: false }).last()).toBeVisible({
            timeout: 30_000,
        })
        await sidebar.getByTestId("direct-user-input").filter({ hasText: original }).click()
        const editor = sidebar.getByTestId("direct-user-input").locator("textarea").last()
        await expect(editor).toHaveValue(original)
        await editor.fill(edited)
        await editor.press("Enter")
        await expect(sidebar.getByText("E2E_RESTORE_EDIT_NEW_DONE", { exact: false }).last()).toBeVisible({ timeout: 30_000 })
        expect(server.getRequestCount(TARGET)).toBe(3)
        expect(server.getMockConsumptions(TARGET)[2].contractError).toBeUndefined()
        await expect(sidebar.locator('[data-testid="send-button"][data-action="resume"]')).toHaveCount(0)
    },
)
