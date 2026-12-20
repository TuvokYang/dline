import { resolveInstanceLayout } from "@core/storage/instance"
import { PreviewError, videoFormat } from "@core/ui-preview/PreviewData"
import { PreviewService } from "@core/ui-preview/PreviewService"
import { type PreviewSource, withPreviewFile } from "@core/ui-preview/WorkspacePreview"
import { isMultiRootEnabled } from "@core/workspace/multi-root-utils"
import type { VideoRequest } from "@shared/ui-preview"
import type { Controller } from ".."
import { currentOpening } from "./opened-task"

export interface PlaybackSource {
    readonly format: "mp4" | "webm"
    readonly signal: AbortSignal
    read(signal: AbortSignal, consume: (source: PreviewSource) => Promise<void>): Promise<void>
}

function denied(): never {
    throw new PreviewError("path_denied", "This opening cannot play the requested video.")
}

/** Pin only the approved location, never a handle, bytes or a caller-supplied path. */
export async function openVideo(controller: Controller, request: VideoRequest, view: AbortSignal): Promise<PlaybackSource> {
    const opening = currentOpening(controller, request)
    if (!opening) denied()
    const signal = AbortSignal.any([view, controller.previewSignal(opening)])
    signal.throwIfAborted()
    const { taskId } = opening
    const previews = controller.task?.owners.previews ?? new PreviewService(await resolveInstanceLayout({ taskId }), taskId)
    const { previewId, versionId } = request
    const link = await previews.readVideo({ previewId, versionId })
    const format = videoFormat(link.path)
    if (!format) denied()
    signal.throwIfAborted()

    return {
        signal,
        format,
        async read(attempt, consume) {
            const active = AbortSignal.any([signal, attempt])
            active.throwIfAborted()
            if (controller.currentOpening() !== opening) denied()
            const workspaceManager = await controller.ensureWorkspaceManager()
            const cwd = workspaceManager?.getPrimaryRoot()?.path
            if (!workspaceManager || !cwd) denied()
            active.throwIfAborted()
            const ignore = await controller.ensureIgnoreController(cwd)
            const canRead = (name: string) =>
                !active.aborted &&
                controller.currentOpening() === opening &&
                controller.getWorkspaceManager() === workspaceManager &&
                workspaceManager.getPrimaryRoot()?.path === cwd &&
                controller.getIgnoreController() === ignore &&
                ignore.validateAccess(name, "read")
            const workspace = { cwd, workspaceManager, isMultiRootEnabled: isMultiRootEnabled(controller.stateManager), canRead }
            await withPreviewFile(workspace, link.path, active, consume, link)
        },
    }
}
