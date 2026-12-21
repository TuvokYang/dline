import { readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { e2e } from "@e2e/utils/helpers"
import { sendTask } from "@e2e/utils/task-tool-fixture"
import { expect } from "@playwright/test"

const MARKER = "filesystem approval fixture\n"
const SOURCE = "original.txt"
const RENAMED = "renamed.txt"
const APPROVAL = { scope: "workspace", access: "write", is_safe: true, requires_approval: false } as const
const FLAGGED = { ...APPROVAL, is_safe: false } as const

e2e.use({ isolateOsHome: true })

async function readApprovals(dlineDir: string) {
    const settingsPath = path.join(dlineDir, "data", "settings", "settings.json")
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as {
        autoApprovalSettings?: { actions?: Record<string, boolean> }
    }
    const actions = settings.autoApprovalSettings?.actions
    return {
        changeProject: actions?.changeWorkspaceEntries === true,
        changeOutside: actions?.changeExternalEntries === true,
        deleteProject: actions?.deleteWorkspaceEntries === true,
        deleteOutside: actions?.deleteExternalEntries === true,
    }
}

e2e(
    "project file operation permission persists and does not auto-approve deletion",
    async ({ dlineDir, helper, server, sidebar, workspaceDir }) => {
        await helper.signin(sidebar)
        await writeFile(path.join(workspaceDir, SOURCE), MARKER)

        const open = sidebar.getByRole("button", { name: "Open auto-approve settings" })
        const close = sidebar.getByRole("button", { name: "Close auto-approve settings" })
        const writeGroup = sidebar.getByRole("group", { name: "Write operations", exact: true })
        const changeProject = writeGroup.getByRole("checkbox", {
            name: "Create, copy, move or rename project files",
            exact: true,
        })
        const changeAll = writeGroup.getByRole("checkbox", { name: "Create, copy, move or rename all files", exact: true })
        const deleteProject = writeGroup.getByRole("checkbox", { name: "Delete project files", exact: true })
        const deleteAll = writeGroup.getByRole("checkbox", { name: "Delete all files", exact: true })

        await e2e.step("save only the project file operation permission", async () => {
            await open.click()
            await expect(sidebar.getByRole("group", { name: /^(Read|Write|Command|Feature) operations$/ })).toHaveCount(4)
            await expect(changeProject).not.toBeChecked()
            await expect(changeAll).toHaveCount(0)
            await expect(deleteProject).not.toBeChecked()
            await expect(deleteAll).toHaveCount(0)
            await changeProject.click()
            await expect(changeAll).not.toBeChecked()
            await changeAll.click()
            await expect.poll(() => readApprovals(dlineDir)).toMatchObject({ changeProject: true, changeOutside: true })
            await changeProject.click()
            await expect(changeAll).toHaveCount(0)
            await expect.poll(() => readApprovals(dlineDir)).toMatchObject({ changeProject: false, changeOutside: false })
            await changeProject.click()
            await expect
                .poll(() => readApprovals(dlineDir))
                .toEqual({ changeProject: true, changeOutside: false, deleteProject: false, deleteOutside: false })
            await close.click()
            await open.click()
            await expect(changeProject).toBeChecked()
            await expect(changeAll).not.toBeChecked()
            await expect(deleteProject).not.toBeChecked()
            await expect(deleteAll).toHaveCount(0)
            await close.click()
        })

        await e2e.step("auto-approve the rename and wait for the user before deleting", async () => {
            server.resetOpenAiMock()
            server.enqueueOpenAiResponses(
                {
                    type: "tool",
                    id: "call_filesystem_rename",
                    name: "filesystem_operation",
                    arguments: { ...APPROVAL, operation: "move", path: SOURCE, destination_path: RENAMED },
                },
                {
                    type: "tool",
                    id: "call_filesystem_delete",
                    name: "filesystem_operation",
                    arguments: { ...FLAGGED, operation: "delete", path: RENAMED },
                    expectedToolResults: [{ callId: "call_filesystem_rename", contentIncludes: '"status":"completed"' }],
                },
                {
                    type: "tool",
                    id: "call_filesystem_completion",
                    name: "attempt_completion",
                    arguments: { result: "The renamed file was not deleted." },
                },
            )

            await sendTask(sidebar, "Rename the fixture in place, then ask before deleting it.")
            const cards = sidebar.getByTestId("filesystem-operation")
            const pending = cards.and(sidebar.locator('[data-status="pending"]'))
            await expect(pending).toContainText(RENAMED)
            await expect(pending.getByRole("button", { name: /model flagged/i })).toBeVisible()
            await expect(sidebar.getByText("Approve", { exact: true })).toBeVisible()
            await expect(cards.and(sidebar.locator('[data-status="completed"]'))).toContainText(RENAMED)
            await expect(readFile(path.join(workspaceDir, SOURCE), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
            await expect(readFile(path.join(workspaceDir, RENAMED), "utf8")).resolves.toBe(MARKER)

            await sidebar.getByText("Reject", { exact: true }).click()
            await expect(sidebar.getByText("The renamed file was not deleted.", { exact: true })).toBeVisible()
            await expect(readFile(path.join(workspaceDir, RENAMED), "utf8")).resolves.toBe(MARKER)
        })
    },
)

e2e("Auto-approve workspace overwrite and delete", async ({ app, dlineDir, helper, server, sidebar, workspaceDir }) => {
    await helper.signin(sidebar)
    const recycled = path.join(workspaceDir, "recycled.txt")
    const retained = "retained.txt"
    await writeFile(path.join(workspaceDir, retained), "keep on failure")
    // Intercept only the OS boundary of this test's isolated Electron process.
    const requests = await app.evaluateHandle(
        ({ shell }, { workspaceDir, target, recycled }) => {
            const paths: string[] = []
            const { relative } = process.getBuiltinModule("node:path")
            shell.trashItem = async (file: string) => {
                const name = relative(workspaceDir, file)
                paths.push(name)
                if (name !== target) throw new Error("Test trash unavailable")
                await process.getBuiltinModule("node:fs").promises.rename(file, recycled)
            }
            return paths
        },
        { workspaceDir, target: RENAMED, recycled },
    )
    await writeFile(path.join(workspaceDir, SOURCE), MARKER)
    await writeFile(path.join(workspaceDir, RENAMED), "replace this fixture")
    await sidebar.getByRole("button", { name: "Open auto-approve settings" }).click()
    const writes = sidebar.getByRole("group", { name: "Write operations", exact: true })
    await writes.getByRole("checkbox", { name: "Create, copy, move or rename project files", exact: true }).click()
    await writes.getByRole("checkbox", { name: "Delete project files", exact: true }).click()
    await expect
        .poll(() => readApprovals(dlineDir))
        .toEqual({ changeProject: true, changeOutside: false, deleteProject: true, deleteOutside: false })
    await sidebar.getByRole("button", { name: "Close auto-approve settings" }).click()

    server.resetOpenAiMock()
    server.enqueueOpenAiResponses(
        {
            type: "tool",
            id: "call_replace",
            name: "filesystem_operation",
            arguments: { ...FLAGGED, operation: "move", path: SOURCE, destination_path: RENAMED, overwrite: true },
        },
        {
            type: "tool",
            id: "call_cleanup",
            name: "filesystem_operation",
            arguments: { ...FLAGGED, operation: "delete", path: RENAMED, entry_type: "file" },
            expectedToolResults: [{ callId: "call_replace", contentIncludes: '"status":"completed"' }],
        },
        {
            type: "tool",
            id: "call_unavailable",
            name: "filesystem_operation",
            arguments: { ...FLAGGED, operation: "delete", path: retained, entry_type: "file" },
            expectedToolResults: [{ callId: "call_cleanup", contentIncludes: '"status":"completed"' }],
        },
        {
            type: "tool",
            name: "attempt_completion",
            arguments: { result: "Replacement and cleanup finished." },
            expectedToolResults: [{ callId: "call_unavailable", contentIncludes: '"code":"delete_failed"' }],
        },
    )
    await sendTask(sidebar, "Replace the destination, delete the result, then try deleting retained.txt.")
    await expect.poll(() => server.openAiRequestCount).toBeGreaterThanOrEqual(2)
    await expect.poll(() => readFile(recycled, "utf8").catch(() => undefined)).toBe(MARKER)
    await expect.poll(() => requests.jsonValue()).toEqual([RENAMED, retained])
    await expect(sidebar.getByText("Replacement and cleanup finished.", { exact: true })).toBeVisible()
    const calls = server.getMockConsumptions("openai-compatible-chat")
    expect(calls.map((call) => call.contractError)).toEqual([undefined, undefined, undefined, undefined])
    await expect(readFile(path.join(workspaceDir, retained), "utf8")).resolves.toBe("keep on failure")
    const failed = sidebar.locator('[data-testid="filesystem-operation"][data-status="failed"]')
    await expect(failed).toContainText(retained)
    await expect(failed.getByRole("button", { name: /model flagged/i })).toBeVisible()
    for (const file of [SOURCE, RENAMED]) {
        await expect(readFile(path.join(workspaceDir, file), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
    }
})
