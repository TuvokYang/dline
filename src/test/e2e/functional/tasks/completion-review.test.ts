import { writeFile } from "node:fs/promises"
import path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { folderE2e } from "@e2e/utils/folder-host"
import { sendTask, setAutoApproveAction } from "@e2e/utils/task-tool-fixture"
import { expect, type Frame } from "@playwright/test"

function enqueueCompletion(server: ClineApiServerMock, phase: string, file: string, content: string) {
    const writeId = `call_review_write_${phase}`
    server.enqueueOpenAiResponses(
        { type: "tool", id: writeId, name: "write_to_file", arguments: { path: file, content: `${content}\n` } },
        {
            type: "tool",
            id: `call_review_complete_${phase}`,
            name: "attempt_completion",
            arguments: { result: `Review checkpoint ${phase} is ready.` },
            expectedToolResults: [{ callId: writeId, contentIncludes: "successfully saved" }],
        },
    )
}

async function completeReviewSegment(sidebar: Frame, phase: string) {
    await sendTask(sidebar, `Make the ${phase} checkpoint change.`)
    await expect(sidebar.getByText(`Review checkpoint ${phase} is ready.`, { exact: true })).toBeVisible()
    await expect(sidebar.getByRole("contentinfo").getByText("Start New Task", { exact: true })).toBeVisible()
}

folderE2e("Completion review annotates the selected snapshot in the VS Code diff", async ({ folderHost, server }) => {
    folderE2e.setTimeout(120_000)
    const { page, sidebar, workspaceDir } = folderHost
    const firstFile = "review-earlier.txt"
    const selectedFile = "review #second.txt"
    const selectedPath = path.join(workspaceDir, selectedFile)
    const selectedSnapshot = "SECOND_COMPLETION_SNAPSHOT"
    const laterEdit = "LATER_WORKTREE_EDIT"
    const annotation = "This line belongs to the second completion snapshot."

    await setAutoApproveAction(sidebar, "Edit project files", true)
    server.resetOpenAiMock()
    const explainButtons = sidebar.getByRole("button", { name: /\bExplain Changes$/ })

    enqueueCompletion(server, "first", firstFile, "FIRST_COMPLETION_SNAPSHOT")
    await completeReviewSegment(sidebar, "first")
    await expect(explainButtons).toHaveCount(1)

    const unrelatedFile = "outside-this-task.txt"
    await writeFile(path.join(workspaceDir, unrelatedFile), "UNRELATED_WORKSPACE_CHANGE\n", "utf8")
    enqueueCompletion(server, "second", selectedFile, selectedSnapshot)
    await completeReviewSegment(sidebar, "second")
    await expect(explainButtons).toHaveCount(2)
    await writeFile(selectedPath, `${laterEdit}\n`, "utf8")

    server.enqueueOpenAiResponses({ type: "message", text: "No inline comment." })
    await explainButtons.last().click()
    await expect(page.getByText(/^Failed to explain changes: No inline explanations/)).toBeVisible()
    await expect(explainButtons).toHaveCount(2)
    await expect(explainButtons.last()).toBeEnabled()

    server.enqueueOpenAiResponses({ type: "message", text: `@@@ FILE: ${selectedFile}\n@@@ LINE: 0\n${annotation}\n@@@` })
    await explainButtons.last().click()
    await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(6)

    const requests = server.getMockConsumptions("openai-compatible-chat")
    expect(requests.every(({ contractError }) => contractError === undefined)).toBe(true)
    const { messages } = requests[5].requestBody as { messages: Array<{ role: string; content: unknown }> }
    const prompt = messages.findLast(({ role }) => role === "user")?.content
    expect(prompt).toEqual(expect.any(String))
    const diff = (prompt as string).split("## Diff content\n")[1]
    expect(diff).toBeDefined()
    expect(diff?.match(/^=== File: .+ ===$/gm)).toEqual([expect.stringContaining(selectedFile)])
    expect(diff).toContain(`0: ${selectedSnapshot}`)
    expect(diff).not.toContain(laterEdit)
    expect(diff).not.toContain(unrelatedFile)

    const editor = page.locator(".editor-instance").filter({ has: page.getByText(annotation, { exact: true }) })
    await expect(editor.getByText(annotation, { exact: true })).toBeVisible()
    await expect(editor.getByText(selectedSnapshot, { exact: true })).toBeVisible()
    await expect(editor.getByText(laterEdit, { exact: true })).toHaveCount(0)
    await expect(explainButtons.last()).toBeEnabled()
    await folderHost.expectNoNewDlineErrors([
        /\[error\] Error in explainChanges: "No inline explanations were returned for this completion"$/,
    ])
})
