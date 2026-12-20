import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { folderE2e } from "@e2e/utils/folder-host"
import { sendTask } from "@e2e/utils/task-tool-fixture"
import { expect, type Frame } from "@playwright/test"

const TASK = "Copy and remove the filesystem fixture, then check the boundary."
const FINISHED = "Filesystem checks finished."
const PERMISSION = { access: "write", scope: "workspace", is_safe: false, requires_approval: true } as const

function filesystemCards(sidebar: Frame, status: "pending" | "completed") {
    return sidebar.getByTestId("filesystem-operation").and(sidebar.locator(`[data-status="${status}"]`))
}

folderE2e("filesystem approval and result recovery", async ({ folderHost, server }) => {
    folderE2e.setTimeout(240_000)
    await folderHost.closeOpenTask()
    const { workspaceDir } = folderHost
    const external = await mkdtemp(path.join(os.tmpdir(), "dline-e2e-fs-outside-"))
    const base = "filesystem-operation-fixture"
    const source = path.join(base, "original")
    const copy = path.join(base, "copy")
    const link = path.join(base, "linked")
    const copiedFile = path.join(workspaceDir, copy, "note.txt")
    const sentinel = path.join(external, "sentinel.txt")
    const deniedTarget = path.join(external, "moved")
    try {
        await mkdir(path.join(workspaceDir, source), { recursive: true })
        await writeFile(path.join(workspaceDir, source, "note.txt"), "original content")
        await writeFile(sentinel, "keep outside")
        await symlink(external, path.join(workspaceDir, link), process.platform === "win32" ? "junction" : "dir")

        server.resetOpenAiMock()
        server.enqueueOpenAiResponses(
            {
                type: "tool",
                id: "call_fs_copy_directory",
                name: "filesystem_operation",
                arguments: { ...PERMISSION, operation: "copy", path: source, destination_path: copy, recursive: true },
            },
            {
                type: "tool",
                id: "call_fs_external_move",
                name: "filesystem_operation",
                arguments: { ...PERMISSION, operation: "move", path: copy, destination_path: deniedTarget },
                expectedToolResults: [{ callId: "call_fs_copy_directory", contentIncludes: '"status":"completed"' }],
            },
            {
                type: "tool",
                id: "call_fs_link_escape",
                name: "filesystem_operation",
                arguments: { ...PERMISSION, operation: "delete", path: path.join(link, "sentinel.txt") },
            },
            {
                type: "tool",
                id: "call_fs_delete_directory",
                name: "filesystem_operation",
                arguments: { ...PERMISSION, operation: "delete", path: copy, recursive: true },
                expectedToolResults: [{ callId: "call_fs_link_escape", contentIncludes: "[scope_widened]" }],
            },
            {
                type: "tool",
                name: "attempt_completion",
                arguments: { result: FINISHED },
                expectedToolResults: [{ callId: "call_fs_delete_directory", contentIncludes: '"status":"completed"' }],
            },
        )

        let sidebar = folderHost.sidebar
        const approve = () => sidebar.getByText("Approve", { exact: true })
        await sendTask(sidebar, TASK)
        await folderE2e.step("approve a recursive copy", async () => {
            const card = filesystemCards(sidebar, "pending").filter({ hasText: source })
            await expect(card).toContainText(copy)
            await expect(card).toContainText("Recursive: yes")
            await expect(card).toContainText("Overwrite: no")
            await expect(readFile(copiedFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
            await approve().click()
            await expect(filesystemCards(sidebar, "completed").filter({ hasText: source })).toContainText(copy)
            await expect(readFile(copiedFile, "utf8")).resolves.toBe("original content")
        })

        await folderE2e.step("decline the outside move and constrain approval to the declared workspace", async () => {
            const move = filesystemCards(sidebar, "pending").filter({ hasText: deniedTarget })
            await expect(move).toContainText("Outside workspace")
            await sidebar.getByText("Reject", { exact: true }).click()
            const escape = filesystemCards(sidebar, "pending").filter({ hasText: "sentinel.txt" })
            await expect(escape).toContainText("Workspace")
            await expect(readFile(copiedFile, "utf8")).resolves.toBe("original content")
            await expect(readFile(path.join(deniedTarget, "note.txt"), "utf8")).rejects.toMatchObject({ code: "ENOENT" })
            await approve().click()
            await expect(filesystemCards(sidebar, "pending").filter({ hasText: copy })).toBeVisible()
            await expect(readFile(sentinel, "utf8")).resolves.toBe("keep outside")
        })

        await folderE2e.step("delete the approved directory and reopen its saved results without replay", async () => {
            await approve().click()
            await expect(sidebar.getByText(FINISHED, { exact: true })).toBeVisible()
            await expect(readFile(copiedFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
            await expect(readFile(path.join(workspaceDir, source, "note.txt"), "utf8")).resolves.toBe("original content")
            await expect(filesystemCards(sidebar, "completed")).toHaveCount(2)
            const priorRequests = server.openAiRequestCount
            await folderHost.closeOpenTask()
            await folderHost.restart()
            sidebar = folderHost.sidebar
            await sidebar.getByText(TASK, { exact: true }).last().click()
            await expect(sidebar.getByRole("button", { name: "Close Task", exact: true })).toBeVisible()
            await expect(filesystemCards(sidebar, "completed")).toHaveCount(2)
            await expect(readFile(copiedFile, "utf8")).rejects.toMatchObject({ code: "ENOENT" })
            expect(server.openAiRequestCount).toBe(priorRequests)
        })
    } finally {
        await rm(path.join(workspaceDir, link), { force: true })
        await rm(path.join(workspaceDir, base), { recursive: true, force: true })
        await rm(external, { recursive: true, force: true })
    }
})
