import type { InstanceLayout } from "@core/storage/instance"
import { z } from "zod"
import {
    type PreviewDraft,
    PreviewError,
    type PreviewFile,
    type PreviewSummary,
    type Publication,
    previewChange,
    previewDraft,
    revisionId,
    type VideoLink,
    validateFiles,
    videoLink,
    virtualPath,
} from "./PreviewData"
import { PreviewRevisions, type RevisionRef } from "./PreviewRevisions"
import { PreviewStore } from "./PreviewStore"

const revisionRef = z.object({ previewId: revisionId, versionId: revisionId }).strict()
const callIdentity = z.string().min(1).max(512)

/** Consult the existing task ownership, not a permission copied from a tool call. */
export interface PreviewWriteLease {
    canWrite(): boolean
}

/** One service per task opening; read-only openings are given no write lease. */
export class PreviewService {
    private readonly store: PreviewStore
    private readonly revisions: PreviewRevisions
    private readonly opening = new AbortController()
    private pending: Promise<unknown> = Promise.resolve()

    constructor(
        layout: InstanceLayout,
        taskId: string,
        private readonly writeLease?: PreviewWriteLease,
    ) {
        this.store = new PreviewStore(layout, taskId)
        this.revisions = new PreviewRevisions(this.store)
    }

    async commit(value: unknown, callId: string, signal?: AbortSignal): Promise<PreviewSummary> {
        return (await this.commitWithOutcome(value, callId, signal)).revision
    }

    async commitWithOutcome(value: unknown, callId: string, signal?: AbortSignal) {
        return this.publish(parse(previewChange, value), callId, signal)
    }

    async linkVideo(video: VideoLink, callId: string, signal?: AbortSignal) {
        return this.publish({ kind: "link_video", video: parse(videoLink, video) }, callId, signal)
    }

    async readVideo(ref: RevisionRef) {
        return this.revisions.videoLink(parse(revisionRef, ref))
    }

    private publish(change: Publication, callId: string, signal?: AbortSignal) {
        const requestId = parse(callIdentity, callId)
        const operation = this.writeSignal(signal)
        return this.enqueue(() => {
            operation.throwIfAborted()
            this.checkWrite()
            return this.revisions.commit(change, requestId, () => this.checkWrite(), operation)
        })
    }

    async read(ref: RevisionRef): Promise<PreviewSummary> {
        return this.revisions.read(parse(revisionRef, ref))
    }

    async readFile(ref: RevisionRef, file: string): Promise<PreviewFile> {
        return this.revisions.readFile(parse(revisionRef, ref), parse(virtualPath, file))
    }

    async editorSnapshot(ref: RevisionRef) {
        const snapshot = await this.revisions.editorSnapshot(parse(revisionRef, ref))
        const draft = this.isWritable() ? await this.store.loadDraft(ref.previewId) : undefined
        const writable = this.isWritable()
        return { ...snapshot, writable, draft: writable ? draft : undefined }
    }

    async saveDraft(value: unknown, signal?: AbortSignal): Promise<void> {
        const draft = parse(previewDraft, value)
        validateFiles(draft.files)
        const operation = this.writeSignal(signal)
        return this.enqueue(async () => {
            this.checkWrite()
            operation.throwIfAborted()
            const base = await this.revisions.read({ previewId: draft.previewId, versionId: draft.baseId })
            if (base.videoPath) throw new PreviewError("invalid_input", "Linked videos have no editable source.")
            this.checkWrite()
            await this.store.saveDraft(draft, operation)
        })
    }

    async loadDraft(previewId: string): Promise<PreviewDraft | undefined> {
        this.checkWrite()
        const draft = await this.store.loadDraft(parse(revisionId, previewId))
        this.checkWrite()
        return draft
    }

    /** Linked playback ends with this opening, even if the editor can still show saved snapshots. */
    get openingSignal(): AbortSignal {
        return this.opening.signal
    }

    stopWriting(): void {
        this.opening.abort()
    }

    /** Wait for writes and any in-flight commit point before releasing the task lock. */
    async drain(): Promise<void> {
        await this.pending
    }

    isWritable(): boolean {
        return this.writeLease?.canWrite() === true && !this.opening.signal.aborted
    }

    private checkWrite(): void {
        if (!this.isWritable()) {
            throw new PreviewError("read_only", "This task opening cannot modify preview data.")
        }
    }

    private writeSignal(signal?: AbortSignal): AbortSignal {
        this.checkWrite()
        return signal ? AbortSignal.any([this.opening.signal, signal]) : this.opening.signal
    }

    private enqueue<T>(work: () => Promise<T>): Promise<T> {
        const result = this.pending.then(work)
        this.pending = result.catch(() => undefined)
        return result
    }
}

function parse<T extends z.ZodTypeAny>(schema: T, input: unknown): z.output<T> {
    const value = schema.safeParse(input)
    if (!value.success) throw new PreviewError("invalid_input", "Preview request has invalid fields, paths, or file sizes.")
    return value.data
}
