import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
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
const TASK = "Save a preview with an HTML source file."

function previewEditor(page: Page) {
    return page
        .locator('iframe.webview[src^="vscode-webview://"]:not([src*="purpose=webviewView"]):visible')
        .contentFrame()
        .frameLocator("iframe#active-frame")
}

folderE2e("restores the saved preview and working copy without running", async ({ folderHost, helper, server }) => {
    folderE2e.setTimeout(180_000)
    const { page, sidebar, workspaceDir } = folderHost
    await page.bringToFront()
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
            arguments: { result: "Saved the preview revision." },
        },
    )
    const taskIds = await snapshotTaskIds(folderHost.dlineDocsDir)
    await sendTask(sidebar, TASK)
    const taskId = await waitForNewTaskId(folderHost.dlineDocsDir, taskIds)
    const open = sidebar.getByTestId("preview-card").getByRole("button", { name: "Open preview in editor", exact: true })
    const completion = sidebar.getByText("Saved the preview revision.")
    await expect(completion).toBeVisible()
    await completion.hover()
    await page.mouse.wheel(0, -240)
    await expect(open).toBeInViewport({ ratio: 1 })
    await expect(open).toBeEnabled()
    await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
    const inline = sidebar.getByTestId("preview-card").frameLocator("iframe")
    await expect(inline.locator("#host-api")).toHaveText("undefined")
    await expect(inline.getByRole("heading", { name: "First version" })).toHaveCSS("color", "rgb(18, 52, 86)")
    const chatNote = inline.getByRole("textbox", { name: "Note" })
    await chatNote.fill("In chat")
    await expect(chatNote).toHaveValue("In chat")
    await inline.getByRole("button", { name: "Update" }).click()
    await expect(inline.locator("output")).toHaveText("In chat")
    await expect(page.getByRole("tab", { name: new RegExp(TITLE) })).toHaveCount(0)
    await expect(open).toBeInViewport()
    await open.click()

    const editor = previewEditor(page)
    const tab = page.getByRole("tab", { name: new RegExp(TITLE) })
    const source = editor.getByRole("textbox", { name: "Source" })
    const save = editor.getByRole("button", { name: "Save selected file" })
    const publish = editor.getByRole("button", { name: "Create a new preview version" })
    await expect(save).toHaveText("Save")
    await expect(tab).toHaveCount(1)
    await expect(editor.frameLocator("#preview iframe").getByRole("heading", { name: "First version" })).toBeVisible()
    const bottomGap = await editor
        .locator("#preview iframe")
        .evaluate((node) => innerHeight - node.getBoundingClientRect().bottom)
    expect(Math.abs(bottomGap)).toBeLessThanOrEqual(12)
    await editor.getByRole("button", { name: "Stop", exact: true }).click()
    await expect(editor.getByRole("button", { name: "Run", exact: true })).toBeEnabled()
    await editor.getByRole("button", { name: "Source", exact: true }).press("Enter")
    await expect(source).toHaveValue(FIRST)
    await expect(editor.getByRole("button", { name: /workspace|original project|project reference/i })).toHaveCount(0)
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

    // Exercise the full Webview and HostBridge route, substituting only the OS modal in this test process.
    const destination = path.join(folderHost.dlineDir, "exported.html")
    await folderHost.app.evaluate(({ dialog }, filePath) => {
        const original = dialog.showSaveDialog
        Reflect.set(dialog, "restorePreviewPicker", () => {
            dialog.showSaveDialog = original
            Reflect.deleteProperty(dialog, "restorePreviewPicker")
            Reflect.deleteProperty(dialog, "previewDefault")
        })
        dialog.showSaveDialog = async (...args) => {
            const options = args.at(-1)
            if (options && "defaultPath" in options) Reflect.set(dialog, "previewDefault", options.defaultPath)
            return { canceled: false, filePath }
        }
    }, destination)
    try {
        await expect(save).toBeEnabled()
        await source.fill(SECOND)
        await save.click()
        await expect(editor.getByRole("status")).toContainText(destination, { ignoreCase: process.platform === "win32" })
        const suggested = await folderHost.app.evaluate(({ dialog }) => Reflect.get(dialog, "previewDefault"))
        expect(path.relative(workspaceDir, suggested)).toBe("index.html")
        expect(await readFile(destination, "utf8")).toBe(SECOND)
        await expect(editor.getByRole("combobox", { name: "Version" }).getByRole("option")).toHaveCount(1)
    } finally {
        await folderHost.app.evaluate(({ dialog }) => Reflect.get(dialog, "restorePreviewPicker")())
    }
    await publish.click()
    await expect(editor.getByRole("combobox", { name: "Version" }).getByRole("option")).toHaveCount(2)
    await expect(source).toHaveValue(SECOND)
    await source.fill(DRAFT)
    await open.click()
    await expect(tab).toHaveCount(1)
    await expect(source).toHaveValue(FIRST)
    await expect(source).not.toBeEditable()
    await expect(publish).toBeDisabled()
    await expect(save).toBeEnabled()
    const workingCopy = editor.getByRole("button", { name: "Open draft" })
    await expect(workingCopy).toHaveText("Draft")
    await workingCopy.click()
    await expect(source).toHaveValue(DRAFT)

    await tab.click({ button: "middle" })
    await expect(tab).toHaveCount(0)
    await expect(sidebar.getByText("Saved the preview revision.")).toBeVisible()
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
    const openRestored = restored.getByTestId("preview-card").getByRole("button", { name: "Open preview in editor", exact: true })
    await restored.getByText("Saved the preview revision.").hover()
    await page.mouse.wheel(0, -240)
    await expect(openRestored).toBeInViewport()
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

e2e("publishes SVG in chat and opens its editor only on request, even when folded", async ({ helper, server, sidebar, page }) => {
    await page.bringToFront()
    await helper.signin(sidebar)
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: "call_preview_svg",
            name: "preview",
            arguments: { content: '<svg viewBox="0 0 100 80"><circle cx="50" cy="40" r="20"/></svg>', run: true },
        },
        { type: "tool", id: "call_done", name: "attempt_completion", arguments: { result: "SVG published." } },
    )
    await sendTask(sidebar, "Show an SVG preview.")
    const card = sidebar.getByTestId("preview-card")
    const tab = page.getByRole("tab", { name: /preview\.svg/ })
    await expect(card.getByRole("img")).toBeVisible()
    await expect(sidebar.getByText("SVG published.", { exact: true })).toBeVisible()
    await expect(sidebar.getByText("Approve", { exact: true })).toHaveCount(0)
    await expect(tab).toHaveCount(0)
    await expect(card.getByRole("link")).toHaveCount(0)
    const open = card.getByRole("button", { name: "Open preview in editor" })
    await open.click()
    const editor = previewEditor(page)
    await expect(editor.getByRole("img")).toBeVisible()
    const version = await editor.getByRole("combobox", { name: "Version" }).inputValue()
    await tab.click({ button: "middle" })
    await expect(tab).toHaveCount(0)
    await card.getByTestId("preview-header").click()
    await expect(card.getByRole("img")).toBeHidden()
    await open.click()
    await expect(editor.getByRole("combobox", { name: "Version" })).toHaveValue(version)
    await expect(editor.getByRole("img")).toBeVisible()
})
