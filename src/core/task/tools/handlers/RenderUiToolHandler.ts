import type { ToolUse } from "@core/assistant-message"
import { formatResponse } from "@core/prompts/responses"
import { parsePreviewRender, parsePreviewRun } from "@core/ui-preview/PreviewCall"
import type { UiSayTool } from "@shared/ExtensionMessage"
import { DlineDefaultTool } from "@shared/tools"
import { standaloneFormat } from "@shared/ui-preview"
import type { ToolHandlerResult } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import { failPreview, previewErrorCode } from "./preview-failure"

export class RenderUiToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.PREVIEW

    getDescription(block?: ToolUse): string {
        return parsePreviewRun(block?.params.run) === true ? `[${this.name}] run=true` : `[${this.name}]`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        if (config.isSubagentExecution || !config.previews) return failPreview("unavailable")
        const request = parsePreviewRender(block.params)
        if (!request) return failPreview("invalid_input")
        const signal = config.taskState.operationSignal
        let commit: Awaited<ReturnType<NonNullable<TaskConfig["previews"]>["commitWithOutcome"]>>
        try {
            commit = await config.previews.commitWithOutcome(request.change, block.dline_tid, signal)
        } catch (error) {
            return failPreview(previewErrorCode(error, signal))
        }
        const { previewId, versionId, parentId, title, framework } = commit.revision
        const preview = { previewId, versionId, title, framework, mediaFormat: standaloneFormat(commit.revision) }
        const row: UiSayTool = { tool: "uiPreview", uiPreview: preview }
        // The source revision is already public; a failed chat write cannot undo it.
        await config.callbacks.say("tool", JSON.stringify(row), undefined, undefined, false, block.ts).catch(() => undefined)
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
