import type { ToolUse } from "@core/assistant-message"
import { formatResponse } from "@core/prompts/responses"
import { parsePreviewRead, previewLines } from "@core/ui-preview/PreviewCall"
import { DlineDefaultTool } from "@shared/tools"
import type { ToolHandlerResult } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import { failPreview, previewErrorCode } from "./preview-failure"

export class ReadUiPreviewToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.READ_UI_PREVIEW

    getDescription(): string {
        return `[${this.name}]`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        if (config.isSubagentExecution || !config.previews) return failPreview("unavailable")
        const request = parsePreviewRead(block.params)
        if (!request) return failPreview("invalid_input")
        const signal = config.taskState.operationSignal
        try {
            signal.throwIfAborted()
            if (!request.file) {
                const { files, ...metadata } = await config.previews.read(request.ref)
                signal.throwIfAborted()
                return formatResponse.previewResult({ ...metadata, files: files.map(({ path, bytes }) => ({ path, bytes })) })
            }
            const { path, start, end } = request.file
            const file = await config.previews.readFile(request.ref, path)
            signal.throwIfAborted()
            return formatResponse.previewResult({ ...request.ref, path, ...previewLines(file.content, start, end) })
        } catch (error) {
            return failPreview(previewErrorCode(error, signal))
        }
    }
}
