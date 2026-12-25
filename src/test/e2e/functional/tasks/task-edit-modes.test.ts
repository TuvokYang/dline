import { readFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { type FolderHost, folderE2e } from "@e2e/utils/folder-host"
import { e2e } from "@e2e/utils/helpers"
import { sendTask, setAutoApproveAction } from "@e2e/utils/task-tool-fixture"
import { expect, type Frame, type Page } from "@playwright/test"

/** Every editor tab, including the diff editor a foreground edit opens. */
const editorTabs = (page: Page) => page.locator(".tabs-container .tab")

async function openFeatureSettings(page: Page, sidebar: Frame): Promise<void> {
    const settingsHeading = sidebar.getByRole("heading", { name: "Model Configuration" })
    const composer = sidebar.getByRole("textbox", { name: "Message input" })
    // The first click can land before the webview attaches, which leaves the Welcome view.
    await expect(async () => {
        if (await composer.isVisible()) {
            await page.getByRole("button", { name: "Settings", exact: true }).click()
        }
        await expect(settingsHeading).toBeVisible({ timeout: 5_000 })
    }).toPass()
    await sidebar.getByTestId("tab-features").click()
    await expect(sidebar.getByRole("heading", { name: "Feature Settings" })).toBeVisible()
}

/** Flip the same toggle a user flips, and prove it took effect before running a task. */
async function setBackgroundEdit(page: Page, sidebar: Frame, enabled: boolean): Promise<void> {
    await openFeatureSettings(page, sidebar)
    const toggle = sidebar.getByRole("switch", { name: "Background Edit" })
    await expect(toggle).toBeVisible()
    if ((await toggle.getAttribute("aria-checked")) !== String(enabled)) {
        await toggle.click()
    }
    await expect(toggle).toHaveAttribute("aria-checked", String(enabled))
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeVisible()
}

async function runEditScenario(
    folderHost: FolderHost,
    server: ClineApiServerMock,
    options: { fileName: string; marker: string; background: boolean },
): Promise<void> {
    const { page, sidebar, workspaceDir } = folderHost
    const { fileName, marker, background } = options
    const relativePath = fileName
    const absolutePath = path.join(workspaceDir, relativePath)
    const callId = `call_write_${background ? "background" : "foreground"}`
    const completion = `${marker}_DONE`

    await setBackgroundEdit(page, sidebar, background)
    await setAutoApproveAction(sidebar, "Edit project files", true)
    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: callId,
            name: "write_to_file",
            arguments: { path: relativePath, content: `${marker}\n` },
            requireCompleteToolPairing: true,
        },
        {
            type: "tool",
            id: `${callId}_completion`,
            name: "attempt_completion",
            arguments: { result: completion },
            expectedToolResults: [{ callId, contentIncludes: "successfully saved" }],
            requireCompleteToolPairing: true,
        },
    )

    await sendTask(sidebar, `Write the ${background ? "background" : "foreground"} edit marker.`)
    const fileTab = editorTabs(page).filter({ hasText: fileName })

    if (background) {
        // A background write must never claim an editor tab; the diff view waits for a save.
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
        await expect(fileTab).toHaveCount(0)
    } else {
        // The foreground write opens the diff and holds it while diagnostics settle.
        await expect.poll(async () => await fileTab.count()).toBeGreaterThan(0)
        await expect(sidebar.getByText(completion, { exact: false }).last()).toBeVisible()
    }

    await expect.poll(() => readFile(absolutePath, "utf8")).toContain(marker)
}

folderE2e("Edit - the default foreground mode opens the VS Code diff before the write lands", async ({ folderHost, server }) => {
    e2e.setTimeout(180_000)
    await runEditScenario(folderHost, server, {
        fileName: "e2e-foreground-edit.txt",
        marker: "E2E_FOREGROUND_EDIT",
        background: false,
    })
})

folderE2e("Edit - background mode writes the same file without opening an editor", async ({ folderHost, server }) => {
    e2e.setTimeout(180_000)
    await runEditScenario(folderHost, server, {
        fileName: "e2e-background-edit.txt",
        marker: "E2E_BACKGROUND_EDIT",
        background: true,
    })
})
