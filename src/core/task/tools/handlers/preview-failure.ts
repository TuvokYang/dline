import { formatResponse } from "@core/prompts/responses"
import { PreviewError } from "@core/ui-preview/PreviewData"
import type { ToolHandlerResult } from "../ToolExecutionResult"

export function previewErrorCode(error: unknown, signal: AbortSignal): string {
    if (error instanceof PreviewError) return error.code
    return signal.aborted ? "cancelled" : "storage_failed"
}

export function failPreview(code: string): ToolHandlerResult {
    const stage =
        code === "invalid_input" || code === "file_too_large"
            ? "validation"
            : code === "read_only" || code === "unavailable" || code === "path_denied"
              ? "authorization"
              : "execution"
    return { response: formatResponse.toolError(formatResponse.previewError(code)), failure: { stage, code } }
}
