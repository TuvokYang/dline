import path from "node:path"
import { PreviewService } from "@core/preview/PreviewService"
import { resolveInstanceLayout } from "@core/storage/instance"
import { previewBytes } from "@shared/preview"
import type { Empty } from "@shared/proto/dline/common"
import type { OpenPreviewRequest } from "@shared/proto/dline/task"
import { writeFileAtomic } from "@shared/storage/atomic-file"
import { resolveUiLanguage } from "@shared/UiLanguage"
import { HostProvider } from "@/hosts/host-provider"
import { HostRegistryInfo } from "@/registry"
import type { Controller } from ".."
import { sendAddToInputEvent } from "../ui/subscribeToAddToInput"
import { currentOpening } from "./opened-task"

export async function openPreview(controller: Controller, request: OpenPreviewRequest): Promise<Empty> {
    const opening = currentOpening(controller, request)
    if (!opening) throw new Error("A preview requires a current Task.")
    const host = HostProvider.get().openPreviewPanel
    if (!host) throw new Error("The current host cannot show this preview.")
    const { taskId } = opening
    const previews = controller.task?.owners.previews ?? new PreviewService(await resolveInstanceLayout({ taskId }), taskId)
    const ref = { previewId: request.previewId, versionId: request.versionId }
    const revision = await previews.read(ref)
    if (controller.currentOpening() !== opening) throw new Error("Return to this Task before opening the preview.")
    const language = resolveUiLanguage(controller.stateManager.getUiLanguagePreference(), HostRegistryInfo.get()?.displayLanguage)
    await host({
        ...ref,
        taskId: opening.taskId,
        title: revision.title,
        previews,
        language,
        saveFile: async (file, previousPath, panelSignal) => {
            const signal = AbortSignal.any([panelSignal, controller.previewSignal(opening)])
            signal.throwIfAborted()
            const bytes = previewBytes(file)
            const extension = path.extname(file.path).slice(1)
            let defaultPath = previousPath
            if (!defaultPath) {
                const manager = await controller.ensureWorkspaceManager()
                const root = manager?.getPrimaryRoot()?.path ?? (await HostProvider.workspace.getWorkspacePaths({})).paths[0]
                if (root) defaultPath = path.join(root, path.basename(file.path))
            }
            signal.throwIfAborted()
            const { selectedPath } = await HostProvider.window.showSaveDialog({
                options: {
                    defaultPath,
                    filters: extension ? { [extension.toUpperCase()]: { extensions: [extension] } } : {},
                },
            })
            if (!selectedPath) return undefined
            if (controller.currentOpening() !== opening) throw new Error("Return to this Task before saving the preview.")
            await writeFileAtomic(selectedPath, bytes, { signal })
            return selectedPath
        },
        continueWith: async (versionId) => {
            const selected = await previews.read({ previewId: ref.previewId, versionId })
            if (controller.currentOpening() !== opening) throw new Error("Return to this Task before continuing the preview.")
            await sendAddToInputEvent(controller, `preview_id: ${selected.previewId}\nversion_id: ${selected.versionId}`)
        },
    })
    return {}
}
