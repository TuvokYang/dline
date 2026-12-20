import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { FileEditProvider } from "../FileEditProvider"

const host = vi.hoisted(() => ({
    getCwd: vi.fn(),
    saveOpenDocumentIfDirty: vi.fn(),
    applyTextDocumentEdit: vi.fn(),
    getDiagnostics: vi.fn(),
    record: vi.fn(),
    delay: vi.fn(),
}))
vi.mock("@/hosts/host-provider", () => ({ HostProvider: { workspace: host } }))
vi.mock("@utils/path", async (load) => ({ ...(await load<typeof import("@utils/path")>()), getCwd: host.getCwd }))
vi.mock("@/services/telemetry/instrumentation/duration-recorder", async (load) => ({
    ...(await load<typeof import("@/services/telemetry/instrumentation/duration-recorder")>()),
    recordPerfPhase: host.record,
}))
vi.mock("node:timers/promises", async (load) => ({
    ...(await load<typeof import("node:timers/promises")>()),
    setTimeout: host.delay,
}))

describe("background document editing", () => {
    let editor: FileEditProvider
    let directory: string

    beforeEach(async () => {
        directory = await fs.mkdtemp(path.join(os.tmpdir(), "dline-edit-"))
        await fs.writeFile(path.join(directory, "example.ts"), "before")
        host.getCwd.mockResolvedValue(directory)
        host.getDiagnostics.mockResolvedValue({ fileDiagnostics: [] })
        editor = new FileEditProvider()
        editor.editType = "modify"
        await editor.open("example.ts", { taskId: "task-edit" })
    })

    afterEach(async () => {
        vi.clearAllMocks()
        await fs.rm(directory, { recursive: true, force: true })
    })

    it("saves the final edit without waiting for a visual diff, then checks diagnostics", async () => {
        host.applyTextDocumentEdit.mockResolvedValue({ saved: true, content: "after\n" })
        await editor.update("after\n", true)
        await editor.scrollToFirstDiff()
        const result = await editor.saveChanges()
        expect(host.delay).not.toHaveBeenCalledWith(300)
        expect(host.applyTextDocumentEdit).toHaveBeenCalledWith({
            filePath: path.join(directory, "example.ts"),
            expectedContent: "before",
            content: "after\n",
        })
        expect(result.finalContent).toBe("after\n")
        expect(host.record.mock.calls.map(([, phase, , fields, context]) => [phase, fields.outcome, context.taskId])).toEqual([
            ["diagnostics_before", "success", "task-edit"],
            ["document_save", "success", "task-edit"],
            ["diagnostics_after", "success", "task-edit"],
        ])
    })

    it("reports a failed save without starting post-save diagnostics", async () => {
        host.applyTextDocumentEdit.mockResolvedValue({ saved: false })
        await editor.update("after", true)
        await expect(editor.saveChanges()).rejects.toThrow(/Failed to save/)
        expect(host.getDiagnostics).toHaveBeenCalledTimes(1)
        expect(host.record.mock.calls.map(([, phase, , fields]) => [phase, fields.outcome])).toEqual([
            ["diagnostics_before", "success"],
            ["document_save", "failure"],
        ])
    })
})
