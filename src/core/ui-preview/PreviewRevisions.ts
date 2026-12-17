import { randomUUID } from "node:crypto"
import { mediaSource, standaloneFormat } from "@shared/ui-preview"
import {
    hashText,
    type PreviewChange,
    type PreviewDocument,
    PreviewError,
    type PreviewFile,
    type PreviewRevision,
    type PreviewSummary,
    REVISION_LIMIT,
    validateFiles,
} from "./PreviewData"
import type { PreviewStore } from "./PreviewStore"

export interface RevisionRef {
    readonly previewId: string
    readonly versionId: string
}

export interface PreviewCommit {
    readonly revision: PreviewSummary
    readonly created: boolean
}

export class PreviewRevisions {
    constructor(private readonly store: PreviewStore) {}

    async commit(change: PreviewChange, requestId: string, authorize: () => void, signal?: AbortSignal): Promise<PreviewCommit> {
        const document = await this.store.load()
        const fingerprint = hashText(JSON.stringify(change))
        const replay = document.revisions.find((revision) => revision.requestId === requestId)
        if (replay) {
            if (replay.fingerprint !== fingerprint) {
                throw new PreviewError("call_conflict", "This call already published a different preview revision.")
            }
            return { revision: summary(replay), created: false }
        }
        if (document.revisions.length >= REVISION_LIMIT) {
            throw new PreviewError("capacity_exceeded", "Task preview storage has reached its revision limit.")
        }
        const { identity, parentId, files } = prepareRevision(document, change)
        validateFiles(files)
        const format = standaloneFormat({ ...identity, files })
        if (format && !mediaSource(format, files[0].content)) {
            throw new PreviewError("invalid_input", "The media source must match the saved file type.")
        }
        const revision: PreviewRevision = {
            ...identity,
            versionId: randomUUID(),
            parentId,
            requestId,
            fingerprint,
            files: files.map((entry) => {
                const digest = hashText(entry.content)
                document.blobs[digest] = entry.content
                return { path: entry.path, digest, bytes: Buffer.byteLength(entry.content, "utf8") }
            }),
        }
        document.revisions.push(revision)
        await this.store.publish(document, authorize, signal)
        return { revision: summary(revision), created: true }
    }

    async read(ref: RevisionRef): Promise<PreviewSummary> {
        return summary(findRevision(await this.store.load(), ref))
    }

    async editorSnapshot(ref: RevisionRef) {
        const document = await this.store.load()
        const selected = findRevision(document, ref)
        const versions = document.revisions.filter((item) => item.previewId === ref.previewId)
        return {
            revision: summary(selected),
            versions: versions.map(({ versionId }) => versionId),
            files: selected.files.map((file) => resolveFile(document, file)),
        }
    }

    async readFile(ref: RevisionRef, path: string): Promise<PreviewFile> {
        const document = await this.store.load()
        const entry = findRevision(document, ref).files.find((file) => file.path === path)
        if (!entry) throw new PreviewError("version_missing", "The requested file is not in this published revision.")
        return resolveFile(document, entry)
    }
}

function prepareRevision(document: PreviewDocument, change: PreviewChange) {
    if (change.kind === "create") {
        return {
            identity: { previewId: randomUUID(), title: change.title, framework: change.framework },
            parentId: null,
            files: change.files,
        }
    }
    const parent = resolveParent(document, change)
    return {
        identity: { previewId: parent.previewId, title: parent.title, framework: parent.framework },
        parentId: parent.versionId,
        files: applyEdits(document, parent, change),
    }
}

function summary(revision: PreviewRevision): PreviewSummary {
    const { requestId: _requestId, fingerprint: _fingerprint, ...current } = revision
    return current
}

function findRevision(document: PreviewDocument, ref: RevisionRef): PreviewRevision {
    const revision = document.revisions.find((item) => item.previewId === ref.previewId && item.versionId === ref.versionId)
    if (!revision) throw new PreviewError("version_missing", "The published preview revision was not found in this task.")
    return revision
}

function resolveParent(document: PreviewDocument, change: Extract<PreviewChange, { kind: "update" }>): PreviewRevision {
    const parent = findRevision(document, { previewId: change.previewId, versionId: change.baseId })
    const latest = document.revisions
        .slice()
        .reverse()
        .find((revision) => revision.previewId === change.previewId)
    if (!change.derive && latest?.versionId !== parent.versionId) {
        throw new PreviewError(
            "version_conflict",
            "The preview has changed; select the latest revision or explicitly derive from the older revision.",
        )
    }
    return parent
}

function resolveFile(document: PreviewDocument, entry: PreviewRevision["files"][number]): PreviewFile {
    const content = document.blobs[entry.digest]
    if (content === undefined || hashText(content) !== entry.digest || Buffer.byteLength(content, "utf8") !== entry.bytes) {
        throw new PreviewError("storage_invalid", "The preview file does not match its saved digest.")
    }
    return { path: entry.path, content }
}

function applyEdits(document: PreviewDocument, parent: PreviewRevision, change: Extract<PreviewChange, { kind: "update" }>) {
    const files = new Map(parent.files.map((entry) => [entry.path, resolveFile(document, entry)]))
    const edited = new Set<string>()
    for (const edit of change.edits) {
        const identity = edit.path.toLowerCase()
        if (edited.has(identity) || files.has(edit.path) === (edit.kind === "add")) {
            throw new PreviewError("invalid_input", "Each edit must target one distinct path with the required base presence.")
        }
        edited.add(identity)
        if (edit.kind === "delete") files.delete(edit.path)
        else files.set(edit.path, { path: edit.path, content: edit.content })
    }
    return [...files.values()]
}
