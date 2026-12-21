import { randomUUID } from "node:crypto"
import { mkdir, open, rename, rm } from "node:fs/promises"
import path from "node:path"
import type { InstanceLayout } from "@core/storage/instance"
import { serializeJson, writeFileAtomic, writeJsonAtomic } from "@shared/storage/atomic-file"
import {
    DOCUMENT_BYTES,
    type PreviewDocument,
    type PreviewDraft,
    PreviewError,
    previewDocument,
    previewDraft,
} from "./PreviewData"

/** Disk boundary for exactly one task. Staging never goes into readable task artifacts. */
export class PreviewStore {
    private readonly publicDir: string
    private readonly privateDir: string

    constructor(
        private readonly layout: InstanceLayout,
        private readonly taskId: string,
    ) {
        this.publicDir = path.join(layout.root, "artifacts", "previews")
        this.privateDir = path.join(layout.root, "preview-private")
    }

    async load(): Promise<PreviewDocument> {
        // An old task is readable without migration. Its next publication includes the complete revision history.
        const current = await readBoundedJson(path.join(this.publicDir, "versions.json"))
        const stored =
            current === undefined
                ? await readBoundedJson(path.join(this.layout.root, "artifacts", "ui-previews", "versions.json"))
                : current
        if (stored === undefined) return { schemaVersion: 1, taskId: this.taskId, revisions: [], blobs: {} }
        const parsed = previewDocument.safeParse(stored)
        if (!parsed.success || parsed.data.taskId !== this.taskId) {
            throw new PreviewError("storage_invalid", "Preview revisions do not belong to this task or are invalid.")
        }
        return parsed.data
    }

    async publish(document: PreviewDocument, authorize: () => void, signal?: AbortSignal): Promise<void> {
        const serialized = serializeJson(document)
        if (Buffer.byteLength(serialized, "utf8") > DOCUMENT_BYTES) {
            throw new PreviewError("capacity_exceeded", "Task preview storage is full; no published versions were removed.")
        }
        signal?.throwIfAborted()
        authorize()
        await mkdir(this.privateDir, { recursive: true, mode: 0o700 })
        await mkdir(this.publicDir, { recursive: true })
        const staging = path.join(this.privateDir, `revision-${randomUUID()}.json`)
        try {
            // Write and sync privately; the following rename is the only public commit point.
            await writeFileAtomic(staging, serialized, { mode: 0o600, fsync: true, signal })
            signal?.throwIfAborted()
            authorize()
            await rename(staging, path.join(this.publicDir, "versions.json"))
        } finally {
            await rm(staging, { force: true }).catch(() => undefined)
        }
    }

    async saveDraft(draft: PreviewDraft, signal?: AbortSignal): Promise<void> {
        await writeJsonAtomic(this.draftPath(draft.previewId), draft, { signal, mode: 0o600, fsync: true })
    }

    async loadDraft(previewId: string): Promise<PreviewDraft | undefined> {
        const current = await readBoundedJson(this.draftPath(previewId))
        const value =
            current === undefined
                ? await readBoundedJson(path.join(this.layout.root, "ui-preview-private", "drafts", `${previewId}.json`))
                : current
        if (value === undefined) return undefined
        const parsed = previewDraft.safeParse(value)
        if (!parsed.success || parsed.data.previewId !== previewId) {
            throw new PreviewError("storage_invalid", "The preview working copy is invalid.")
        }
        return parsed.data
    }

    private draftPath(previewId: string): string {
        return path.join(this.privateDir, "drafts", `${previewId}.json`)
    }
}

async function readBoundedJson(file: string): Promise<unknown> {
    const handle = await open(file, "r").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error
        return undefined
    })
    if (!handle) return undefined
    try {
        const stats = await handle.stat()
        if (!stats.isFile() || stats.size > DOCUMENT_BYTES) {
            throw new PreviewError("storage_invalid", "The preview document is not a valid bounded file.")
        }
        // These documents are replaced, never edited in place, so the open inode is one stable snapshot.
        const text = await handle.readFile("utf8")
        try {
            return JSON.parse(text) as unknown
        } catch {
            throw new PreviewError("storage_invalid", "The preview document is not valid JSON.")
        }
    } finally {
        await handle.close()
    }
}
