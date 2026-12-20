import type { ToolUse } from "@core/assistant-message"
import { formatResponse } from "@core/prompts/responses"
import { parsePreviewRender, parsePreviewRun } from "@core/ui-preview/PreviewCall"
import { videoFormat } from "@core/ui-preview/PreviewData"
import type { PreviewCommit } from "@core/ui-preview/PreviewRevisions"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { DlineDefaultTool } from "@shared/tools"
import { inlinePreview, standaloneFormat, type UiPreviewMessage } from "@shared/ui-preview"
import type { ToolHandlerResult } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import { failPreview, previewErrorCode } from "./preview-failure"
import { previewFile } from "./preview-file"

async function showPreview(config: TaskConfig, block: ToolUse, uiPreview: UiPreviewMessage) {
    const row: UiSayTool = { tool: "uiPreview", uiPreview }
    // A chat write cannot undo a published revision or replace the original failure.
    await config.callbacks.say("tool", JSON.stringify(row), undefined, undefined, false, block.ts).catch(() => undefined)
}

export class RenderUiToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.PREVIEW

    getDescription(block?: ToolUse): string {
        if (block?.params.path) return `[${this.name}] ${block.params.path}`
        return parsePreviewRun(block?.params.run) === true ? `[${this.name}] run=true` : `[${this.name}]`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        if (config.isSubagentExecution || !config.previews) return failPreview("unavailable")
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
            return formatResponse.previewResult({ status: "linked", ...preview })
        }
        const entry = mediaFormat ? commit.files[0] : commit.files.find((file) => file.path === "index.html")
        const sourcePath = request.file ?? (block.params.change !== undefined ? entry?.path : undefined)
        await showPreview(config, block, { ...preview, sourcePath, inline: inlinePreview(preview, commit.files) })
        if (!request.run) return formatResponse.previewResult({ status: "saved", ...preview, parentId })
        // A recovered or replayed commit may report its existing revision but never start it again.
        const requested =
            commit.created &&
            !signal?.aborted &&
            (await config.callbacks.runPreview?.({ previewId, versionId }, signal).catch(() => false))
        return formatResponse.previewResult({
            status: "saved",
            ...preview,
            parentId,
            run: requested ? "requested" : "not_started",
        })
    }
}
