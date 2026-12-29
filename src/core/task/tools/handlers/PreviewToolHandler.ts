import type { ToolUse } from "@core/assistant-message"
import { isPreviewRead, parsePreviewRender } from "@core/preview/PreviewCall"
import { videoFormat } from "@core/preview/PreviewData"
import type { PreviewCommit } from "@core/preview/PreviewRevisions"
import { formatResponse } from "@core/prompts/responses"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { inlinePreview, type PreviewMessage, standaloneFormat } from "@shared/preview"
import { DlineDefaultTool } from "@shared/tools"
import { type ToolHandlerResult, toolSuccess } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import { readPreview } from "./PreviewRead"
import { failPreview, previewErrorCode } from "./preview-failure"
import { previewFile } from "./preview-file"

async function showPreview(config: TaskConfig, block: ToolUse, preview: PreviewMessage) {
    const row: UiSayTool = { tool: "preview", preview }
    // A chat write cannot undo a published revision or replace the original failure.
    await config.callbacks.say("tool", JSON.stringify(row), undefined, undefined, false, block.ts).catch(() => undefined)
}

export class PreviewToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.PREVIEW

    getDescription(block?: ToolUse): string {
        if (block?.params.path) return `[${this.name}] ${block.params.path}`
        return `[${this.name}]`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        if (config.isSubagentExecution || !config.previews) return failPreview("unavailable")
        if (isPreviewRead(block.params)) return readPreview(config, block)
        const request = parsePreviewRender(block.params)
        if (!request) return failPreview("invalid_input")
        const signal = config.taskState.operationSignal
        let commit: PreviewCommit
        try {
            const change = request.file ? await previewFile(config, block, request.file) : request.change
            if (!change) return failPreview("unavailable")
            commit =
                change.kind === "link_video"
                    ? await config.previews.linkVideo(change.video, block.dline_tid, signal)
                    : await config.previews.commitWithOutcome(change, block.dline_tid, signal)
        } catch (error) {
            const code = previewErrorCode(error, signal)
            if (
                !signal.aborted &&
                request.file &&
                videoFormat(request.file) &&
                (code === "path_missing" || code === "path_denied" || code === "file_too_large")
            ) {
                await showPreview(config, block, { videoError: code, path: request.file })
            }
            return failPreview(code)
        }
        const { previewId, versionId, parentId, title, framework, videoPath } = commit.revision
        const mediaFormat = videoPath ? videoFormat(videoPath) : standaloneFormat(commit.revision)
        const preview = { previewId, versionId, title, framework, mediaFormat }
        if (videoPath) {
            await showPreview(config, block, {
                ...preview,
                sourcePath: videoPath,
                inline: { kind: "linked_video", path: videoPath },
            })
            return toolSuccess(formatResponse.previewResult({ status: "linked", ...preview }))
        }
        const entry = mediaFormat ? commit.files[0] : commit.files.find((file) => file.path === "index.html")
        const sourcePath = request.file ?? (block.params.change !== undefined ? entry?.path : undefined)
        await showPreview(config, block, { ...preview, sourcePath, inline: inlinePreview(preview, commit.files) })
        const response = formatResponse.previewResult({
            status: "saved",
            ...preview,
            parentId,
            ...(request.run && { run: "not_started" }),
        })
        return toolSuccess(response)
    }
}
