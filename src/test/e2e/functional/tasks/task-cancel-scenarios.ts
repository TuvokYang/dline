import { access, mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock, MockApiConsumption } from "@e2e/fixtures/server"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerText } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { showSubagentOutput, subagentCardByTask } from "@e2e/utils/subagent-card"
import { readTaskUiMessages, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { sendTask } from "@e2e/utils/task-tool-fixture"
import { startFooterActionStabilityObserver, stopFooterActionStabilityObserver } from "@e2e/utils/ui-stability"
import { expect, type Frame } from "@playwright/test"

export interface CancelFixtures {
    dlineDocsDir: string
    server: ClineApiServerMock
    sidebar: Frame
    userDataDir: string
    workspaceDir: string
}

const CHAT = "openai-compatible-chat"
const RESPONSES = "openai-compatible-responses"

async function taskIds(dlineDocsDir: string): Promise<string[]> {
    try {
        const entries = await readdir(path.join(dlineDocsDir, "tasks"), { withFileTypes: true })
        return entries.filter((entry) => entry.isDirectory()).map((entry) => entry.name)
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
        throw error
    }
}

async function startTask({ dlineDocsDir, sidebar }: CancelFixtures, text: string): Promise<string> {
    const before = new Set(await taskIds(dlineDocsDir))
    await sendTask(sidebar, text)
    return E2ETestHelper.waitForValue(async () => {
        const added = (await taskIds(dlineDocsDir)).filter((id) => !before.has(id))
        if (added.length !== 1) return undefined
        const [id] = added
        const messages = await readTaskUiMessages(dlineDocsDir, id)
        return messages.some((message) => message.type === "say" && message.say === "task" && message.text === text)
            ? id
            : undefined
    }, 30_000)
}

async function approve(sidebar: Frame): Promise<void> {
    const button = sidebar.getByText("Approve", { exact: true })
    await expect(button).toBeVisible({ timeout: 60_000 })
    await button.click()
}

function assertInFlight(entry: MockApiConsumption): void {
    expect(entry.contractError).toBeUndefined()
    expect(entry.abortedAtMs).toBeUndefined()
    expect(entry.completedAtMs).toBeUndefined()
}

function assertAborted(entry: MockApiConsumption): void {
    expect(entry.contractError).toBeUndefined()
    expect(entry.abortedAtMs).toBeGreaterThanOrEqual(entry.receivedAtMs)
    expect(entry.completedAtMs).toBeUndefined()
}

async function finishTask(
    { dlineDocsDir, server, sidebar, userDataDir }: CancelFixtures,
    taskId: string,
    expected: { chat: readonly string[]; aborted: readonly string[]; responses?: readonly string[] },
): Promise<void> {
    const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
    await access(path.join(dlineDocsDir, "tasks", taskId, ".lock"))
    await close.click()
    await expect(close).toHaveCount(0)
    await waitForTaskRelease(dlineDocsDir, taskId)
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeVisible()
    await expect(input).toBeEditable()
    await expectComposerText(input, "")
    await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
    await expect(sidebar.getByText("Reject", { exact: true })).toHaveCount(0)

    const responses = expected.responses ?? []
    const consumptions = server.getMockConsumptions()
    expect(consumptions).toHaveLength(expected.chat.length + responses.length)
    expect(server.getRequestCount(CHAT)).toBe(expected.chat.length)
    expect(server.getRequestCount(RESPONSES)).toBe(responses.length)
    const chatIds = server.getMockConsumptions(CHAT).map((entry) => entry.toolCallId)
    expect(chatIds.sort()).toEqual([...expected.chat].sort())
    expect(server.getMockConsumptions(RESPONSES).map((entry) => entry.toolCallId)).toEqual(responses)
    for (const entry of consumptions) {
        expect(entry.contractError).toBeUndefined()
        if (entry.toolCallId && expected.aborted.includes(entry.toolCallId)) {
            assertAborted(entry)
        } else {
            expect(entry.abortedAtMs).toBeUndefined()
            expect(entry.completedAtMs).toBeGreaterThanOrEqual(entry.receivedAtMs)
        }
    }
    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    server.resetOpenAiMock()
}

interface ApprovedTool {
    task: string
    callId: string
    tool: "read_file" | "write_to_file"
    args: Record<string, string>
    result: string
    marker: string
    verify: () => Promise<void>
}

async function checkApprovedCancel(fixtures: CancelFixtures, test: ApprovedTool): Promise<void> {
    const { server, sidebar } = fixtures
    const interrupted = `${test.callId}_interrupted`
    const resumed = `${test.callId}_resumed`
    const draft = `${test.marker}_RESUME_DRAFT`
    const late = `${test.marker}_MUST_NOT_RENDER`
    const done = `${test.marker}_RESUME_OK`
    const result = { callId: test.callId, contentIncludes: test.result }
    server.enqueueOpenAiResponses(
        { type: "tool", id: test.callId, name: test.tool, arguments: test.args },
        {
            type: "tool",
            id: interrupted,
            name: "attempt_completion",
            arguments: { result: late },
            holdUntilReleased: interrupted,
            expectedToolResults: [result],
        },
        {
            type: "tool",
            id: resumed,
            name: "attempt_completion",
            arguments: { result: done },
            expectedToolResults: [result],
            expectedRequestIncludes: [draft],
        },
    )

    const taskId = await startTask(fixtures, test.task)
    await approve(sidebar)
    await test.verify()
    await expect
        .poll(() => server.getMockConsumptions(CHAT).map((entry) => entry.toolCallId), { timeout: 60_000 })
        .toEqual([test.callId, interrupted])
    const pending = server.getMockConsumptions(CHAT)[1]
    assertInFlight(pending)
    const footer = sidebar.getByRole("contentinfo")
    const cancel = footer.locator('[data-testid="send-button"][data-action="cancel"]')
    await expect(cancel).toBeVisible({ timeout: 30_000 })
    await cancel.click()
    const resume = footer.locator('[data-testid="send-button"][data-action="resume"]')
    await expect(resume).toBeVisible({ timeout: 30_000 })
    await expect.poll(() => pending.abortedAtMs).toBeDefined()
    assertAborted(pending)
    server.releaseResponseGate(interrupted)
    await expect(sidebar.getByText(late, { exact: false })).toHaveCount(0)

    await sidebar.getByTestId("chat-input").fill(draft)
    await resume.click()
    await expect(sidebar.getByText(done, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    await expect(sidebar.getByText(late, { exact: false })).toHaveCount(0)
    await test.verify()
    const continuation = server.getMockConsumptions(CHAT)[2]
    expect(continuation.requestToolResults.filter(({ callId }) => callId === test.callId)).toEqual([
        expect.objectContaining({ callId: test.callId, content: expect.stringContaining(test.result) }),
    ])
    await finishTask(fixtures, taskId, { chat: [test.callId, interrupted, resumed], aborted: [interrupted] })
}

export async function checkApprovedRead(fixtures: CancelFixtures): Promise<void> {
    await checkApprovedCancel(fixtures, {
        task: "Approve a read, then cancel its in-flight continuation.",
        callId: "call_cancel_approved_read",
        tool: "read_file",
        args: { path: "README.md" },
        result: "# Test Workspace",
        marker: "E2E_CANCEL_APPROVED_READ",
        verify: () => expect(fixtures.sidebar.getByText("Dline read 1 file", { exact: true })).toBeVisible({ timeout: 30_000 }),
    })
}

export async function checkApprovedWrite(fixtures: CancelFixtures, writeTimeout: number): Promise<void> {
    const relativePath = "e2e-cancel-approved-write.txt"
    const filePath = path.join(fixtures.workspaceDir, relativePath)
    const content = "write survives cancellation\n"
    let approvedMtime: bigint | undefined
    await checkApprovedCancel(fixtures, {
        task: "Approve a write, then cancel its in-flight continuation.",
        callId: "call_cancel_approved_write",
        tool: "write_to_file",
        args: { path: relativePath, content },
        result: "successfully saved",
        marker: "E2E_CANCEL_APPROVED_WRITE",
        verify: async () => {
            await expect
                .poll(
                    async () => {
                        try {
                            return (await readFile(filePath, "utf8")).replaceAll("\r\n", "\n")
                        } catch (error) {
                            if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
                            throw error
                        }
                    },
                    { timeout: writeTimeout },
                )
                .toBe(content)
            const { mtimeNs } = await stat(filePath, { bigint: true })
            if (approvedMtime === undefined) approvedMtime = mtimeNs
            else expect(mtimeNs).toBe(approvedMtime)
        },
    })
}

export async function checkForegroundCancel(fixtures: CancelFixtures): Promise<void> {
    const { server, sidebar } = fixtures
    const parent = "call_foreground_subagent"
    const interrupted = "call_delayed_subagent_completion"
    const continued = "call_foreground_subagent_cancel_completion"
    const task = "E2E_FOREGROUND_SUBAGENT_CANCEL_TASK"
    const late = "E2E_CANCELLED_SUBAGENT_MUST_NOT_COMPLETE"
    const done = "E2E_FOREGROUND_SUBAGENT_CANCEL_OK"
    const stopReason = "stopped without producing a result (Cancelled by the user)"
    const retryHint = "Retry control on the subagent activity"
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: parent,
            name: "use_subagent",
            arguments: {
                agent_name: "default",
                task,
                context: "Remain active until the user cancels this subagent.",
                timeout: 60,
            },
        },
        {
            type: "tool",
            id: interrupted,
            name: "attempt_completion",
            arguments: { result: late },
            holdUntilReleased: interrupted,
        },
        {
            type: "tool",
            id: continued,
            name: "attempt_completion",
            arguments: { result: done },
            expectedToolResults: [{ callId: parent, contentIncludes: [stopReason, retryHint] }],
        },
    )

    const taskId = await startTask(fixtures, "Start a foreground subagent and wait for its row-specific cancellation.")
    await approve(sidebar)
    const card = subagentCardByTask(sidebar, task)
    await expect(card).toBeVisible({ timeout: 60_000 })
    await expect.poll(() => server.getMockConsumptions(CHAT).map((entry) => entry.toolCallId)).toEqual([parent, interrupted])
    const header = card.getByTestId("subagent-item-header")
    await expect(header.getByTestId("subagent-execution-mode")).toHaveText("Foreground")
    const cancel = header.getByRole("button", { name: "Cancel", exact: true })
    await expect(cancel).toBeVisible()
    await expect(card.getByRole("button", { name: "Continue in Background", exact: true })).toHaveCount(0)
    const footer = sidebar.getByRole("contentinfo")
    await expect(footer.locator('vscode-button[aria-label="Continue in Background"]')).toBeVisible()
    await expect(footer.locator('[data-testid="send-button"][data-action="cancel"]')).toBeVisible()
    await card.screenshot({ path: e2e.info().outputPath("foreground-subagent-card-actions.png") })
    await footer.screenshot({ path: e2e.info().outputPath("foreground-subagent-chat-footer.png") })
    await cancel.evaluate((element) => element.setAttribute("data-e2e-footer-stability", "subagent-cancel"))
    await startFooterActionStabilityObserver(sidebar, ["Cancel"], '[data-e2e-footer-stability="subagent-cancel"]')
    await sidebar.page().waitForTimeout(750)
    expect(await stopFooterActionStabilityObserver(sidebar)).toEqual([])
    const pending = server.getMockConsumptions(CHAT)[1]
    assertInFlight(pending)
    await cancel.click()
    await expect.poll(() => pending.abortedAtMs).toBeDefined()
    assertAborted(pending)
    server.releaseResponseGate(interrupted)

    await expect(sidebar.getByText("Cancelled", { exact: true }).last()).toBeVisible({ timeout: 30_000 })
    await expect(sidebar.getByText(done, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    await expect(sidebar.getByText(late, { exact: false })).toHaveCount(0)
    const result = server.getMockConsumptions(CHAT)[2].requestToolResults.find(({ callId }) => callId === parent)
    expect(result?.content).toContain(stopReason)
    expect(result?.content).toContain(retryHint)
    await finishTask(fixtures, taskId, { chat: [parent, interrupted, continued], aborted: [interrupted] })
}

export async function checkBatchCancel(fixtures: CancelFixtures): Promise<void> {
    const { server, sidebar } = fixtures
    const parent = "call_foreground_subagents"
    const continued = "call_foreground_subagents_cancel_completion"
    const done = "E2E_FOREGROUND_SUBAGENTS_CANCEL_OK"
    const tasks = ["E2E_BATCH_CANCEL_ONE", "E2E_BATCH_CANCEL_TWO", "E2E_BATCH_CANCEL_THREE"]
    const interrupted = tasks.map((_, index) => `call_delayed_batch_subagent_${index + 1}`)
    const late = tasks.map((_, index) => `E2E_CANCELLED_BATCH_SUBAGENT_${index + 1}_MUST_NOT_COMPLETE`)
    const markers = [...tasks.map((task, index) => `[${index + 1}] CANCELLED - ${task}`), "Cancelled by the user"]
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: parent,
            name: "use_subagents",
            arguments: {
                subagents: tasks.map((task) => ({ agent_name: "default", task, context: "Remain active until cancelled." })),
                timeout: 60,
            },
        },
        ...interrupted.map((id, index) => ({
            type: "tool" as const,
            id,
            name: "attempt_completion",
            arguments: { result: late[index] },
            holdUntilReleased: id,
            matchRequestContract: true,
            expectedRequestIncludes: [tasks[index]],
        })),
        {
            type: "tool",
            id: continued,
            name: "attempt_completion",
            arguments: { result: done },
            expectedToolResults: [{ callId: parent, contentIncludes: markers }],
        },
    )

    const taskId = await startTask(fixtures, "Start three foreground subagents and expose their cancellation controls.")
    await approve(sidebar)
    const [first, second, third] = tasks.map((task) => subagentCardByTask(sidebar, task))
    await expect(first).toBeVisible({ timeout: 60_000 })
    await expect(second).toBeVisible()
    await expect(third).toBeVisible()
    await expect.poll(() => server.getMockConsumptions(CHAT).length, { timeout: 60_000 }).toBe(4)
    const [parentCall, ...children] = server.getMockConsumptions(CHAT)
    expect(parentCall.toolCallId).toBe(parent)
    const [firstCall, secondCall, thirdCall] = interrupted.map((id) => {
        const matching = children.filter((entry) => entry.toolCallId === id)
        expect(matching, `Model request held by ${id}`).toHaveLength(1)
        assertInFlight(matching[0])
        return matching[0]
    })
    const row = first.locator(
        "xpath=ancestor::div[.//button[@aria-label='Collapse subagent status' or @aria-label='Expand subagent status']][1]",
    )
    const cancels = row.getByRole("button", { name: "Cancel", exact: true })
    await expect(cancels).toHaveCount(3)
    await first.getByTestId("subagent-item-header").getByRole("button", { name: "Cancel", exact: true }).click()
    await expect(cancels).toHaveCount(2)
    await expect(second).toBeVisible()
    await expect(third).toBeVisible()
    await expect.poll(() => firstCall.abortedAtMs).toBeDefined()
    assertAborted(firstCall)
    server.releaseResponseGate(interrupted[0])
    assertInFlight(secondCall)
    assertInFlight(thirdCall)
    expect(server.getRequestCount(CHAT)).toBe(4)

    const cancelAll = row.getByRole("button", { name: "Cancel all", exact: true })
    await expect(cancelAll).toBeVisible()
    await cancelAll.click()
    await expect(cancels).toHaveCount(0)
    for (const [index, sibling] of [secondCall, thirdCall].entries()) {
        await expect.poll(() => sibling.abortedAtMs).toBeDefined()
        assertAborted(sibling)
        server.releaseResponseGate(interrupted[index + 1])
    }
    await expect(sidebar.getByText("Cancelled", { exact: true }).last()).toBeVisible({ timeout: 30_000 })
    await expect(sidebar.getByText(done, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    for (const marker of late) await expect(sidebar.getByText(marker, { exact: false })).toHaveCount(0)
    const result = server.getMockConsumptions(CHAT)[4].requestToolResults.find(({ callId }) => callId === parent)
    for (const marker of markers) expect(result?.content).toContain(marker)
    await finishTask(fixtures, taskId, { chat: [parent, ...interrupted, continued], aborted: interrupted })
}

export async function seedBackgroundAgent(workspaceDir: string): Promise<void> {
    const directory = path.join(workspaceDir, ".agents", "subagents")
    await mkdir(directory, { recursive: true })
    await writeFile(
        path.join(directory, "e2e-background.yml"),
        `---
name: e2e-background
description: E2E background cancellation agent
tools: read_file
profile: ${E2E_PROFILE_NAMES.mockOpenAiResponses}
---

Remain active until cancelled.`,
        "utf8",
    )
}

export async function checkBackgroundCancel(fixtures: CancelFixtures): Promise<void> {
    const { server, sidebar } = fixtures
    const parent = "call_background_subagent"
    const qna = "call_background_subagent_qna"
    const interrupted = "call_delayed_background_subagent_completion"
    const continued = "call_background_subagent_cancel_completion"
    const task = "E2E_BACKGROUND_SUBAGENT_CANCEL_TASK"
    const late = "E2E_CANCELLED_BACKGROUND_SUBAGENT_MUST_NOT_COMPLETE"
    const done = "E2E_BACKGROUND_SUBAGENT_CANCEL_OK"
    const ready = "E2E_BACKGROUND_SUBAGENT_READY_TO_CANCEL"
    const draft = "E2E_BACKGROUND_SUBAGENT_CANCEL_FEEDBACK"
    const roster = ["# Background Subagents", "subagent_", "cancelled"]
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: parent,
            name: "use_subagent",
            arguments: {
                agent_name: "e2e-background",
                task,
                context: "Remain active until the user cancels this background subagent.",
                background: true,
                timeout: 60,
            },
        },
        {
            type: "tool",
            id: qna,
            name: "qna_respond",
            arguments: { response: ready },
            expectedToolResults: [
                {
                    callId: parent,
                    contentIncludes: [
                        "Started background subagent job: subagent_",
                        "Its final result will be available only in a later model request.",
                    ],
                },
            ],
        },
        {
            type: "tool",
            id: continued,
            name: "attempt_completion",
            arguments: { result: done },
            expectedRequestIncludes: [draft, ...roster],
            expectedRequestExcludes: ["## Background Subagent Results"],
        },
    )
    server.enqueueResponses(RESPONSES, {
        type: "tool",
        id: interrupted,
        name: "attempt_completion",
        arguments: { result: late },
        holdUntilReleased: interrupted,
    })

    const taskId = await startTask(fixtures, "Start a background subagent and wait for its row-specific cancellation.")
    await approve(sidebar)
    await expect(sidebar.getByText(ready, { exact: true })).toBeVisible({ timeout: 60_000 })
    const card = subagentCardByTask(sidebar, task)
    await expect(card).toBeVisible()
    const cancel = card.getByTestId("subagent-item-header").getByRole("button", { name: "Cancel", exact: true })
    await expect(cancel).toBeVisible({ timeout: 30_000 })
    await expect
        .poll(() => server.getMockConsumptions(RESPONSES).map((entry) => entry.toolCallId), { timeout: 60_000 })
        .toEqual([interrupted])
    const pending = server.getMockConsumptions(RESPONSES)[0]
    assertInFlight(pending)
    await cancel.click()
    await expect(sidebar.getByText("Cancelled", { exact: true }).last()).toBeVisible({ timeout: 30_000 })
    await showSubagentOutput(card, 30_000)
    await expect(card.getByText("Subagent run cancelled.", { exact: true })).toBeVisible()
    await expect.poll(() => pending.abortedAtMs).toBeDefined()
    assertAborted(pending)
    server.releaseResponseGate(interrupted)

    const input = sidebar.getByTestId("chat-input")
    await input.fill(draft)
    await input.press("Enter")
    await expectComposerText(input, "")
    await expect(sidebar.getByText(done, { exact: false }).last()).toBeVisible({ timeout: 60_000 })
    await expect(sidebar.getByText(late, { exact: false })).toHaveCount(0)
    const request = JSON.stringify(server.getMockConsumptions(CHAT)[2].requestBody)
    for (const marker of roster) expect(request).toContain(marker)
    expect(request).not.toContain("## Background Subagent Results")
    await finishTask(fixtures, taskId, { chat: [parent, qna, continued], aborted: [interrupted], responses: [interrupted] })
}
