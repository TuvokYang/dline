import type { Controller } from "@core/controller"
import { openVideo } from "@core/controller/task/openVideo"
import { PreviewError, revisionId } from "@core/ui-preview/PreviewData"
import type { VideoCommand, VideoReply, VideoRequest, VideoResult } from "@shared/ui-preview"
import { z } from "zod"
import { serveVideo } from "./VideoServer"

const openRequest = z
    .object({
        type: z.literal("dlineOpenVideo"),
        requestId: z.string().uuid(),
        taskId: z.string().min(1),
        taskInstanceId: z.string().min(1),
        previewId: revisionId,
        versionId: revisionId,
    })
    .strict()

function failure(error: unknown): VideoResult {
    if (error instanceof PreviewError) {
        const { code } = error
        if (code === "path_missing" || code === "path_denied" || code === "file_too_large") return { error: code }
        if (code === "invalid_input") return { error: "unsupported" }
    }
    return { error: "failed" }
}

/** Owned by one Webview binding. Reloads and disposal also cancel pending opens. */
export class VideoChannel {
    private readonly leases = new Map<string, AbortController>()

    constructor(
        private readonly ready: Promise<Controller>,
        private readonly post: (message: VideoReply) => PromiseLike<boolean>,
    ) {}

    handle(message: VideoCommand | { type: string }): boolean {
        if (message.type === "webviewReady") this.dispose()
        if (message.type === "dlineReleaseVideo") {
            if ("requestId" in message) this.leases.get(message.requestId)?.abort()
            return true
        }
        if (message.type !== "dlineOpenVideo") return false
        const request = openRequest.safeParse(message)
        if (request.success && !this.leases.has(request.data.requestId)) void this.open(request.data)
        return true
    }

    dispose(): void {
        for (const lease of this.leases.values()) lease.abort()
        this.leases.clear()
    }

    private async open(request: VideoRequest) {
        const { requestId } = request
        const lease = new AbortController()
        this.leases.set(requestId, lease)
        lease.signal.addEventListener("abort", () => this.leases.delete(requestId), { once: true })
        const reply = async (result: VideoResult) => {
            if (lease.signal.aborted) return
            try {
                if (!(await this.post({ type: "dlineVideo", requestId, result }))) lease.abort()
            } catch {
                // The document disappeared before it could receive its capability.
                lease.abort()
            }
        }
        const failed = (error: unknown) => {
            void reply(failure(error))
            lease.abort()
        }
        try {
            const controller = await this.ready
            lease.signal.throwIfAborted()
            const source = await openVideo(controller, request, lease.signal)
            source.signal.throwIfAborted()
            source.signal.addEventListener("abort", () => lease.abort(), { once: true })
            const url = await serveVideo(source, failed)
            await reply({ format: source.format, url })
        } catch (error) {
            failed(error)
        }
    }
}
