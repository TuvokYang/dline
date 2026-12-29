import { closeCurrentTask, reopenTask, sendTask } from "@e2e/utils/compaction-fixture"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { readTaskUiMessages, snapshotTaskIds, waitForNewTaskId, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { expect } from "@playwright/test"

e2e("retains peer cards after reopen", async ({ helper, server, sidebar, page, dlineDocsDir, userDataDir }) => {
    await helper.signin(sidebar)
    const parent = "Delegate the invoice review"
    const peer = { task: "Check invoice totals", mode: "act", context: "Use the offline fixtures" }
    const before = await snapshotTaskIds(dlineDocsDir)
    const done = "PEER_CARD_DONE"
    // Both tasks can request the next completion first. Identify the parent by the actual tool result.
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        { type: "tool", id: "call_peer", name: "spawn_task", arguments: peer },
        { type: "tool", id: "call_done_a", name: "attempt_completion", arguments: { result: done } },
        { type: "tool", id: "call_done_b", name: "attempt_completion", arguments: { result: done } },
    )
    await sendTask(sidebar, parent)
    const approval = sidebar.getByTestId("pending-approval-card")
    await expect(approval).toContainText(peer.task)
    await expect(approval.getByTestId("new-task-mode")).toBeVisible()
    const parentId = await waitForNewTaskId(dlineDocsDir, before)
    const withParent = await snapshotTaskIds(dlineDocsDir)
    const footer = sidebar.getByRole("contentinfo")
    await footer
        .getByRole("button", { name: "Approve", exact: true })
        .and(footer.getByText("Approve", { exact: true }))
        .click()
    await expect(approval).toHaveCount(0)
    const childId = await waitForNewTaskId(dlineDocsDir, withParent)
    await expect.poll(() => server.openAiRequestCount, { timeout: 30_000 }).toBe(3)
    const calls = server.getMockConsumptions("openai-compatible-chat")
    for (const call of calls) expect(call.contractError).toBeUndefined()
    const results = calls.flatMap((call) => call.requestToolResults).filter((result) => result.callId === "call_peer")
    expect(results).toHaveLength(1)
    expect(results[0].content).toContain(childId)
    await expect(sidebar.getByText(done, { exact: true }).last()).toBeVisible()

    const header = sidebar.getByRole("button", { name: /^Independent task/ })
    const checkCard = async () => {
        await expect(header).toHaveCount(1)
        await expect(header).toHaveAttribute("aria-expanded", "false")
        await expect(header).toContainText(peer.task)
        await header.press("Enter")
        await expect(header).toHaveAttribute("aria-expanded", "true")
        await expect(sidebar.getByTestId("new-task-mode")).toContainText("ACT")
        await expect(sidebar.getByRole("button", { name: peer.context })).toBeVisible()
        await header.press("Space")
        await expect(header).toHaveAttribute("aria-expanded", "false")
        await expect(sidebar.getByTestId("new-task-mode")).not.toBeVisible()
    }
    await checkCard()
    await closeCurrentTask(sidebar)
    await waitForTaskRelease(dlineDocsDir, parentId)
    const stored = (await readTaskUiMessages(dlineDocsDir, parentId)).filter((row) => row.ask === "spawn_task")
    expect(stored).toHaveLength(1)
    expect(JSON.parse(stored[0].text!)).toMatchObject(peer)
    await reopenTask(page, sidebar, parent)
    await checkCard()
    await expect(approval).toHaveCount(0)
    expect(server.openAiRequestCount).toBe(3)
    await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
})
