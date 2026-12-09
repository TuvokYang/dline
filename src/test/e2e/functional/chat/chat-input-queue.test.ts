import { expectOwnedUserFeedback } from "@e2e/utils/compaction-request-oracle"
import { expectComposerText } from "@e2e/utils/composer"
import { functionalJourney } from "@e2e/utils/functional-steps"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { type ElectronApplication, expect, type Frame } from "@playwright/test"

/**
 * Return the surface to an empty composer so the next scenario starts its own task.
 *
 * The scenarios share one VS Code launch, so a task left running by the previous
 * scenario would keep its queue, its interaction and its Cancel button.
 */
async function closeTaskBetweenScenarios(sidebar: Frame): Promise<void> {
    await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    await expect(sidebar.getByTestId("chat-input")).toBeEnabled({ timeout: 60_000 })
}

/** The queue scenarios that do not relaunch VS Code: one launch, four scenarios. */
e2e(
    "Chat input queue - retains, removes, steers and delivers input in one session",
    async ({ helper, server, sidebar, userDataDir }) => {
        e2e.setTimeout(600_000)
        await helper.signin(sidebar)

        await functionalJourney(
            [
                {
                    name: "Retains, removes and steers input through the queue overlay",
                    run: async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                name: "list_files",
                                arguments: { path: ".", recursive: "false" },
                                holdUntilReleased: "steering-tool-round",
                            },
                            {
                                type: "tool",
                                name: "attempt_completion",
                                arguments: { result: "E2E_STEERING_AFTER_ROUND" },
                                holdUntilReleased: "steering-completion",
                            },
                        )

                        const input = sidebar.getByTestId("chat-input")
                        const toggle = sidebar.getByTestId("input-queue-toggle")
                        const overlay = sidebar.getByTestId("input-queue-overlay")
                        const entries = overlay.locator('[data-testid^="input-queue-entry-"]')
                        const removedText = "E2E_QUEUED_ENTRY_ONE"
                        const retainedText = "E2E_QUEUED_MUST_WAIT"
                        const steeringText = "E2E_STEERING_NOW"
                        const removedEntry = entries.filter({ hasText: removedText })
                        const retainedEntry = entries.filter({ hasText: retainedText })
                        const steeringEntry = entries.filter({ hasText: steeringText })

                        await input.fill("E2E_STEERING_TOOLROUND_TASK")
                        await sidebar.getByTestId("send-button").click()
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                        await expect(sidebar.locator('[data-testid="send-button"][data-action="cancel"]')).toBeVisible({
                            timeout: 30_000,
                        })

                        await e2e.step("Keep blocked input in the Markdown queue overlay", async () => {
                            await input.fill(`## ${removedText}\n\n- E2E_PENDING_MARKDOWN_ITEM`)
                            await input.press("Enter")
                            await expect(toggle).toBeVisible({ timeout: 30_000 })
                            await expect(toggle).toContainText("Queue 1")
                            expect(server.openAiRequestCount).toBe(1)
                            await expectComposerText(input, "", { timeout: 30_000 })

                            await toggle.click()
                            await expect(overlay).toBeVisible()
                            await expect(removedEntry.getByRole("heading", { name: removedText })).toBeVisible()
                            await expect(removedEntry.getByRole("listitem")).toContainText("E2E_PENDING_MARKDOWN_ITEM")

                            const layout = await overlay.evaluate((element) => {
                                const styles = getComputedStyle(element)
                                const root = document.querySelector('[data-testid="input-queue-root"]')
                                return {
                                    isPortalled: root ? !root.contains(element) : false,
                                    maxHeight: styles.maxHeight,
                                    overflowY: styles.overflowY,
                                    backgroundColor: styles.backgroundColor,
                                    backgroundImage: styles.backgroundImage,
                                    sidebarBackgroundToken: styles.getPropertyValue("--vscode-sideBar-background"),
                                }
                            })
                            expect(layout.isPortalled).toBe(true)
                            expect(layout.maxHeight).not.toBe("none")
                            expect(layout.overflowY).toBe("auto")
                            expect(layout.backgroundColor, JSON.stringify(layout)).not.toBe("rgba(0, 0, 0, 0)")
                            await toggle.click()
                            await expect(overlay).toBeHidden()
                        })

                        await e2e.step("Toggle steering without sending, then remove only the selected entry", async () => {
                            await input.fill(retainedText)
                            await input.press("Enter")
                            await expect(toggle).toContainText("Queue 2", { timeout: 30_000 })
                            await toggle.click()

                            const changeMode = removedEntry.locator('[data-testid^="input-queue-send-"]')
                            await expect(removedEntry).toHaveAttribute("data-mode", "queued")
                            await changeMode.click()
                            await expect(removedEntry).toHaveAttribute("data-mode", "steering", { timeout: 30_000 })
                            await expect(toggle).toContainText("steering")
                            expect(server.openAiRequestCount).toBe(1)

                            await changeMode.click()
                            await expect(removedEntry).toHaveAttribute("data-mode", "queued", { timeout: 30_000 })
                            await removedEntry.locator('[data-testid^="input-queue-remove-"]').click()
                            await expect(toggle).toContainText("Queue 1", { timeout: 30_000 })
                            await expect(overlay).not.toContainText(removedText)
                            await expect(retainedEntry).toHaveAttribute("data-mode", "queued")
                            await toggle.click()
                            await expect(overlay).toBeHidden()
                        })

                        await e2e.step("Send only steering at the ordinary tool round", async () => {
                            await input.fill(`## ${steeringText}\n\n- ordered steering`)
                            await input.press("Enter")
                            await expect(toggle).toContainText("Queue 2")
                            await toggle.click()
                            await steeringEntry.locator('[data-testid^="input-queue-send-"]').click()
                            await expect(steeringEntry).toHaveAttribute("data-mode", "steering")
                            expect(server.openAiRequestCount).toBe(1)
                            await toggle.click()
                            server.releaseResponseGate("steering-tool-round")

                            await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(2)
                            const delivered = server.getMockConsumptions().at(-1)
                            if (!delivered) throw new Error("Missing steering request after the ordinary tool round")
                            expect(delivered.contractError).toBeUndefined()
                            const body = JSON.stringify(delivered.requestBody)
                            expect(body).toContain(steeringText)
                            expect(body).toContain("sent by the user while work was in progress")
                            expect(body).toContain("Keep the current task goal")
                            expect(body).toContain("fold its request into that order")
                            expect(body).toContain("only when the user explicitly asks you to")
                            expect(body).not.toContain(retainedText)
                            expect(body).not.toContain(removedText)

                            const row = sidebar.getByTestId("queued-user-input")
                            await expect(row).toHaveCount(1)
                            await expect(row).toHaveAttribute("data-queued-input-mode", "steering")
                            await expect(row.getByRole("heading", { name: steeringText })).toBeVisible()
                            await expect(row).not.toContainText("sent by the user while work was in progress")
                            await expect(toggle).toContainText("Queue 1")
                        })

                        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                        await closeTaskBetweenScenarios(sidebar)
                    },
                },
                {
                    name: "A queued entry is delivered at the next turn end",
                    run: async () => {
                        server.resetOpenAiMock()
                        const firstCallId = "call_queue_turnend_first"
                        const queuedText = "## E2E_TURNEND_QUEUED_TEXT\n\n- E2E_DELIVERED_MARKDOWN_ITEM"
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                id: firstCallId,
                                name: "attempt_completion",
                                arguments: { result: "E2E_QUEUE_TURNEND_FIRST" },
                                holdUntilReleased: "queue-turn-end",
                            },
                            {
                                type: "tool",
                                name: "attempt_completion",
                                arguments: { result: "E2E_QUEUE_TURNEND_SECOND" },
                            },
                        )

                        const input = sidebar.getByTestId("chat-input")
                        await input.fill("E2E_QUEUE_TURNEND_TASK")
                        await sidebar.getByTestId("send-button").click()
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                        await expect(sidebar.locator('[data-testid="send-button"][data-action="cancel"]')).toBeVisible({
                            timeout: 30_000,
                        })

                        await input.fill(queuedText)
                        await input.press("Enter")
                        await expect(sidebar.getByTestId("input-queue-toggle")).toContainText("Queue 1", { timeout: 30_000 })

                        // The first tool ends the turn, which is the only point a queued entry may
                        // be delivered. That delivery must produce exactly one more request.
                        expect(server.openAiRequestCount).toBe(1)
                        server.releaseResponseGate("queue-turn-end")
                        await expect.poll(() => server.openAiRequestCount, { timeout: 120_000 }).toBe(2)
                        await expect(sidebar.getByTestId("input-queue-toggle")).toHaveCount(0, { timeout: 30_000 })

                        const consumptions = server.getMockConsumptions()
                        const delivered = consumptions.at(-1)
                        if (!delivered) throw new Error("Missing turn-end queue delivery request")
                        expectOwnedUserFeedback(delivered, [firstCallId], [queuedText])
                        const deliveredRequest = JSON.stringify(delivered.requestBody)
                        expect(deliveredRequest).toContain("sent by the user while work was in progress")

                        const deliveredInput = sidebar.getByTestId("queued-user-input").last()
                        await expect(deliveredInput).toBeVisible({ timeout: 30_000 })
                        await expect(deliveredInput).toHaveAttribute("data-queue-state", "delivered")
                        await expect(deliveredInput).toHaveAttribute("data-queued-input-mode", "queued")
                        await expect(deliveredInput.getByRole("heading", { name: "E2E_TURNEND_QUEUED_TEXT" })).toBeVisible()
                        await expect(deliveredInput.getByRole("listitem")).toContainText("E2E_DELIVERED_MARKDOWN_ITEM")
                        await expect(deliveredInput).not.toContainText("sent by the user while work was in progress")
                        await expect(deliveredInput).not.toContainText("用户在任务执行过程中发送")
                        await expect(deliveredInput.getByTestId("queued-input-markdown-scroll")).toHaveCSS("overflow-y", "auto")
                        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                        await closeTaskBetweenScenarios(sidebar)
                    },
                },
                {
                    // A finished task has no turn end and no tool round left, so anything the queue
                    // accepts there can never be delivered. Input typed after completion belongs in
                    // the conversation, not in a queue that will hold it forever.
                    name: "Input after completion is sent, not queued",
                    run: async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                name: "attempt_completion",
                                arguments: { result: "E2E_COMPLETED_FIRST" },
                            },
                            {
                                type: "tool",
                                name: "attempt_completion",
                                arguments: { result: "E2E_COMPLETED_SECOND" },
                            },
                        )

                        const input = sidebar.getByTestId("chat-input")
                        await input.fill("E2E_COMPLETED_TASK")
                        await sidebar.getByTestId("send-button").click()
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)

                        // The task is finished once its completion result is on screen and the
                        // Cancel button is gone.
                        await expect(sidebar.getByText("E2E_COMPLETED_FIRST").first()).toBeVisible({ timeout: 60_000 })
                        await expect(sidebar.locator('[data-testid="send-button"][data-action="cancel"]')).toHaveCount(0, {
                            timeout: 30_000,
                        })
                        // The completion result renders before Core opens the reply interaction;
                        // until then the composer refuses a send, so wait until it accepts one.
                        await expect(sidebar.getByTestId("send-button")).toHaveAttribute("data-action", "send", {
                            timeout: 30_000,
                        })

                        await input.fill("E2E_AFTER_COMPLETION_TEXT")
                        await input.press("Enter")

                        // It must reach the model instead of landing in a queue that has no
                        // delivery point left to drain it.
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(2)
                        await expect(sidebar.getByTestId("input-queue-toggle")).toHaveCount(0)
                        await expectComposerText(input, "", { timeout: 30_000 })
                        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                        await closeTaskBetweenScenarios(sidebar)
                    },
                },
                {
                    // An interaction is created before its anchor is presented, and the composer is
                    // disabled for that window. A send landing there was routed to the queue, but
                    // the queue only drains at a turn end or tool round, so the entry sat there
                    // while the task kept working and no Cancel was offered.
                    name: "A send during the interaction opening window is not queued",
                    run: async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                name: "ask_followup_question",
                                arguments: { question: "E2E_OPENING_QUESTION" },
                                holdUntilReleased: "queue-opening",
                            },
                            {
                                type: "tool",
                                name: "attempt_completion",
                                arguments: { result: "E2E_OPENING_DONE" },
                            },
                        )

                        const input = sidebar.getByTestId("chat-input")
                        await input.fill("E2E_OPENING_TASK")
                        await sidebar.getByTestId("send-button").click()
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)

                        // Type while the interaction is still being opened rather than waiting for
                        // the question to render, which is the window the user reported.
                        await input.fill("E2E_OPENING_INPUT")
                        await input.press("Enter")

                        // Whatever the composer decides, the input must not end up parked in a
                        // queue: either it is sent, or it stays in the composer for the user.
                        await expect(sidebar.getByTestId("input-queue-toggle")).toHaveCount(0, { timeout: 30_000 })
                        server.releaseResponseGate("queue-opening")
                        await expect(sidebar.getByText("E2E_OPENING_QUESTION", { exact: false }).last()).toBeVisible({
                            timeout: 30_000,
                        })
                        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                        await closeTaskBetweenScenarios(sidebar)
                    },
                },
                {
                    // The second completion leaves the task waiting for a reply. Input typed there
                    // answers that interaction, so it must reach the conversation rather than being
                    // held by the queue.
                    name: "Input while waiting for a reply is sent, not queued",
                    run: async () => {
                        server.resetOpenAiMock()
                        server.enqueueOpenAiResponses(
                            {
                                type: "tool",
                                name: "ask_followup_question",
                                arguments: { question: "E2E_WAITING_QUESTION" },
                            },
                            {
                                type: "tool",
                                name: "attempt_completion",
                                arguments: { result: "E2E_WAITING_DONE" },
                            },
                        )

                        const input = sidebar.getByTestId("chat-input")
                        await input.fill("E2E_WAITING_TASK")
                        await sidebar.getByTestId("send-button").click()
                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)
                        await expect(sidebar.getByText("E2E_WAITING_QUESTION").first()).toBeVisible({ timeout: 60_000 })

                        await input.fill("E2E_WAITING_ANSWER")
                        await input.press("Enter")

                        await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(2)
                        await expect(sidebar.getByTestId("input-queue-toggle")).toHaveCount(0)
                        await expectComposerText(input, "", { timeout: 30_000 })
                        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
                    },
                },
            ],
            { timeoutMs: 600_000 },
        )
    },
)

e2e(
    "Chat input queue - cancel keeps the queue and a reload restores it",
    async ({ helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(240_000)
        let app: ElectronApplication | undefined
        try {
            app = await openVSCode(workspaceDir)
            let page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            let sidebar = await helper.getSidebar(page)
            await helper.signin(sidebar)
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses({
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_QUEUE_CANCEL_DONE" },
                holdUntilReleased: "queue-cancel",
            })

            const input = sidebar.getByTestId("chat-input")
            await input.fill("E2E_QUEUE_CANCEL_TASK")
            await sidebar.getByTestId("send-button").click()
            await expect.poll(() => server.openAiRequestCount, { timeout: 60_000 }).toBe(1)

            const cancel = sidebar.locator('[data-testid="send-button"][data-action="cancel"]')
            await expect(cancel).toBeVisible({ timeout: 30_000 })

            await input.fill("E2E_SURVIVES_CANCEL")
            await input.press("Enter")
            await expect(sidebar.getByTestId("input-queue-toggle")).toContainText("Queue 1", { timeout: 30_000 })

            // Cancelling abandons the in-flight work, but retained input belongs to the
            // user: only an explicit delete may discard it.
            await cancel.click()
            await expect(sidebar.getByTestId("input-queue-toggle")).toContainText("Queue 1", { timeout: 60_000 })

            await app.close()
            helper.clearCachedFrame()
            app = undefined

            app = await openVSCode(workspaceDir)
            const reopenedApp = app
            page = await reopenedApp.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            sidebar = await helper.getSidebar(page)
            const historyTask = sidebar.locator(".history-preview-item").filter({ hasText: "E2E_QUEUE_CANCEL_TASK" })
            await expect(historyTask).toHaveCount(1, { timeout: 30_000 })
            await historyTask.click()
            helper.clearCachedFrame()
            sidebar = await E2ETestHelper.waitForValue(async () => {
                for (const candidatePage of reopenedApp.windows()) {
                    for (const frame of candidatePage.frames()) {
                        if (frame.isDetached()) continue
                        const hasQueue = (await frame.getByTestId("input-queue-toggle").count()) > 0
                        const hasResume = (await frame.locator('[data-testid="send-button"][data-action="resume"]').count()) > 0
                        if (hasQueue && hasResume) return frame
                    }
                }
                return undefined
            }, 60_000)
            await expect(sidebar.locator('[data-testid="send-button"][data-action="resume"]').first()).toBeVisible({
                timeout: 30_000,
            })
            await expect(sidebar.getByTestId("hydration-pending")).toHaveCount(0, { timeout: 30_000 })
            await expect(sidebar.getByTestId("hydration-failed")).toHaveCount(0)
            await expect(sidebar.getByTestId("input-queue-toggle")).toContainText("Queue 1", { timeout: 60_000 })
            await sidebar.getByTestId("input-queue-toggle").click()
            await expect(sidebar.getByTestId("input-queue-overlay")).toContainText("E2E_SURVIVES_CANCEL")
            expect(server.openAiRequestCount).toBe(1)
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await app?.close()
            helper.clearCachedFrame()
        }
    },
)
