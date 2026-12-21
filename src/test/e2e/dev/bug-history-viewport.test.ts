import { mkdir } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { seedLegacyTaskHistory } from "@e2e/utils/task-history-store"
import { readTaskUiMessages } from "@e2e/utils/task-instance-store"
import { expect } from "@playwright/test"
import type { UiMessage } from "@shared/ExtensionMessage"
import { openUiMessageRows, UI_MESSAGE_WRITER } from "@/core/storage/messages/openUiMessageRows"

/** Background usage rows count toward paging, but are not chat content, even in Standard mode. */
function transcript(task: string, ts: number, hidden: number): UiMessage[] {
    const messages: UiMessage[] = [{ type: "say", say: "task", text: task, ts }]
    const add = (say: UiMessage["say"], text: string) => messages.push({ type: "say", say, text, ts: ts + messages.length })
    for (let index = 0; index < 450; index++) add("text", `${task}_earlier_${index}`)
    add("user_feedback", `${task}_question`)
    add("text", `${task}_answer`)
    for (let index = 0; index < hidden; index++) add("subagent_usage", '{"tokensIn":5,"tokensOut":2}')
    add("text", `${task}_tail`)
    return messages
}

e2e("History fills on open", async ({ dlineDocsDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
    const base = Date.now() - 10_000
    const tasks = ["HISTORY_SPARSE", "HISTORY_NORMAL"].map((task, index) => ({
        id: String(base + 1000 * index),
        task,
        ts: base + 1000 * index,
        cwdOnTaskInitialization: workspaceDir,
        tokensIn: 0,
        tokensOut: 0,
        totalCost: 0,
    }))
    await seedLegacyTaskHistory(dlineDocsDir, tasks)
    for (const { id, task, ts } of tasks) {
        const root = path.join(dlineDocsDir, "tasks", id)
        await mkdir(root, { recursive: true })
        const messages = transcript(task, ts, task === "HISTORY_SPARSE" ? 399 : 0)
        const store = await openUiMessageRows(root, UI_MESSAGE_WRITER)
        try {
            await store.insert(messages.map((message, ordinal) => ({ ordinal, ts: message.ts, message })))
        } finally {
            await store.close()
        }
        expect(await readTaskUiMessages(dlineDocsDir, id)).toHaveLength(messages.length)
    }

    const app = await openVSCode(workspaceDir)
    try {
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)
        const scroller = sidebar.locator('[data-virtuoso-scroller="true"]')
        const close = sidebar.getByRole("button", { name: "Close Task", exact: true })
        for (const { task } of tasks) {
            await page.getByRole("button", { name: "History", exact: true }).click()
            await sidebar.locator(".history-item").filter({ hasText: task }).click()
            await expect(close).toBeVisible()
            const row = (name: string) => scroller.getByText(`${task}_${name}`, { exact: true })
            await expect(row("tail")).toBeInViewport()
            // No scrolling, resizing or disclosure click is allowed to bootstrap history.
            await expect(row("answer")).toBeInViewport()
            await expect(row("question")).toBeInViewport()
            await expect(row("tail")).toBeInViewport()
            await expect.poll(() => scroller.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeGreaterThan(0)
            await expect(scroller.getByTestId("activity-fold-header")).toHaveCount(0)
            await expect(scroller.getByText(/earlier_0$/)).toHaveCount(0)
            await scroller.hover()
            await expect
                .poll(async () => {
                    await page.mouse.wheel(0, -100_000)
                    return (await row("earlier_0").isVisible()) && (await scroller.evaluate((el) => el.scrollTop <= 1))
                })
                .toBe(true)
            await expect(row("earlier_0")).toBeInViewport()
            await close.click()
            await expect(close).toHaveCount(0)
        }
        expect(server.openAiRequestCount).toBe(0)
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    } finally {
        await closeElectronHost(app)
    }
})
