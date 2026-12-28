import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import type { Controller } from "@core/controller"
import { openPreview } from "@core/controller/task/openPreview"
import { PreviewService } from "@core/preview/PreviewService"
import { InstanceLayout } from "@core/storage/instance"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { OpenPreviewPanel } from "@/hosts/host-provider"
import { showSaveDialog } from "../../hostbridge/window/showSaveDialog"
import { PreviewPanels } from "../PreviewPanel"

const desktop = vi.hoisted(() => ({
    picker: vi.fn(),
    createPanel: vi.fn(),
    open: vi.fn<(input: OpenPreviewPanel) => Promise<void>>(),
}))
vi.mock("vscode", () => ({
    Uri: { file: (fsPath: string) => ({ fsPath }) },
    ViewColumn: { Beside: 2 },
    window: { showSaveDialog: desktop.picker, createWebviewPanel: desktop.createPanel },
}))
vi.mock("@/hosts/host-provider", () => ({
    HostProvider: {
        get: () => ({ openPreviewPanel: desktop.open }),
        window: { showSaveDialog: (request: Parameters<typeof showSaveDialog>[0]) => showSaveDialog(request) },
    },
}))
vi.mock("@/registry", () => ({
    HostRegistryInfo: { get: () => ({ displayLanguage: "en" }) },
    ExtensionRegistryInfo: { version: "0.0.0-test" },
}))

describe("saving desktop previews through the native picker", () => {
    let root: string
    let panels: PreviewPanels
    let previews: PreviewService
    let receive: (message: object) => void
    let dispose: () => void
    let next: (value: { kind: string; text: string; epoch: number }) => void
    const taskId = "preview-task"

    function send(message: object) {
        return new Promise<{ kind: string; text: string; epoch: number }>((resolve) => {
            next = resolve
            receive(message)
        })
    }

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "preview-export-"))
        panels = new PreviewPanels()
        previews = new PreviewService(new InstanceLayout(path.join(root, taskId)), taskId, { canWrite: () => true })
        desktop.picker.mockReset()
        desktop.open.mockImplementation((input) => panels.open(input))
        desktop.createPanel.mockReturnValue({
            webview: {
                onDidReceiveMessage(listener: typeof receive) {
                    receive = listener
                    return { dispose: vi.fn() }
                },
                postMessage(message: Parameters<typeof next>[0]) {
                    next(message)
                    return Promise.resolve(true)
                },
            },
            onDidDispose(listener: typeof dispose) {
                dispose = listener
            },
            dispose: () => dispose(),
        })
    })

    afterEach(async () => {
        panels.dispose()
        await previews.drain()
        previews.stopWriting()
        await rm(root, { force: true, recursive: true })
    })

    async function editor(files: { path: string; content: string }[]) {
        const { previewId, versionId } = await previews.commit(
            { kind: "create", title: "Demo", framework: "html", files },
            "create",
        )
        const saved = { previewId, versionId }
        const task = { taskId, taskInstanceId: "current", owners: { previews } }
        const controller = {
            task,
            currentOpening: () => task,
            previewSignal: () => previews.openingSignal,
            stateManager: { getUiLanguagePreference: () => "en" },
            ensureWorkspaceManager: async () => ({ getPrimaryRoot: () => ({ path: root }) }),
        } as unknown as Controller
        await openPreview(controller, { taskId, taskInstanceId: task.taskInstanceId, ...saved })
        const { epoch } = await send({ kind: "ready" })
        return { saved, epoch, save: (file: string) => send({ kind: "save", epoch, path: file }) }
    }

    it("exports the selected working file immediately, without publishing or changing its siblings", async () => {
        const file = "styles/main.css"
        const { save, saved, epoch } = await editor([
            { path: "index.html", content: "<h1>Example</h1>" },
            { path: file, content: "body{}" },
        ])
        const destination = path.join(root, "chosen.css")
        desktop.picker.mockResolvedValueOnce({ fsPath: destination })
        const content = "/* 修改 */ body{color:navy}"
        receive({ kind: "edit", epoch, path: file, content })
        expect((await save(file)).text).toContain(destination)
        expect(desktop.picker).toHaveBeenCalledWith({
            defaultUri: { fsPath: path.join(root, "main.css") },
            filters: { CSS: ["css"] },
        })
        expect(await readFile(destination, "utf8")).toBe(content)
        await expect(readFile(path.join(root, "index.html"))).rejects.toMatchObject({ code: "ENOENT" })
        const snapshot = await previews.editorSnapshot(saved)
        expect(snapshot.versions).toEqual([saved.versionId])
        expect(snapshot.files[1].content).toBe("body{}")
        desktop.picker.mockResolvedValueOnce(undefined)
        await save(file)
        expect(desktop.picker.mock.calls[1][0].defaultUri.fsPath).toBe(destination)
        expect(await readFile(destination, "utf8")).toBe(content)
        await send({ kind: "publish", epoch })
        expect((await previews.editorSnapshot(saved)).versions).toHaveLength(2)
    })

    it.each([
        ["photo.png", "data:image/png;base64,iVBORw0KGgo=", Buffer.from("89504e470d0a1a0a", "hex")],
        ["clip.mp4", "data:video/mp4;base64,AAAAIGZ0eXA=", Buffer.from("0000002066747970", "hex")],
        ["chart.svg", "data:image/svg+xml,%3Csvg%2F%3E", Buffer.from("<svg/>")],
        ["index.html", "<p>海风</p>", Buffer.from("<p>海风</p>")],
    ] as const)("saves unchanged %s as file bytes rather than its transport representation", async (name, content, expected) => {
        const { save } = await editor([{ path: name, content }])
        const destination = path.join(root, name)
        desktop.picker.mockResolvedValueOnce({ fsPath: destination })
        await save(name)
        expect(await readFile(destination)).toEqual(expected)
    })

    it("never writes on cancellation or stale ownership, and permits retry after a write failure", async () => {
        const name = "index.html"
        const { save } = await editor([{ path: name, content: "<p>before</p>" }])
        const destination = path.join(root, name)
        await writeFile(destination, "preserve")
        await save("../other.html")
        expect(desktop.picker).not.toHaveBeenCalled()
        desktop.picker.mockResolvedValueOnce(undefined).mockResolvedValueOnce({ fsPath: root })
        const cancelled = await save(name)
        const failed = await save(name)
        expect(cancelled.text).not.toBe(failed.text)
        expect(await readFile(destination, "utf8")).toBe("preserve")
        const retry = path.join(root, "retry.html")
        desktop.picker.mockResolvedValueOnce({ fsPath: retry })
        await save(name)
        expect(await readFile(retry, "utf8")).toBe("<p>before</p>")
        desktop.picker.mockImplementationOnce(() => {
            previews.stopWriting()
            return { fsPath: destination }
        })
        await save(name)
        expect(await readFile(destination, "utf8")).toBe("preserve")
    })
})
