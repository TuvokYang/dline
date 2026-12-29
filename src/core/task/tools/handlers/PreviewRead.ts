import type { ToolUse } from "@core/assistant-message"
import { parsePreviewRead, previewLines } from "@core/preview/PreviewCall"
import { formatResponse } from "@core/prompts/responses"
import { DlineDefaultTool } from "@shared/tools"
import { type ToolHandlerResult, toolSuccess } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import { failPreview, previewErrorCode } from "./preview-failure"

/** Recorded read-only calls cannot be reinterpreted as a publication. */
export class ReadPreviewToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.LEGACY_READ_PREVIEW
    readonly execute = readPreview

    getDescription(): string {
        return `[${DlineDefaultTool.PREVIEW}]`
    }
}

export async function readPreview(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
    if (config.isSubagentExecution || !config.previews) return failPreview("unavailable")
    const request = parsePreviewRead(block.params)
    if (!request) return failPreview("invalid_input")
    const signal = config.taskState.operationSignal
    try {
        signal.throwIfAborted()
        if (!request.file) {
            const { files, ...metadata } = await config.previews.read(request.ref)
            signal.throwIfAborted()
            const response = formatResponse.previewResult({
                ...metadata,
                files: files.map(({ path, bytes }) => ({ path, bytes })),
            })
            return toolSuccess(response)
        }
        const { path, start, end } = request.file
        const file = await config.previews.readFile(request.ref, path)
        signal.throwIfAborted()
        return toolSuccess(formatResponse.previewResult({ ...request.ref, path, ...previewLines(file.content, start, end) }))
    } catch (error) {
        return failPreview(previewErrorCode(error, signal))
    }
}
