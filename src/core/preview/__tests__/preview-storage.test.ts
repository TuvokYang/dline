import { mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { InstanceLayout } from "@core/storage/instance"
import * as atomic from "@shared/storage/atomic-file"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { PreviewChange, PreviewSummary } from "../PreviewData"
import { PreviewService } from "../PreviewService"
import { withPreviewFile } from "../WorkspacePreview"

const PAGE = "index.html"
const FILE = "src/style.css"
const INITIAL: PreviewChange = {
    kind: "create",
    title: "Notes",
    framework: "html",
    files: [
        { path: PAGE, content: "<p>First revision</p>" },
        { path: FILE, content: "p { color: teal; }" },
    ],
}

function update(base: PreviewSummary, content: string, derive = false): PreviewChange {
    return {
        kind: "update",
        previewId: base.previewId,
        baseId: base.versionId,
        derive,
        edits: [{ kind: "replace", path: PAGE, content }],
    }
}

function ref({ previewId, versionId }: PreviewSummary) {
    return { previewId, versionId }
}

describe("task preview revisions and working copies", () => {
    let root: string
    let layout: InstanceLayout
    let lease: AbortController
    let service: PreviewService

    beforeEach(async () => {
        root = await mkdtemp(path.join(os.tmpdir(), "dline-preview-"))
        layout = new InstanceLayout(path.join(root, "task-1"))
        lease = new AbortController()
        service = new PreviewService(layout, "task-1", { canWrite: () => !lease.signal.aborted })
    })

    afterEach(async () => {
        lease.abort()
        await service.drain()
        vi.restoreAllMocks()
        await rm(root, { force: true, recursive: true })
    })

    it("reopens legacy revisions and drafts and keeps both versions after a new publication", async () => {
        const first = await service.commit(INITIAL, "original")
        const draft = { previewId: first.previewId, baseId: first.versionId, files: INITIAL.files }
        await service.saveDraft(draft)
        await service.drain()
        const artifacts = path.join(layout.root, "artifacts")
        await rename(path.join(artifacts, "previews"), path.join(artifacts, "ui-previews"))
        await rename(path.join(layout.root, "preview-private"), path.join(layout.root, "ui-preview-private"))
        const next = new PreviewService(layout, "task-1", { canWrite: () => true })
        await expect(next.loadDraft(first.previewId)).resolves.toEqual(draft)
        const second = await next.commit(update(first, "Next"), "second")
        const history = new PreviewService(layout, "task-1")
        await expect(history.readFile(ref(first), PAGE)).resolves.toEqual(INITIAL.files[0])
        await expect(history.readFile(ref(second), PAGE)).resolves.toMatchObject({ content: "Next" })
    })

    it("retains each source snapshot and branches only on an explicit request", async () => {
        const original = await service.commit(INITIAL, "call-1")
        const second = await service.commit(update(original, "Second"), "call-2")
        await expect(service.commit(update(original, "Clobber"), "call-3")).rejects.toMatchObject({ code: "version_conflict" })
        const fork = await service.commit(update(original, "Fork", true), "call-4")
        const reopened = new PreviewService(layout, "task-1")
        await expect(reopened.read(ref(fork))).resolves.toMatchObject({ parentId: original.versionId, framework: "html" })
        await expect(reopened.readFile(ref(original), PAGE)).resolves.toEqual(INITIAL.files[0])
        await expect(reopened.readFile(ref(second), PAGE)).resolves.toEqual({ path: PAGE, content: "Second" })
        await expect(reopened.readFile(ref(fork), FILE)).resolves.toEqual(INITIAL.files[1])
    })

    it.each([
        ["image.png", "data:image/png;base64,iVBORw0KGgo="],
        ["chart.svg", '<svg xmlns="http://www.w3.org/2000/svg"><title>Chart</title></svg>'],
        ["clip.webm", "data:video/webm;base64,GkXfow=="],
        ["clip.mp4", "data:video/mp4;base64,AAAAIGZ0eXA="],
    ])("keeps the saved %s source when a later edit contains a non-media URL", async (path, content) => {
        const files = [{ path, content }]
        const saved = await service.commit({ ...INITIAL, files }, "media")
        const replace = (value: string) => ({
            kind: "update",
            previewId: saved.previewId,
            baseId: saved.versionId,
            edits: [{ kind: "replace", path, content: value }],
        })
        for (const invalid of ["file:///file", "https://example.org/file", "data:text/html;base64,YQ=="]) {
            await expect(service.commit(replace(invalid), "bad-source")).rejects.toMatchObject({ code: "invalid_input" })
        }
        const reopened = new PreviewService(layout, "task-1")
        await expect(reopened.editorSnapshot(ref(saved))).resolves.toMatchObject({ files, versions: [saved.versionId] })
    })

    it("revalidates a video path after reopening without capturing its bytes or permitting source edits", async () => {
        const file = "guide.webm"
        const source = path.join(root, file)
        const workspace = { cwd: root, canRead: () => true }
        const signal = new AbortController().signal
        await writeFile(source, "first")
        const { revision } = await withPreviewFile(workspace, file, signal, ({ targetHash }) =>
            service.linkVideo({ path: file, targetHash }, "video", signal),
        )
        const reopened = new PreviewService(layout, "task-1")
        const link = await reopened.readVideo(ref(revision))
        const read = (canRead = true, cwd = root) =>
            withPreviewFile({ cwd, canRead: () => canRead }, link.path, signal, ({ handle }) => handle.readFile("utf8"), link)
        await writeFile(source, "updated")
        await expect(read()).resolves.toBe("updated")
        await expect(read(false)).rejects.toMatchObject({ code: "path_denied" })
        await expect(read(true, layout.root)).rejects.toMatchObject({ code: "path_denied" })
        await expect(service.commit(update(revision, "new"), "overwrite")).rejects.toMatchObject({ code: "invalid_input" })
        await expect(reopened.editorSnapshot(ref(revision))).rejects.toMatchObject({ code: "invalid_input" })
        await expect(reopened.readVideo({ ...ref(revision), versionId: revision.previewId })).rejects.toMatchObject({
            code: "version_missing",
        })
        await rm(source)
        await expect(read()).rejects.toMatchObject({ code: "path_missing" })
    })

    it("admits one writer with the same base and replays the winner after reopening", async () => {
        const original = await service.commit(INITIAL, "call-1")
        const [winner, loser] = await Promise.allSettled([
            service.commit(update(original, "winner"), "call-2"),
            service.commit(update(original, "loser"), "call-3"),
        ])
        expect(loser).toMatchObject({ status: "rejected", reason: { code: "version_conflict" } })
        if (winner.status !== "fulfilled") throw winner.reason
        lease.abort()
        await service.drain()
        const reopened = new PreviewService(layout, "task-1", { canWrite: () => true })
        await expect(reopened.commit(update(original, "winner"), "call-2")).resolves.toEqual(winner.value)
        await expect(reopened.commit(update(original, "conflict"), "call-2")).rejects.toMatchObject({ code: "call_conflict" })
        await expect(reopened.readFile(ref(winner.value), PAGE)).resolves.toEqual({ path: PAGE, content: "winner" })
    })

    it("keeps the previous document visible after cancellation and reopening with abandoned staging", async () => {
        const original = await service.commit(INITIAL, "call-1")
        const signal = new AbortController()
        const write = atomic.writeFileAtomic
        const published = path.join(layout.root, "artifacts", "previews")
        const diskBefore = await readFile(path.join(published, "versions.json"), "utf8")
        let privateStage: { file: string; json: string } | undefined
        const spy = vi.spyOn(atomic, "writeFileAtomic").mockImplementationOnce(async (file, data, options) => {
            await write(file, data, options)
            expect(file.startsWith(`${path.join(layout.root, "preview-private")}${path.sep}`)).toBe(true)
            expect(await readdir(published)).toEqual(["versions.json"])
            expect(await readFile(path.join(published, "versions.json"), "utf8")).toBe(diskBefore)
            privateStage = { file, json: await readFile(file, "utf8") }
            signal.abort()
        })
        await expect(service.commit(update(original, "Cancelled"), "call-2", signal.signal)).rejects.toMatchObject({
            name: "AbortError",
        })
        expect(spy).toHaveBeenCalledOnce()
        if (!privateStage) throw new Error("The private publication was not staged")
        // Restore the precise disk state of a stop before rename, with no cleanup of the private file.
        await writeFile(privateStage.file, privateStage.json, "utf8")
        const reopened = new PreviewService(layout, "task-1")
        await expect(reopened.editorSnapshot(ref(original))).resolves.toMatchObject({ versions: [original.versionId] })
        await expect(reopened.readFile(ref(original), PAGE)).resolves.toEqual(INITIAL.files[0])
        expect(await readFile(privateStage.file, "utf8")).toBe(privateStage.json)
        expect(await readFile(path.join(published, "versions.json"), "utf8")).toBe(diskBefore)
        await expect(service.commit(update(original, "Valid"), "call-2")).resolves.toMatchObject({ parentId: original.versionId })
    })

    it("keeps draft text private and does not allow an opening without the lock to write", async () => {
        const saved = await service.commit(INITIAL, "call-1")
        const draft = { previewId: saved.previewId, baseId: saved.versionId, files: [{ path: PAGE, content: "Private draft" }] }
        await service.saveDraft(draft)
        await expect(service.loadDraft(saved.previewId)).resolves.toEqual(draft)
        const published = path.join(layout.root, "artifacts", "previews")
        expect(await readdir(published)).toEqual(["versions.json"])
        expect(await readFile(path.join(published, "versions.json"), "utf8")).not.toContain("Private draft")
        await expect(service.readFile(ref(saved), PAGE)).resolves.toEqual(INITIAL.files[0])
        const readOnly = new PreviewService(layout, "task-1")
        await expect(readOnly.read(ref(saved))).resolves.toEqual(saved)
        await expect(readOnly.editorSnapshot(ref(saved))).resolves.toMatchObject({
            revision: saved,
            versions: [saved.versionId],
            files: INITIAL.files,
            draft: undefined,
            writable: false,
        })
        await expect(readOnly.commit(update(saved, "Overwrite"), "call-2")).rejects.toMatchObject({ code: "read_only" })
        await expect(readOnly.loadDraft(saved.previewId)).rejects.toMatchObject({ code: "read_only" })
        const other = new PreviewService(new InstanceLayout(path.join(root, "task-2")), "task-2")
        await expect(other.read(ref(saved))).rejects.toMatchObject({ code: "version_missing" })
    })

    it("restores an editable draft only after reopening with the task lock", async () => {
        const saved = await service.commit(INITIAL, "call-1")
        const draft = { previewId: saved.previewId, baseId: saved.versionId, files: [{ path: PAGE, content: "Private" }] }
        await service.saveDraft(draft)
        service.stopWriting()
        await service.drain()
        await expect(service.editorSnapshot(ref(saved))).resolves.toMatchObject({ writable: false, draft: undefined })
        await expect(service.saveDraft(draft)).rejects.toMatchObject({ code: "read_only" })
        const reopened = new PreviewService(layout, "task-1", { canWrite: () => true })
        await expect(reopened.editorSnapshot(ref(saved))).resolves.toMatchObject({
            writable: true,
            draft,
            files: INITIAL.files,
            versions: [saved.versionId],
        })
    })

    it("does not publish invalid paths, conflicting names, or oversized source revisions", async () => {
        const cases = [
            [{ path: "../outside.html", content: "bad" }],
            [{ path: "c:/windows.html", content: "bad" }],
            [{ path: "src\\style.css", content: "bad" }],
            [{ path: "NUL.txt", content: "bad" }],
            [
                { path: PAGE, content: "same" },
                { path: PAGE.toUpperCase(), content: "duplicate" },
            ],
            [
                { path: "src", content: "file" },
                { path: FILE, content: "nested" },
            ],
        ]
        for (const files of cases) {
            await expect(service.commit({ ...INITIAL, files }, "invalid")).rejects.toMatchObject({ code: "invalid_input" })
        }
        const files = Array.from({ length: 9 }, (_, index) => ({ path: `file-${index}.txt`, content: "界".repeat(87_381) }))
        await expect(service.commit({ ...INITIAL, files }, "oversized")).rejects.toMatchObject({ code: "capacity_exceeded" })
        await expect(readdir(path.join(layout.root, "artifacts"))).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("reports published corruption instead of resetting or returning unchecked source", async () => {
        const saved = await service.commit(INITIAL, "call-1")
        const target = path.join(layout.root, "artifacts", "previews", "versions.json")
        const text = await readFile(target, "utf8")
        await writeFile(target, text.replace("First revision", "corrupted value"), "utf8")
        await expect(service.readFile(ref(saved), PAGE)).rejects.toMatchObject({ code: "storage_invalid" })
        await writeFile(target, "{truncated", "utf8")
        await expect(service.commit(INITIAL, "call-2")).rejects.toMatchObject({ code: "storage_invalid" })
        expect(await readFile(target, "utf8")).toBe("{truncated")
    })
})
