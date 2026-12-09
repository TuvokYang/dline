import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect } from "@playwright/test"

e2e(
    "Rule source cache - changes between closed tasks reach the next task's first request",
    async ({ helper, server, sidebar, userDataDir, workspaceDir }, testInfo) => {
        e2e.setTimeout(90_000)
        await helper.signin(sidebar)
        const first = "E2E_RULE_CACHE_CLOSED_V1"
        const second = "E2E_RULE_CACHE_CLOSED_V2"
        const directory = path.join(workspaceDir, ".agents", "rules")
        const filename = path.join(directory, "cache-lifecycle.md")
        await mkdir(directory, { recursive: true })
        await writeFile(filename, `# Cache lifecycle\n\n${first}\n`, "utf8")
        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_RULE_CACHE_FIRST_COMPLETE" },
                expectedRequestIncludes: [first],
                expectedRequestExcludes: [second],
            },
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: "E2E_RULE_CACHE_SECOND_COMPLETE" },
                expectedRequestIncludes: [second],
                expectedRequestExcludes: [first],
            },
        )
        try {
            await sidebar.getByTestId("chat-input").fill("Build the first task's rule snapshot.")
            await sidebar.getByTestId("send-button").click()
            await expect(sidebar.getByText("E2E_RULE_CACHE_FIRST_COMPLETE", { exact: false }).last()).toBeVisible({
                timeout: 30_000,
            })
            expect(server.getMockConsumptions("openai-compatible-chat")[0]?.contractError).toBeUndefined()
            const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
            await close.click()
            await expect(close).toHaveCount(0)
            await expect(sidebar.getByTestId("chat-input")).toBeEnabled()

            // Wait for the existing workspace watcher evidence, not an arbitrary sleep or a cache test hook.
            const batches = async () =>
                (
                    (await E2ETestHelper.readDlineOutput(userDataDir)).match(
                        /\[PromptInputWatcherPerf\] phase=event_batch taskId=workspace:.* rules=[1-9]\d*/g,
                    ) ?? []
                ).length
            const before = await batches()
            await writeFile(filename, `# Cache lifecycle\n\n${second}\n`, "utf8")
            await expect.poll(batches, { timeout: 15_000 }).toBeGreaterThan(before)
            await sidebar.getByTestId("chat-input").fill("Build a new task after the rule changed while no task was open.")
            await sidebar.getByTestId("send-button").click()
            await expect.poll(() => server.getRequestCount("openai-compatible-chat"), { timeout: 30_000 }).toBe(2)
            expect(server.getMockConsumptions("openai-compatible-chat")[1]?.contractError).toBeUndefined()
            await expect(sidebar.getByText("E2E_RULE_CACHE_SECOND_COMPLETE", { exact: false }).last()).toBeVisible({
                timeout: 30_000,
            })
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await testInfo.attach("closed-task-rule-requests", {
                body: Buffer.from(JSON.stringify(server.getMockConsumptions("openai-compatible-chat"), null, 2)),
                contentType: "application/json",
            })
        }
    },
)
