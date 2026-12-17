import { resolveInstanceLayout } from "@core/storage/instance"
import type { RevisionRef } from "@core/ui-preview/PreviewRevisions"
import { PreviewService } from "@core/ui-preview/PreviewService"
import type { Empty } from "@shared/proto/dline/common"
import type { OpenUiPreviewRequest } from "@shared/proto/dline/task"
import { resolveUiLanguage } from "@shared/UiLanguage"
import { standaloneFormat } from "@shared/ui-preview"
import { HostProvider } from "@/hosts/host-provider"
import { HostRegistryInfo } from "@/registry"
import type { Controller } from ".."
import { sendAddToInputEvent } from "../ui/subscribeToAddToInput"
import { currentOpening, type TaskOpening, type TaskOpeningRequest } from "./opened-task"

export async function openUiPreview(controller: Controller, request: OpenUiPreviewRequest): Promise<Empty> {
    const opening = currentOpening(controller, request)
    if (!opening) throw new Error("UI preview requires a current Task.")
    const { taskId } = opening
    const previews = controller.task?.owners.previews ?? new PreviewService(await resolveInstanceLayout({ taskId }), taskId)
    if (!(await showPreview(controller, opening, previews, { previewId: request.previewId, versionId: request.versionId }))) {
        throw new Error("The current Task could not show this preview.")
    }
    return {}
}

export async function runUiPreview(
    controller: Controller,
    request: TaskOpeningRequest,
    ref: RevisionRef,
    signal?: AbortSignal,
): Promise<boolean> {
    const opening = currentOpening(controller, request)
    const previews = controller.task?.owners.previews
    if (!opening || !previews) return false
    const canRun = () => !signal?.aborted && previews.isWritable() && controller.currentOpening() === opening
    return canRun() && showPreview(controller, opening, previews, ref, canRun)
}

async function showPreview(
    controller: Controller,
    opening: TaskOpening,
    previews: PreviewService,
    ref: RevisionRef,
    runWhenReady?: () => boolean,
): Promise<boolean> {
    const host = HostProvider.get().openPreviewPanel
    if (!host) return false
    const revision = await previews.read(ref)
    if (controller.currentOpening() !== opening) return false
    const hasPage = revision.framework === "html" && revision.files.some(({ path }) => path === "index.html")
    if (runWhenReady && ((!hasPage && !standaloneFormat(revision)) || !runWhenReady())) return false
    const language = resolveUiLanguage(controller.stateManager.getUiLanguagePreference(), HostRegistryInfo.get()?.displayLanguage)
    await host({
        ...ref,
        taskId: opening.taskId,
        title: revision.title,
        previews,
        language,
        runWhenReady,
        continueWith: async (versionId) => {
            const selected = await previews.read({ previewId: ref.previewId, versionId })
            if (controller.currentOpening() !== opening) throw new Error("Return to this Task before continuing the UI preview.")
            await sendAddToInputEvent(controller, `preview_id: ${selected.previewId}\nversion_id: ${selected.versionId}`)
        },
    })
    return true
}
