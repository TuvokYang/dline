import { readdir } from "node:fs/promises"
import { folderE2e } from "@e2e/utils/folder-host"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { snapshotTaskIds, waitForNewTaskId, waitForTaskRelease } from "@e2e/utils/task-instance-store"
import { sendTask } from "@e2e/utils/task-tool-fixture"
import { expect, type Page } from "@playwright/test"

const TITLE = "Preview fixture"
const FIRST = `<link rel="stylesheet" href="theme.css"><h2>First version</h2>
<label>Note <input id="note"></label><button id="update">Update</button><output id="value"></output>
<p id="host-api"></p><script src="ui.js"></script>`
const INTERACTION = `document.querySelector('#host-api').textContent = typeof acquireVsCodeApi;
window.parent.postMessage({ kind: 'document', epoch: 999, title: 'Unexpected title' }, '*');
document.querySelector('#update').addEventListener('click', () => {
    document.querySelector('#value').textContent = document.querySelector('#note').value;
});`
const SECOND = "<h2>Second version</h2>"
const DRAFT = "<h2>未提交的修改</h2>"
const TASK = "Save a UI preview with an HTML source file."

function previewEditor(page: Page) {
    return page
        .locator('iframe.webview[src^="vscode-webview://"]:not([src*="purpose=webviewView"]):visible')
        .contentFrame()
        .frameLocator("iframe#active-frame")
}

folderE2e("restores the saved UI preview and working copy without running", async ({ folderHost, helper, server }) => {
    folderE2e.setTimeout(180_000)
    const { page, sidebar, workspaceDir } = folderHost
    const workspaceEntries = (await readdir(workspaceDir)).sort()
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: "call_preview_create",
            name: "preview",
            arguments: {
                change: JSON.stringify({
                    kind: "create",
                    title: TITLE,
                    framework: "html",
                    files: [
                        { path: "index.html", content: FIRST },
                        { path: "theme.css", content: "h2 { color: rgb(18, 52, 86); }" },
                        { path: "ui.js", content: INTERACTION },
                    ],
                }),
            },
        },
        {
            type: "tool",
            id: "call_preview_done",
            name: "attempt_completion",
            arguments: { result: "Saved the UI preview revision." },
        },
    )
    const taskIds = await snapshotTaskIds(folderHost.dlineDocsDir)
    await sendTask(sidebar, TASK)
    const taskId = await waitForNewTaskId(folderHost.dlineDocsDir, taskIds)
    const open = sidebar.getByTestId("ui-preview-card").getByRole("button", { name: "Preview", exact: true })
    await expect(open).toBeEnabled()
    await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
    await open.click()

    const editor = previewEditor(page)
    const tab = page.getByRole("tab", { name: new RegExp(TITLE) })
    const source = editor.getByRole("textbox", { name: "Source" })
    const save = editor.getByRole("button", { name: "Save new version" })
    await expect(save).toHaveText("Save")
    await expect(tab).toHaveCount(1)
    await expect(source).toHaveValue(FIRST)
    await expect(editor.getByRole("button", { name: /workspace|original project|project reference/i })).toHaveCount(0)
    await expect(editor.getByRole("heading", { name: "First version" })).toHaveCount(0)
    await editor.getByRole("button", { name: "Preview", exact: true }).press("Enter")
    const viewport = editor.getByRole("region", { name: "Preview", exact: true })
    const layoutWidth = await editor.getByRole("main").evaluate((main) => main.clientWidth)
    expect(layoutWidth).toBeGreaterThan(390)
    await expect(viewport).toHaveCSS("width", `${layoutWidth}px`)
    await editor.getByRole("button", { name: "Mobile", exact: true }).press("Enter")
    await expect(viewport).toHaveCSS("width", "390px")
    await editor.getByRole("button", { name: "Desktop", exact: true }).press("Enter")
    await expect(viewport).toHaveCSS("width", `${layoutWidth}px`)
    await editor.getByRole("button", { name: "Split" }).click()
    await expect(viewport.locator("iframe")).toHaveCount(0)
    const run = editor.getByRole("button", { name: "Run", exact: true })
    await expect(run).toBeEnabled()
    await expect(run.locator('svg[data-glyph="play"]')).toBeVisible()
    await expect(run.locator('svg[data-glyph="stop"]')).toBeHidden()
    await run.press("Enter")
    const preview = viewport.frameLocator("iframe")
    await expect(preview.getByRole("heading", { name: "First version" })).toHaveCSS("color", "rgb(18, 52, 86)")
    await expect(preview.locator("#host-api")).toHaveText("undefined")
    await expect(editor.getByRole("heading", { name: TITLE })).toBeVisible()
    const note = preview.getByRole("textbox", { name: "Note" })
    await note.fill("一条笔记")
    await expect(note).toHaveValue("一条笔记")
    await preview.getByRole("button", { name: "Update" }).press("Enter")
    await expect(preview.locator("output")).toHaveText("一条笔记")
    const stop = editor.getByRole("button", { name: "Stop", exact: true })
    await expect(stop.locator('svg[data-glyph="stop"]')).toBeVisible()
    await stop.press("Enter")
    await expect(viewport.locator("iframe")).toHaveCount(0)

    await source.fill(SECOND)
    await save.click()
    await expect(editor.getByRole("combobox", { name: "Version" }).getByRole("option")).toHaveCount(2)
    await expect(source).toHaveValue(SECOND)
    await source.fill(DRAFT)
    await open.click()
    await expect(tab).toHaveCount(1)
    await expect(source).toHaveValue(FIRST)
    await expect(source).not.toBeEditable()
    await expect(save).toBeDisabled()
    const workingCopy = editor.getByRole("button", { name: "Open draft" })
    await expect(workingCopy).toHaveText("Draft")
    await workingCopy.click()
    await expect(source).toHaveValue(DRAFT)

    await tab.click({ button: "middle" })
    await expect(tab).toHaveCount(0)
    await expect(sidebar.getByText("Saved the UI preview revision.")).toBeVisible()
    await open.click()
    await expect(source).toHaveValue(FIRST)
    await expect(workingCopy).toBeEnabled()
    await workingCopy.press("Enter")
    await expect(source).toHaveValue(DRAFT)
    await expect(editor.getByRole("button", { name: "Run", exact: true })).toBeEnabled()
    await expect(viewport.locator("iframe")).toHaveCount(0)

    const versions = editor.getByRole("combobox", { name: "Version" })
    const themeBody = editor.locator("body")
    await expect(themeBody).toHaveAttribute("data-vscode-theme-kind", "vscode-dark")
    const darkBackground = await versions.evaluate((node) => getComputedStyle(node).backgroundColor)
    await E2ETestHelper.runCommandPalette(page, "Preferences: Color Theme")
    await page
        .locator(".quick-input-widget:visible")
        .getByRole("option", { name: /^(?:Default )?Light Modern\b/ })
        .click()
    await expect(themeBody).toHaveAttribute("data-vscode-theme-kind", "vscode-light")
    await expect(versions).not.toHaveCSS("background-color", darkBackground)
    await expect(source).toHaveValue(DRAFT)

    const selected = await versions.inputValue()
    const requests = server.openAiRequestCount
    const continueVersion = editor.getByRole("button", { name: "Reference version in chat draft" })
    await continueVersion.press("Enter")
    await expect(editor.getByRole("status")).toHaveText("Version reference added to the chat draft.")
    const composer = sidebar.getByTestId("chat-input")
    await expect(composer).toContainText(`version_id: ${selected}`)
    await expect(composer).not.toContainText(DRAFT)
    expect(server.openAiRequestCount).toBe(requests)

    await run.press("Enter")
    await expect(preview.getByRole("heading", { name: "Second version" })).toBeVisible()
    await sidebar.getByRole("button", { name: "Close Task", exact: true }).click()
    await expect(open).toHaveCount(0)
    await continueVersion.press("Enter")
    await expect(editor.getByRole("status")).toContainText("Preview request could not be completed")
    await expect(composer).not.toContainText(`version_id: ${selected}`)
    expect(server.openAiRequestCount).toBe(requests)
    await tab.click({ button: "middle" })
    await expect(tab).toHaveCount(0)
    await waitForTaskRelease(folderHost.dlineDocsDir, taskId)

    await E2ETestHelper.runCommandPalette(page, "Developer: Reload Window")
    await expect.poll(() => sidebar.isDetached()).toBe(true)
    helper.clearCachedFrame()
    await E2ETestHelper.openClineSidebar(page, { restoring: true })
    const restored = await helper.getSidebar(page)
    folderHost.sidebar = restored
    await restored.getByText(TASK, { exact: true }).last().click()
    const openRestored = restored.getByTestId("ui-preview-card").getByRole("button", { name: "Preview", exact: true })
    await openRestored.click()
    const reopened = previewEditor(page)
    const restoredSource = reopened.getByRole("textbox", { name: "Source" })
    const restoredDraft = reopened.getByRole("button", { name: "Open draft" })
    await expect(restoredSource).toHaveValue(FIRST)
    await expect(restoredSource).not.toBeEditable()
    await expect(restoredDraft).toBeHidden()
    await expect(reopened.locator("#preview iframe")).toHaveCount(0)
    expect(server.openAiRequestCount).toBe(requests)

    // The history display is read-only until an explicit action activates the task again.
    const resumed = "Resumed the preview task."
    server.enqueueOpenAiResponses({ type: "tool", name: "attempt_completion", arguments: { result: resumed } })
    await sendTask(restored, "Resume the preview task.")
    await expect(restored.getByText(resumed, { exact: true })).toBeVisible()
    const resumedRequests = server.openAiRequestCount
    await openRestored.click()
    await expect(restoredDraft).toBeEnabled()
    await restoredDraft.press("Enter")
    await expect(reopened.getByRole("combobox", { name: "Version" })).toHaveValue(selected)
    await expect(restoredSource).toHaveValue(DRAFT)
    await expect(restoredSource).toBeEditable()
    await expect(reopened.getByRole("button", { name: "Run", exact: true })).toBeEnabled()
    await expect(reopened.locator("#preview iframe")).toHaveCount(0)
    expect(server.openAiRequestCount).toBe(resumedRequests)
    expect((await readdir(workspaceDir)).sort()).toEqual(workspaceEntries)
})

e2e("runs the model's HTML preview only after approval", async ({ helper, server, sidebar, page }) => {
    await helper.signin(sidebar)
    server.resetOpenAiMock()
    const denied = "Denied preview fixture"
    const allowed = "Approved preview fixture"
    const request = (id: string, title: string) => ({
        type: "tool" as const,
        id,
        name: "preview",
        arguments: {
            run: true,
            change: JSON.stringify({
                kind: "create",
                title,
                framework: "html",
                files: [
                    {
                        path: "index.html",
                        content:
                            '<p id="result">Not started</p><script>document.querySelector("#result").textContent = "Started"</script>',
                    },
                ],
            }),
        },
    })
    server.enqueueOpenAiResponses(request("call_denied_preview", denied), request("call_approved_preview", allowed), {
        type: "tool",
        id: "call_preview_run_done",
        name: "attempt_completion",
        arguments: { result: "Preview approval checked." },
    })
    await sendTask(sidebar, "Request running a preview.")
    const approve = sidebar.getByText("Approve", { exact: true })
    const deniedTab = page.getByRole("tab", { name: denied })
    const allowedTab = page.getByRole("tab", { name: allowed })
    await expect(approve).toBeVisible()
    await expect(deniedTab).toHaveCount(0)
    await sidebar.getByText("Reject", { exact: true }).click()
    await expect.poll(() => server.openAiRequestCount).toBeGreaterThan(1)
    await expect(approve).toBeVisible()
    await expect(deniedTab).toHaveCount(0)
    await expect(allowedTab).toHaveCount(0)
    await approve.click()
    await expect(allowedTab).toBeVisible()
    await expect(deniedTab).toHaveCount(0)
    const editor = previewEditor(page)
    await expect(editor.frameLocator("#preview iframe").locator("#result")).toHaveText("Started")
    await expect(sidebar.getByTestId("ui-preview-card")).toHaveCount(1)
})
