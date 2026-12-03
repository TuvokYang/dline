import { readdir } from "node:fs/promises"
import path from "node:path"
import { readLoopSnapshot, restoreLoopSnapshot, seedLoopIncident } from "@e2e/utils/generation-loop-fixture"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect } from "@playwright/test"

for (const materialPlan of [true, false]) {
    e2e(
        `Generation restart - durable stop survives reopening ${materialPlan ? "with" : "without"} a material plan`,
        async ({ helper, openVSCode, workspaceDir, dlineDocsDir, server, userDataDir }, testInfo) => {
            e2e.setTimeout(150_000)
            const title = "E2E_LOOP_RESTART_TASK"
            const result = "E2E_LOOP_RESTART_COMPLETE"
            const gate = "loop-restart-original"
            const correctedGate = "loop-restart-corrected"
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                { type: "message", text: "E2E_OLD_REPLY_MUST_NOT_RETURN", holdUntilReleased: gate },
                {
                    type: "message",
                    text: "E2E_INTERRUPTED_CORRECTED_REPLY",
                    holdUntilReleased: correctedGate,
                },
                { type: "tool", id: "call_restart_done", name: "attempt_completion", arguments: { result } },
            )
            const first = await openVSCode(workspaceDir)
            let snapshot: Awaited<ReturnType<typeof readLoopSnapshot>>
            try {
                const page = await first.firstWindow()
                await E2ETestHelper.openClineSidebar(page)
                const sidebar = await helper.getSidebar(page)
                await E2ETestHelper.dismissWhatsNewModal(sidebar)
                await helper.signin(sidebar)
                await sidebar.getByTestId("chat-input").fill(title)
                await sidebar.getByTestId("send-button").click()
                await expect.poll(() => server.getRequestCount("openai-compatible-chat"), { timeout: 30_000 }).toBe(1)
                const directories = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true })
                const ids = directories.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
                expect(ids).toHaveLength(1)
                snapshot = await readLoopSnapshot(dlineDocsDir, ids[0])
            } finally {
                await first.close()
                server.releaseResponseGate(gate)
            }
            await seedLoopIncident(dlineDocsDir, snapshot, materialPlan)
            const reopened = await openVSCode(workspaceDir)
            let corrected: Awaited<ReturnType<typeof readLoopSnapshot>>
            try {
                const page = await reopened.firstWindow()
                await E2ETestHelper.openClineSidebar(page)
                const sidebar = await helper.getSidebar(page)
                await E2ETestHelper.dismissWhatsNewModal(sidebar)
                await helper.signin(sidebar)
                await page.getByRole("button", { name: "History", exact: true }).click()
                const history = sidebar.locator(".history-preview-item, .history-item").filter({ hasText: title })
                await expect(history).toHaveCount(1, { timeout: 30_000 })
                await history.click()
                const resume = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
                await expect(resume).toBeVisible({ timeout: 30_000 })
                expect(
                    server.getRequestCount("openai-compatible-chat"),
                    "Opening must stay paused, not replay the old command",
                ).toBe(1)
                await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                await resume.click()
                await expect.poll(() => server.getRequestCount("openai-compatible-chat"), { timeout: 30_000 }).toBe(2)
                const attempt = server.getMockConsumptions("openai-compatible-chat")[1]
                expect(attempt.contractError).toBeUndefined()
                const body = attempt.requestBody as { messages: Array<{ role: string; content: unknown }> }
                const feedback = body.messages
                    .filter((message) => message.role === "user")
                    .map((message) => JSON.stringify(message.content))
                    .filter((text) => /repet|loop/i.test(text) && /continu|resum/i.test(text))
                expect(feedback, "Resume must send one durable corrective input in the fresh request").toHaveLength(1)
                expect(feedback[0].length).toBeLessThan(4_000)
                expect(feedback[0], "The latest reasoning stop must replace the snapshot's earlier text stop").toContain(
                    "reasoning",
                )
                expect(JSON.stringify(body)).not.toContain("E2E_OLD_REPLY_MUST_NOT_RETURN")
                corrected = await readLoopSnapshot(dlineDocsDir, snapshot.state.taskId)
            } finally {
                await reopened.close()
                server.releaseResponseGate(correctedGate)
            }
            await restoreLoopSnapshot(dlineDocsDir, corrected, materialPlan)
            const secondReopen = await openVSCode(workspaceDir)
            try {
                const page = await secondReopen.firstWindow()
                await E2ETestHelper.openClineSidebar(page)
                const sidebar = await helper.getSidebar(page)
                await E2ETestHelper.dismissWhatsNewModal(sidebar)
                await helper.signin(sidebar)
                await page.getByRole("button", { name: "History", exact: true }).click()
                const history = sidebar.locator(".history-preview-item, .history-item").filter({ hasText: title })
                await expect(history).toHaveCount(1, { timeout: 30_000 })
                await history.click()
                const resume = sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="resume"]')
                await expect(resume).toBeVisible({ timeout: 30_000 })
                await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
                expect(server.getRequestCount("openai-compatible-chat"), "A second reopening must also remain paused").toBe(2)
                await resume.click()
                await expect(sidebar.getByText(result, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
                expect(server.getRequestCount("openai-compatible-chat")).toBe(3)
                const attempt = server.getMockConsumptions("openai-compatible-chat")[2]
                expect(attempt.contractError).toBeUndefined()
                const body = attempt.requestBody as { messages: Array<{ role: string; content: unknown }> }
                const feedback = body.messages
                    .filter((message) => message.role === "user")
                    .map((message) => JSON.stringify(message.content))
                    .filter((text) => /repet|loop/i.test(text) && /continu|resum/i.test(text))
                expect(feedback, "A consumed correction must not be appended again after a second real reopening").toHaveLength(1)
                expect(JSON.stringify(body)).not.toContain("E2E_OLD_REPLY_MUST_NOT_RETURN")
                expect(JSON.stringify(body)).not.toContain("E2E_INTERRUPTED_CORRECTED_REPLY")
                await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
            } finally {
                await testInfo.attach("restart-requests", {
                    body: Buffer.from(JSON.stringify(server.getMockConsumptions("openai-compatible-chat"), null, 2)),
                    contentType: "application/json",
                })
                await secondReopen.close()
            }
        },
    )
}
