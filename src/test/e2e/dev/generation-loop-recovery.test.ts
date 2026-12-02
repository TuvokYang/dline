import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect, type Frame } from "@playwright/test"

const BAD_UNIT =
    "E2E_STUCK_SEGMENT: I should inspect the same evidence before choosing the next action. No new conclusion is available.\n"
const BAD_OUTPUT = BAD_UNIT.repeat(800)
const HOLD_MS = 90_000

async function selectProfile(sidebar: Frame, profile: string): Promise<void> {
    const switcher = sidebar.getByRole("button", { name: "Select model" })
    if ((await switcher.innerText()).trim() === profile) return
    await switcher.click()
    const option = sidebar.getByRole("option").filter({ has: sidebar.getByText(profile, { exact: true }) })
    await expect(option).toHaveCount(1)
    await option.click()
    await expect(switcher).toHaveText(profile)
}

for (const channel of ["text", "reasoning"] as const) {
    e2e(
        `Generation protection - ${channel} aborts the bad attempt and automatically sends corrective input`,
        async ({ helper, server, sidebar }, testInfo) => {
            e2e.setTimeout(120_000)
            await helper.signin(sidebar)
            const target = channel === "text" ? "openai-compatible-chat" : "deepseek-chat"
            await selectProfile(sidebar, channel === "text" ? E2E_PROFILE_NAMES.mockOpenAi : E2E_PROFILE_NAMES.mockDeepSeek)
            server.resetOpenAiMock()
            const gate = `corrected-${channel}`
            const result = `E2E_CORRECTED_${channel.toUpperCase()}_COMPLETE`
            server.enqueueResponses(
                target,
                channel === "text"
                    ? { type: "message", text: BAD_OUTPUT, afterChatContentDelayMs: HOLD_MS }
                    : {
                          type: "message",
                          text: "UNREACHABLE_BAD_ATTEMPT_END",
                          reasoning: BAD_OUTPUT,
                          afterReasoningDelayMs: HOLD_MS,
                      },
                {
                    type: "tool",
                    id: `call_corrected_${channel}`,
                    name: "working_respond",
                    arguments: { response: "Continue the original diagnostic using the available evidence." },
                    holdUntilReleased: gate,
                    expectedRequestExcludes: [BAD_UNIT, "UNREACHABLE_BAD_ATTEMPT_END"],
                },
                {
                    type: "tool",
                    id: `call_corrected_done_${channel}`,
                    name: "attempt_completion",
                    arguments: { result },
                    expectedRequestExcludes: [BAD_UNIT, "UNREACHABLE_BAD_ATTEMPT_END"],
                },
            )
            const input = sidebar.getByTestId("chat-input")
            await input.fill("Complete the diagnostic using the evidence already available.")
            await sidebar.getByTestId("send-button").click()
            await expect.poll(() => server.getRequestCount(target), { timeout: 30_000 }).toBeGreaterThanOrEqual(1)
            try {
                await expect
                    .poll(() => server.getMockConsumptions(target)[0]?.abortedAtMs, {
                        message: "The client must abort a sustained repetitive generation before the held SSE response ends",
                        timeout: 20_000,
                    })
                    .toBeDefined()
                await expect.poll(() => server.getRequestCount(target), { timeout: 20_000 }).toBe(2)
                await expect(sidebar.getByTestId("error-retry-box")).toHaveCount(0)
                // The chat reports the transient error in the error card it already
                // has, and never replays the model's own corrective instruction.
                const loopCard = sidebar.getByTestId("error-message-box").last()
                await expect(loopCard).toBeVisible()
                await expect(loopCard).toContainText(/repeated itself|retried automatically/i)
                await expect(sidebar.getByText(/Resume the original task from its current facts/i)).toHaveCount(0)
                const attempts = server.getMockConsumptions(target)
                expect(attempts[1].contractError).toBeUndefined()
                const body = attempts[1].requestBody as { messages: Array<{ role: string; content: unknown }> }
                const feedback = body.messages
                    .filter((message) => message.role === "user")
                    .map((message) => JSON.stringify(message.content))
                    .filter((content) => /repet|loop|循环/i.test(content) && /continu|again|resum|继续/i.test(content))
                expect(feedback, "A single corrective warning must reach the new API input, not merely a UI notice").toHaveLength(
                    1,
                )
                expect(feedback[0].length).toBeLessThan(4_000)
                server.releaseResponseGate(gate)
                await expect(sidebar.getByText(result, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
                expect(server.getRequestCount(target)).toBe(3)
                const next = server.getMockConsumptions(target)[2]
                expect(next.contractError).toBeUndefined()
                const nextBody = next.requestBody as { messages: Array<{ role: string; content: unknown }> }
                const repeatedFeedback = nextBody.messages
                    .filter((message) => message.role === "user")
                    .map((message) => JSON.stringify(message.content))
                    .filter((content) => /repet|loop|循环/i.test(content) && /continu|again|resum|继续/i.test(content))
                expect(repeatedFeedback, "An ordinary tool round must not append the consumed correction again").toHaveLength(1)
            } finally {
                server.releaseResponseGate(gate)
                await testInfo.attach("generation-attempts", {
                    body: Buffer.from(JSON.stringify(server.getMockConsumptions(target), null, 2)),
                    contentType: "application/json",
                })
            }
        },
    )
}

e2e(
    "Generation protection - a child recovers within one subagent run",
    async ({ helper, server, sidebar, workspaceDir }, testInfo) => {
        e2e.setTimeout(120_000)
        const name = "e2e-generation-protection"
        const directory = path.join(workspaceDir, ".agents", "subagents")
        await mkdir(directory, { recursive: true })
        await writeFile(
            path.join(directory, `${name}.yml`),
            `---\nname: ${name}\ndescription: Isolated generation protection diagnostic.\ntools:\n  - attempt_completion\nprofile: ${E2E_PROFILE_NAMES.mockDeepSeek}\n---\nReturn the diagnostic marker through attempt_completion.\n`,
            "utf8",
        )
        await helper.signin(sidebar)
        server.resetOpenAiMock()
        const childResult = "E2E_CHILD_CORRECTED_COMPLETE"
        const parentResult = "E2E_PARENT_CORRECTED_COMPLETE"
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "call_guard_child",
                name: "use_subagent",
                arguments: {
                    agent_name: name,
                    task: "E2E_CHILD_DIAGNOSTIC",
                    context: "Return the diagnostic result.",
                    timeout: 90,
                },
            },
            {
                type: "tool",
                id: "call_guard_parent_done",
                name: "attempt_completion",
                arguments: { result: parentResult },
                expectedToolResults: [{ callId: "call_guard_child", contentIncludes: childResult }],
            },
        )
        server.enqueueResponses(
            "deepseek-chat",
            { type: "message", text: "UNREACHABLE_CHILD_END", reasoning: BAD_OUTPUT, afterReasoningDelayMs: HOLD_MS },
            {
                type: "tool",
                id: "call_guard_child_done",
                name: "attempt_completion",
                arguments: { result: childResult },
                expectedRequestExcludes: [BAD_UNIT, "UNREACHABLE_CHILD_END"],
            },
        )
        await sidebar.getByTestId("chat-input").fill("Delegate the isolated diagnostic and report its result.")
        await sidebar.getByTestId("send-button").click()
        try {
            // Recovery may already have started before the first poll observes the request.
            await expect.poll(() => server.getRequestCount("deepseek-chat"), { timeout: 45_000 }).toBeGreaterThanOrEqual(1)
            await expect
                .poll(() => server.getMockConsumptions("deepseek-chat")[0]?.abortedAtMs, { timeout: 20_000 })
                .toBeDefined()
            await expect(sidebar.getByText(parentResult, { exact: false }).last()).toBeVisible({ timeout: 30_000 })
            const attempts = server.getMockConsumptions("deepseek-chat")
            expect(attempts).toHaveLength(2)
            expect(attempts[1].contractError).toBeUndefined()
            const body = attempts[1].requestBody as { messages: Array<{ role: string; content: unknown }> }
            const feedback = body.messages
                .filter((message) => message.role === "user")
                .map((message) => JSON.stringify(message.content))
                .filter((content) => /repet|loop|循环/i.test(content) && /continu|again|resum|继续/i.test(content))
            expect(feedback, "The child must receive one corrective user input within the original run").toHaveLength(1)
            expect(feedback[0].length).toBeLessThan(4_000)
            expect(
                server.getMockConsumptions("openai-compatible-chat").filter((call) => call.toolName === "use_subagent"),
            ).toHaveLength(1)
            await expect(sidebar.getByRole("button", { name: "Retry", exact: true })).toHaveCount(0)
        } finally {
            await testInfo.attach("child-generation-attempts", {
                body: Buffer.from(JSON.stringify(server.getMockConsumptions("deepseek-chat"), null, 2)),
                contentType: "application/json",
            })
        }
    },
)

e2e("Generation protection - user cancel wins over a corrected request", async ({ helper, server, sidebar }, testInfo) => {
    e2e.setTimeout(120_000)
    await helper.signin(sidebar)
    server.resetOpenAiMock()
    const gate = "corrected-cancel-request"
    server.enqueueOpenAiResponses(
        { type: "message", text: BAD_OUTPUT, afterChatContentDelayMs: HOLD_MS },
        {
            type: "tool",
            id: "call_cancelled_correction",
            name: "attempt_completion",
            arguments: { result: "E2E_CANCELLED_CORRECTION_MUST_NOT_COMPLETE" },
            holdUntilReleased: gate,
        },
    )
    await sidebar.getByTestId("chat-input").fill("Complete the diagnostic unless I cancel it.")
    await sidebar.getByTestId("send-button").click()
    try {
        await expect.poll(() => server.getRequestCount("openai-compatible-chat"), { timeout: 30_000 }).toBe(2)
        expect(server.getMockConsumptions("openai-compatible-chat")[0].abortedAtMs).toBeDefined()
        const footer = sidebar.getByRole("contentinfo")
        await footer.locator('[data-testid="send-button"][data-action="cancel"]').click()
        await expect(footer.locator('[data-testid="send-button"][data-action="resume"]')).toBeVisible({ timeout: 20_000 })
        await expect
            .poll(() => server.getMockConsumptions("openai-compatible-chat")[1].abortedAtMs, { timeout: 10_000 })
            .toBeDefined()
        server.releaseResponseGate(gate)
        // A resumed footer is the canonical stopped state; an auto-rearm would remove it.
        await expect(footer.locator('[data-testid="send-button"][data-action="resume"]')).toBeVisible()
        await expect(sidebar.getByText("E2E_CANCELLED_CORRECTION_MUST_NOT_COMPLETE", { exact: false })).toHaveCount(0)
        expect(server.getRequestCount("openai-compatible-chat")).toBe(2)
    } finally {
        server.releaseResponseGate(gate)
        await testInfo.attach("cancelled-correction-attempts", {
            body: Buffer.from(JSON.stringify(server.getMockConsumptions("openai-compatible-chat"), null, 2)),
            contentType: "application/json",
        })
    }
})

e2e(
    "Generation protection - repeated tool data is not treated as repetitive prose",
    async ({ helper, server, sidebar, userDataDir }) => {
        e2e.setTimeout(90_000)
        await helper.signin(sidebar)
        server.resetOpenAiMock()
        const result = `E2E_LEGAL_REPEATED_DATA\n${"const expected = 0;\n".repeat(1_600)}`
        server.enqueueOpenAiResponses({
            type: "tool",
            id: "call_legal_repeat_complete",
            name: "attempt_completion",
            arguments: { result },
            toolArgumentChunkSize: 127,
        })
        await sidebar.getByTestId("chat-input").fill("Return the generated fixture data unchanged.")
        await sidebar.getByTestId("send-button").click()
        await expect(sidebar.getByText("E2E_LEGAL_REPEATED_DATA", { exact: false }).last()).toBeVisible({ timeout: 45_000 })
        expect(server.getRequestCount("openai-compatible-chat")).toBe(1)
        expect(server.getMockConsumptions("openai-compatible-chat")[0].contractError).toBeUndefined()
        await expect(sidebar.getByTestId("error-retry-box")).toHaveCount(0)
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    },
)
