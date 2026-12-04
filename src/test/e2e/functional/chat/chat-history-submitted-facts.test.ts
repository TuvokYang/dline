import { mkdir, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { seedLegacyTaskHistory } from "@e2e/utils/task-history-store"
import { expect, type Frame, type Page } from "@playwright/test"
import type { HistoryItem } from "@shared/HistoryItem"

// History renders a user's row from the facts fixed when it was submitted, never
// by reading its text against today's command catalog (WS-041 AC-20). Both tasks
// below name `/explain-changes`, a command the current catalog knows; only the
// facts decide whether it is drawn as one. The first task also ran a command the
// catalog has since withdrawn, which must still read as the command it was.

interface SeededTask {
    readonly id: string
    readonly text: string
    readonly submittedInputs?: unknown
}

const FACTS_TASK: SeededTask = {
    id: "1791780000001",
    text: "/retired-workflow E2E_SUBMITTED_FACTS_MARKER then /explain-changes",
    submittedInputs: [
        {
            segments: [
                // Ran when submitted; the current catalog no longer has it.
                { text: "/retired-workflow", role: "command", active: true },
                { text: " E2E_SUBMITTED_FACTS_MARKER then ", role: "text", active: false },
                // Known to today's catalog, but it was content when submitted.
                { text: "/explain-changes", role: "command", active: false },
            ],
        },
    ],
}

const LEGACY_TASK: SeededTask = {
    id: "1791780000002",
    text: "/explain-changes E2E_LEGACY_ROW_MARKER @/src/index.ts",
}

function historyItem(task: SeededTask): HistoryItem {
    return {
        id: task.id,
        ts: Number(task.id),
        task: task.text,
        tokensIn: 10,
        tokensOut: 10,
        cacheWrites: 0,
        cacheReads: 0,
        totalCost: 0,
        size: 1,
        isFavorited: false,
    }
}

async function seedConversation(dlineDocsDir: string, task: SeededTask): Promise<void> {
    const taskDir = path.join(dlineDocsDir, "tasks", task.id)
    await mkdir(taskDir, { recursive: true })
    const apiHistory = [
        { role: "user", content: [{ type: "text", text: task.text }], ts: 1 },
        { role: "assistant", content: [{ type: "text", text: "E2E_SUBMITTED_FACTS_ANSWER" }], ts: 2 },
    ]
    const uiMessages = [
        {
            ts: Number(task.id),
            type: "say",
            say: "task",
            text: task.text,
            partial: false,
            ...(task.submittedInputs ? { submittedInputs: task.submittedInputs } : {}),
        },
        { ts: Number(task.id) + 1, type: "say", say: "text", text: "E2E_SUBMITTED_FACTS_ANSWER", conversationHistoryIndex: 1 },
    ]
    await Promise.all([
        writeFile(
            path.join(taskDir, "api_conversation_history.jsonl"),
            `${apiHistory.map((row) => JSON.stringify(row)).join("\n")}\n`,
            "utf8",
        ),
        writeFile(
            path.join(taskDir, "ui_messages.jsonl"),
            `${uiMessages.map((row) => JSON.stringify(row)).join("\n")}\n`,
            "utf8",
        ),
    ])
}

async function openHistoryTask(page: Page, sidebar: Frame, marker: string): Promise<void> {
    await page.getByRole("button", { name: "History", exact: true }).click()
    await E2ETestHelper.dismissWhatsNewModal(sidebar)
    const allTasks = sidebar.getByRole("button", { name: "All", exact: true })
    if (await allTasks.isVisible()) await allTasks.click()
    const task = sidebar.locator(".history-item").filter({ hasText: marker })
    await expect(task).toHaveCount(1, { timeout: 30_000 })
    await task.click()
    await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible({ timeout: 30_000 })
}

/** The task header's text, which holds the highlighted entities the row was rendered with. */
function taskHeaderText(sidebar: Frame, marker: string) {
    return sidebar.locator(".ph-no-capture").filter({ hasText: marker }).first()
}

e2e(
    "History first launch imports legacy completion and displays submitted facts",
    async ({ dlineDocsDir, helper, openVSCode, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        const completionMarker = "E2E_LEGACY_UNREVISIONED_COMPLETION"
        await seedLegacyTaskHistory(dlineDocsDir, [
            historyItem(FACTS_TASK),
            historyItem(LEGACY_TASK),
            {
                id: "e2e-legacy-unrevisioned-completion",
                ts: Date.now(),
                task: completionMarker,
                cwdOnTaskInitialization: workspaceDir,
                isCompleted: true,
            },
        ])
        await Promise.all([seedConversation(dlineDocsDir, FACTS_TASK), seedConversation(dlineDocsDir, LEGACY_TASK)])

        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)

            await e2e.step("ignore an imported completion boolean without a runtime revision", async () => {
                const preview = sidebar.locator(".history-preview-item").filter({ hasText: completionMarker })
                await expect(preview).toHaveCount(1, { timeout: 30_000 })
                await expect(preview.getByLabel("Completed")).toHaveCount(0)
            })

            await e2e.step("highlight only the command that ran at submission", async () => {
                const marker = "E2E_SUBMITTED_FACTS_MARKER"
                await openHistoryTask(page, sidebar, marker)
                const header = taskHeaderText(sidebar, marker)
                await expect(header).toBeVisible({ timeout: 30_000 })
                await expect(header).toContainText(FACTS_TASK.text)
                await expect(header.locator(".mention-context-highlight")).toHaveText(["/retired-workflow"])
            })

            const closeTask = sidebar.getByRole("button", { name: "Close Task", exact: true })
            await closeTask.click()
            await expect(closeTask).toHaveCount(0, { timeout: 30_000 })

            await e2e.step("display an older row without submitted facts as typed", async () => {
                const marker = "E2E_LEGACY_ROW_MARKER"
                await openHistoryTask(page, sidebar, marker)
                const header = taskHeaderText(sidebar, marker)
                await expect(header).toBeVisible({ timeout: 30_000 })
                await expect(header).toContainText(LEGACY_TASK.text)
                await expect(header.locator(".mention-context-highlight")).toHaveCount(0)
            })
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await app.close()
        }
    },
)
