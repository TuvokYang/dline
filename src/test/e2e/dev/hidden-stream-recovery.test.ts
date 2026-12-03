import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { requestTaskHistoryControl } from "@e2e/utils/task-history-control-client"
import { expect, type Frame } from "@playwright/test"

async function setVisibility(frame: Frame, visibility: "hidden" | "visible"): Promise<void> {
    // Electron's automation flags do not publish native occlusion to this iframe.
    // Drive only the visibility input; stream, subscriptions and persisted results remain real.
    await frame.evaluate((value) => {
        Object.defineProperty(document, "visibilityState", { configurable: true, get: () => value })
        document.dispatchEvent(new Event("visibilitychange"))
    }, visibility)
}

e2e(
    "Hidden streaming - controlled visibility restores the settled reply without stale partials",
    async ({ helper, openVSCode, workspaceDir, server, userDataDir }, testInfo) => {
        e2e.setTimeout(90_000)
        const controlDirectory = path.join(userDataDir, "task-history-control")
        const app = await openVSCode(workspaceDir, { DLINE_E2E_TASK_HISTORY_CONTROL_DIR: controlDirectory })
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            server.resetOpenAiMock()
            const gate = "hidden-stream-completion"
            const firstGate = "hidden-stream-first-response"
            const lines = Array.from(
                { length: 36 },
                (_, index) => `entry_${index.toString().padStart(3, "0")}: ${index * 7919}\n`,
            )
            const deltas = ["E2E_HIDDEN_BEGIN\n```text\n", ...lines, "```\nE2E_HIDDEN_END"]
            server.enqueueOpenAiResponses(
                {
                    type: "message",
                    text: deltas.join(""),
                    holdUntilReleased: firstGate,
                    afterChatContentDelayMs: 500,
                },
                {
                    type: "tool",
                    id: "call_hidden_complete",
                    name: "attempt_completion",
                    arguments: { result: "E2E_HIDDEN_SETTLED_COMPLETE" },
                    holdUntilReleased: gate,
                },
            )
            await sidebar.getByTestId("chat-input").fill("Stream the diagnostic table, then finish the task.")
            await sidebar.getByTestId("send-button").click()
            try {
                await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(1)
                await setVisibility(sidebar, "hidden")
                expect(await sidebar.evaluate(() => document.visibilityState)).toBe("hidden")
                server.releaseResponseGate(firstGate)
                // A second request proves the first response settled while the Webview input was hidden.
                await expect.poll(() => server.getRequestCount("openai-compatible-chat"), { timeout: 30_000 }).toBe(2)
                expect(await sidebar.evaluate(() => document.visibilityState)).toBe("hidden")
                server.releaseResponseGate(gate)
                // The virtual list intentionally freezes while hidden; inspect the canonical host state, not its DOM.
                await expect
                    .poll(
                        async () => {
                            const status = await requestTaskHistoryControl(controlDirectory, {
                                action: "capture-task-surface",
                                expectedText: "E2E_HIDDEN_SETTLED_COMPLETE",
                            })
                            if (!status.success) throw new Error(status.error)
                            return { phase: status.taskPhase, hasResult: status.taskTextFound }
                        },
                        { timeout: 15_000 },
                    )
                    .toEqual({ phase: "completed", hasResult: true })
                await setVisibility(sidebar, "visible")
                await expect(sidebar.getByText("E2E_HIDDEN_SETTLED_COMPLETE", { exact: false }).last()).toBeVisible({
                    timeout: 20_000,
                })
                await expect(sidebar.getByText("E2E_HIDDEN_END", { exact: false }).last()).toBeVisible()
                const table = sidebar.locator("pre").filter({ hasText: "entry_000:" }).last()
                await expect(table).toContainText(lines.join("").trim())
                await expect(sidebar.getByTestId("error-retry-box")).toHaveCount(0)
                await expect(
                    sidebar.getByRole("contentinfo").locator('[data-testid="send-button"][data-action="cancel"]'),
                ).toHaveCount(0)
                expect(server.getRequestCount("openai-compatible-chat")).toBe(2)
                await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
            } finally {
                server.releaseResponseGate(firstGate)
                server.releaseResponseGate(gate)
                await sidebar.evaluate(() => {
                    Reflect.deleteProperty(document, "visibilityState")
                    document.dispatchEvent(new Event("visibilitychange"))
                })
                await testInfo.attach("hidden-stream-attempts", {
                    body: Buffer.from(JSON.stringify(server.getMockConsumptions("openai-compatible-chat"), null, 2)),
                    contentType: "application/json",
                })
            }
        } finally {
            await app.close()
        }
    },
)
