import * as fs from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { pathToFileURL } from "node:url"
import { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import { VcsType } from "@shared/multi-root/types"
import { StringRequest } from "@shared/proto/dline/common"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { ifFileExistsRelativePath } from "../ifFileExistsRelativePath"
import { openFileRelativePath } from "../openFileRelativePath"

const mocks = vi.hoisted(() => ({
    workspacePath: "" as string | undefined,
    openFile: vi.fn(),
}))

vi.mock("@utils/path", () => ({
    getWorkspacePath: () => Promise.resolve(mocks.workspacePath),
}))

vi.mock("@integrations/misc/open-file", () => ({
    openFile: (...args: unknown[]) => mocks.openFile(...args),
}))

describe("Workspace and file:// link resolution handlers", () => {
    let tempRoot: string
    let workspaceDir: string
    let targetFile: string
    let spacedFile: string
    let secondaryRoot: string
    let secondaryFile: string

    const controller = {
        ensureWorkspaceManager: vi.fn(),
    } as unknown as Controller

    beforeEach(() => {
        vi.clearAllMocks()
        tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), "dline-file-links-"))
        workspaceDir = path.join(tempRoot, "primary")
        secondaryRoot = path.join(tempRoot, "frontend")
        targetFile = path.join(workspaceDir, "src", "opencode.ts")
        spacedFile = path.join(workspaceDir, "My Docs", "notes file.md")
        secondaryFile = path.join(secondaryRoot, "src", "index.ts")

        fs.mkdirSync(path.dirname(targetFile), { recursive: true })
        fs.mkdirSync(path.dirname(spacedFile), { recursive: true })
        fs.mkdirSync(path.dirname(secondaryFile), { recursive: true })
        fs.writeFileSync(targetFile, "export const x = 1\n", "utf8")
        fs.writeFileSync(spacedFile, "# Notes\n", "utf8")
        fs.writeFileSync(secondaryFile, "export const y = 2\n", "utf8")

        mocks.workspacePath = workspaceDir
        const workspaceManager = new WorkspaceRootManager([
            { name: "primary", path: workspaceDir, vcs: VcsType.None },
            { name: "frontend", path: secondaryRoot, vcs: VcsType.None },
        ])
        ;(controller.ensureWorkspaceManager as ReturnType<typeof vi.fn>).mockResolvedValue(workspaceManager)
    })

    afterEach(() => {
        fs.rmSync(tempRoot, { recursive: true, force: true })
    })

    it("checks existence and opens file:// URIs with #L line fragments and encoded spaces", async () => {
        const targetUri = `${pathToFileURL(targetFile).href}#L104`
        const exists = await ifFileExistsRelativePath(controller, StringRequest.create({ value: targetUri }))
        expect(exists.value).toBe(true)

        await openFileRelativePath(controller, StringRequest.create({ value: targetUri }))
        expect(mocks.openFile).toHaveBeenCalledWith(path.resolve(targetFile), false, false, 104)

        const spacedUri = `${pathToFileURL(spacedFile).href}#L12-L24`
        const spacedExists = await ifFileExistsRelativePath(controller, StringRequest.create({ value: spacedUri }))
        expect(spacedExists.value).toBe(true)

        await openFileRelativePath(controller, StringRequest.create({ value: spacedUri }))
        expect(mocks.openFile).toHaveBeenCalledWith(path.resolve(spacedFile), false, false, 12)
    })

    it("resolves workspace-relative links with #L ranges, #LC columns, and :line:col suffixes", async () => {
        for (const [link, expectedLine] of [
            ["src/opencode.ts#L42", 42],
            ["src/opencode.ts#L66-L105", 66],
            ["src/opencode.ts#L18C5", 18],
            ["src/opencode.ts:27:9", 27],
            ["src/opencode.ts:31", 31],
        ] as const) {
            mocks.openFile.mockClear()
            const exists = await ifFileExistsRelativePath(controller, StringRequest.create({ value: link }))
            expect(exists.value).toBe(true)

            await openFileRelativePath(controller, StringRequest.create({ value: link }))
            expect(mocks.openFile).toHaveBeenCalledWith(path.resolve(targetFile), false, false, expectedLine)
        }
    })

    it("resolves multi-root @workspace hints carrying #L fragments", async () => {
        const exists = await ifFileExistsRelativePath(
            controller,
            StringRequest.create({ value: "@frontend:src/index.ts#L15-L20" }),
        )
        expect(exists.value).toBe(true)

        await openFileRelativePath(controller, StringRequest.create({ value: "@frontend:src/index.ts#L15-L20" }))
        expect(mocks.openFile).toHaveBeenCalledWith(path.resolve(secondaryFile), false, false, 15)
    })

    it("opens absolute paths and file:// URIs even when no workspace is open, while rejecting relative links", async () => {
        mocks.workspacePath = undefined

        const targetUri = `${pathToFileURL(targetFile).href}#L55`
        expect((await ifFileExistsRelativePath(controller, StringRequest.create({ value: targetUri }))).value).toBe(true)
        await openFileRelativePath(controller, StringRequest.create({ value: targetUri }))
        expect(mocks.openFile).toHaveBeenCalledWith(path.resolve(targetFile), false, false, 55)

        mocks.openFile.mockClear()
        const rawAbsolute = `${targetFile}:88`
        expect((await ifFileExistsRelativePath(controller, StringRequest.create({ value: rawAbsolute }))).value).toBe(true)
        await openFileRelativePath(controller, StringRequest.create({ value: rawAbsolute }))
        expect(mocks.openFile).toHaveBeenCalledWith(path.resolve(targetFile), false, false, 88)

        mocks.openFile.mockClear()
        expect((await ifFileExistsRelativePath(controller, StringRequest.create({ value: "src/opencode.ts#L10" }))).value).toBe(
            false,
        )
        await openFileRelativePath(controller, StringRequest.create({ value: "src/opencode.ts#L10" }))
        expect(mocks.openFile).not.toHaveBeenCalled()
    })
})
