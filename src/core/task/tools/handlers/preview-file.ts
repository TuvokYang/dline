import type { FileHandle } from "node:fs/promises"
import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import { previewDocument } from "@core/ui-preview/PreviewCall"
import { FILE_BYTES, PreviewError, type Publication, videoFormat } from "@core/ui-preview/PreviewData"
import { withPreviewFile } from "@core/ui-preview/WorkspacePreview"
import type { TaskConfig } from "../types/TaskConfig"
import { ToolHookUtils } from "../utils/ToolHookUtils"

/** Only a path supplied to an approved tool can create a workspace video reference. */
export async function previewFile(config: TaskConfig, block: ToolUse, file: string): Promise<Publication> {
    const signal = config.taskState.operationSignal
    return withPreviewFile<Publication>(
        {
            cwd: config.cwd,
            isMultiRootEnabled: config.isMultiRootEnabled,
            workspaceManager: config.workspaceManager,
            canRead: (name) => config.services.ignoreController.validateAccess(name, "read"),
        },
        file,
        signal,
        async ({ handle, targetHash }) => {
            if (videoFormat(file)) return { kind: "link_video", video: { path: file, targetHash } }
            return captureDocument(handle, file, signal)
        },
        { beforeRead: () => ToolHookUtils.runPreToolUseIfEnabled(config, block) },
    )
}

async function captureDocument(handle: FileHandle, file: string, signal: AbortSignal) {
    const buffer = Buffer.alloc(FILE_BYTES + 1)
    let length = 0
    while (length < buffer.length) {
        signal.throwIfAborted()
        const { bytesRead } = await handle.read(buffer, length, buffer.length - length)
        if (!bytesRead) break
        length += bytesRead
    }
    const bytes = buffer.subarray(0, length)
    const content =
        path.extname(file).toLowerCase() === ".png"
            ? `data:image/png;base64,${bytes.toString("base64")}`
            : new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    const change = previewDocument(content, path.basename(file).slice(0, 120))
    if (!length || !change) throw new PreviewError("invalid_input", "Unsupported preview content or size.")
    return change
}
