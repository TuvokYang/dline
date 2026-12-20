import { randomBytes, randomUUID } from "node:crypto"
import { type PreviewDraft, PreviewError } from "@core/ui-preview/PreviewData"
import type { PreviewService } from "@core/ui-preview/PreviewService"
import { Logger } from "@shared/services/Logger"
import { mediaSource, standaloneFormat } from "@shared/ui-preview"
import * as vscode from "vscode"
import type { OpenPreviewPanel } from "@/hosts/host-provider"
import { uiPreviewDocument } from "./UiPreviewDocument"
import { previewLabels } from "./UiPreviewLabels"

const DRAFT_DELAY_MS = 250
const VIEW_TYPE = "dline.uiPreview"

type Snapshot = Awaited<ReturnType<PreviewService["editorSnapshot"]>>

/** One editor tab per task and prototype, without a Task or Controller of its own. */
export class UiPreviewPanels {
    private readonly openPanels = new Map<string, PreviewPanel>()

    async open(input: OpenPreviewPanel): Promise<void> {
        const key = JSON.stringify([input.taskId, input.previewId])
        for (let existing = this.openPanels.get(key); existing; existing = this.openPanels.get(key)) {
            if (await existing.reveal(input)) return
        }
        const panel = vscode.window.createWebviewPanel(VIEW_TYPE, input.title, vscode.ViewColumn.Beside, {
            enableScripts: true,
            enableCommandUris: false,
            localResourceRoots: [],
            retainContextWhenHidden: true,
        })
        this.openPanels.set(key, new PreviewPanel(panel, input, () => this.openPanels.delete(key)))
    }

    dispose(): void {
        for (const panel of this.openPanels.values()) panel.close()
        this.openPanels.clear()
    }
}

class PreviewPanel {
    private readonly channel = randomBytes(24).toString("base64")
    private epoch = -1
    private ready = false
    private closed = false
    private snapshot?: Snapshot
    private pending: Promise<void> = Promise.resolve()
    private draft?: PreviewDraft
    private draftTimer?: ReturnType<typeof setTimeout>

    constructor(
        private readonly panel: vscode.WebviewPanel,
        private input: OpenPreviewPanel,
        remove: () => void,
    ) {
        const receiver = panel.webview.onDidReceiveMessage((message: unknown) => {
            if (!message || typeof message !== "object" || !("kind" in message)) return
            void this.enqueue(() => this.receive(message as Record<string, unknown>))
        })
        panel.onDidDispose(() => {
            this.closed = true
            receiver.dispose()
            void this.enqueue(async () => {
                try {
                    await this.flushDraft()
                } finally {
                    remove()
                }
            })
        })
        panel.webview.html = uiPreviewDocument(this.channel)
    }

    async reveal(input: OpenPreviewPanel): Promise<boolean> {
        const result = this.pending.then(async () => {
            if (this.closed) return false
            await this.flushDraft()
            if (this.closed) return false
            this.input = input
            this.panel.reveal()
            if (this.ready) await this.show(input.versionId, { runWhenReady: input.runWhenReady })
            return !this.closed
        })
        this.pending = result.then(
            () => undefined,
            (error) => this.report(error),
        )
        return result
    }

    close(): void {
        this.panel.dispose()
    }

    private async receive(message: Record<string, unknown>): Promise<void> {
        if (this.closed && message.kind !== "edit") return
        if (message.kind === "ready") {
            if (this.ready) return
            this.ready = true
            await this.show(this.input.versionId, { runWhenReady: this.input.runWhenReady })
            return
        }
        const current = this.snapshot
        if (!current || message.epoch !== this.epoch) return
        if (message.kind === "continueVersion") {
            await this.input.continueWith(current.revision.versionId)
            await this.status(previewLabels(this.input.language).continued)
            return
        }
        if (message.kind === "edit") {
            if (typeof message.path === "string" && typeof message.content === "string" && this.input.previews.isWritable()) {
                this.edit(current, message.path, message.content)
            }
            return
        }
        await this.flushDraft()
        if (message.kind === "select" && typeof message.versionId === "string" && current.versions.includes(message.versionId)) {
            await this.show(message.versionId)
        } else if (message.kind === "draft" && current.draft && current.versions.includes(current.draft.baseId)) {
            await this.show(current.draft.baseId)
        } else if (message.kind === "publish") {
            await this.publish(current, message.derive === true)
        }
    }

    private async publish(current: Snapshot, derive: boolean): Promise<void> {
        if (!this.input.previews.isWritable()) throw new PreviewError("read_only", "Preview ownership changed.")
        const draft = current.draft
        if (!draft || draft.baseId !== current.revision.versionId) {
            await this.show(current.revision.versionId)
            return
        }
        const originals = new Map(current.files.map(({ path, content }) => [path, content]))
        const edits = draft.files
            .filter(({ path, content }) => originals.get(path) !== content)
            .map(({ path, content }) => ({ kind: "replace", path, content }))
        if (!edits.length) {
            await this.show(current.revision.versionId)
            return
        }
        const saved = await this.input.previews.commit(
            { kind: "update", previewId: current.revision.previewId, baseId: draft.baseId, derive, edits },
            `preview-editor:${randomUUID()}`,
        )
        await this.show(saved.versionId, { afterPublish: true })
    }

    private async show(versionId: string, display: { afterPublish?: boolean; runWhenReady?: () => boolean } = {}): Promise<void> {
        const ref = { previewId: this.input.previewId, versionId }
        const snapshot = await this.input.previews.editorSnapshot(ref)
        if (display.afterPublish && snapshot.draft) {
            try {
                const rebased = { previewId: ref.previewId, baseId: versionId, files: snapshot.files }
                await this.input.previews.saveDraft(rebased)
                snapshot.draft = rebased
            } catch (error) {
                Logger.warn("Could not rebase the working copy after publishing the preview", error)
            }
        }
        if (this.closed) return
        this.input = { ...this.input, versionId, runWhenReady: undefined }
        this.snapshot = snapshot
        const writable = this.input.previews.isWritable()
        const draft = writable ? snapshot.draft : undefined
        const { continued: _continued, requestFailed: _requestFailed, ...labels } = previewLabels(this.input.language)
        const format = standaloneFormat(snapshot.revision)
        await this.send({
            kind: "document",
            epoch: ++this.epoch,
            title: snapshot.revision.title,
            framework: snapshot.revision.framework,
            media: format && { format, src: mediaSource(format, snapshot.files[0].content) },
            run: display.runWhenReady?.() === true,
            versionId,
            versions: snapshot.versions,
            files: snapshot.files,
            draftBaseId: draft?.baseId,
            draftFiles: draft?.baseId === versionId ? draft.files : undefined,
            writable,
            labels,
        })
    }

    private edit(snapshot: Snapshot, path: string, content: string): void {
        const revision = snapshot.revision
        const files = this.draft?.files ?? (snapshot.draft?.baseId === revision.versionId ? snapshot.draft.files : snapshot.files)
        if (!files.some((file) => file.path === path)) return
        // A different version has its own working state; do not silently replace an older draft.
        if (snapshot.draft && snapshot.draft.baseId !== revision.versionId) return
        this.draft = {
            previewId: revision.previewId,
            baseId: revision.versionId,
            files: files.map((file) => (file.path === path ? { path, content } : file)),
        }
        clearTimeout(this.draftTimer)
        this.draftTimer = setTimeout(() => void this.enqueue(() => this.flushDraft()), DRAFT_DELAY_MS)
    }

    private async flushDraft(): Promise<void> {
        clearTimeout(this.draftTimer)
        this.draftTimer = undefined
        const draft = this.draft
        if (!draft) return
        await this.input.previews.saveDraft(draft)
        this.draft = undefined
        if (this.snapshot) this.snapshot.draft = draft
    }

    private async send(message: object): Promise<void> {
        if (this.closed) return
        try {
            await this.panel.webview.postMessage({ ...message, channel: this.channel })
        } catch (error) {
            if (!this.closed) Logger.warn("Failed to send a UI preview editor message", error)
        }
    }

    private async report(error: unknown): Promise<void> {
        const code = error instanceof PreviewError ? error.code : "unavailable"
        if (this.closed) {
            Logger.warn(`Failed to finish a closing UI preview request (${code})`)
            return
        }
        await this.status(previewLabels(this.input.language).requestFailed(code))
    }

    private status(text: string): Promise<void> {
        return this.send({ kind: "status", epoch: this.epoch, text, writable: this.input.previews.isWritable() })
    }

    private enqueue(work: () => Promise<void>): Promise<void> {
        this.pending = this.pending.then(work).catch((error) => this.report(error))
        return this.pending
    }
}
