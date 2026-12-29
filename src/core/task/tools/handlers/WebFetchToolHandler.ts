import { getPrompt } from "@core/prompts/i18n"
import { saveTaskPdf } from "@core/storage/task-temp"
import { UiSayTool } from "@shared/ExtensionMessage"
import { PDF_MEDIA_TYPE } from "@shared/input-semantics/media-types"
import type { ClineUserAttachedDocumentBlock } from "@shared/messages/content"
import { DlineDefaultTool } from "@shared/tools"
import { telemetryService } from "@/services/telemetry"
import { BrowserWebFetchProvider, type LocalWebFetchProvider } from "@/services/web-fetch/LocalWebFetchProvider"
import { PdfFetchError } from "@/services/web-fetch/PdfResponse"
import { ToolUse } from "../../../assistant-message"
import { formatResponse } from "../../../prompts/responses"
import { type ToolHandlerResult, toolSuccess, withToolDocuments } from "../ToolExecutionResult"
import type { IFullyManagedTool } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import type { StronglyTypedUIHelpers } from "../types/UIHelpers"
import { NO_TOOL_RESULT } from "../utils/ToolResultUtils"

function cancellationError(signal: AbortSignal): Error {
    return signal.reason instanceof Error ? signal.reason : new Error("Web fetch operation was cancelled")
}

function throwIfCancelled(signal: AbortSignal): void {
    if (signal.aborted) {
        throw cancellationError(signal)
    }
}

export class WebFetchToolHandler implements IFullyManagedTool {
    readonly name = DlineDefaultTool.WEB_FETCH

    constructor(private readonly provider: LocalWebFetchProvider = new BrowserWebFetchProvider()) {}

    getDescription(block: ToolUse): string {
        return `[${block.name} for '${block.params.url}']`
    }

    async handlePartialBlock(block: ToolUse, uiHelpers: StronglyTypedUIHelpers): Promise<void> {
        const url = block.params.url || ""
        const normalizedUrl = uiHelpers.removeClosingTag(block, "url", url)
        if (!normalizedUrl.trim()) return
        const sharedMessageProps: UiSayTool = {
            tool: "webFetch",
            path: normalizedUrl,
            content: `Fetching URL: ${normalizedUrl}`,
            operationIsLocatedInWorkspace: false, // web_fetch is always external
            webFetch: {
                schemaVersion: 1,
                status: "running",
                url: normalizedUrl,
            },
        } satisfies UiSayTool

        const partialMessage = JSON.stringify(sharedMessageProps)

        await uiHelpers.say("tool", partialMessage, undefined, undefined, true, block.ts)
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        const operationSignal = config.taskState.operationSignal
        let terminalMessage: UiSayTool | undefined
        let failureWritten = false
        const writeFailure = async (message: string): Promise<void> => {
            if (operationSignal.aborted || failureWritten || !terminalMessage?.webFetch) return
            const failedMessage: UiSayTool = {
                ...terminalMessage,
                content: `Web fetch failed: ${message}`,
                webFetch: {
                    ...terminalMessage.webFetch,
                    status: "failed",
                    error: message,
                },
            }
            await config.callbacks.say("tool", JSON.stringify(failedMessage), undefined, undefined, false, block.ts)
            failureWritten = true
        }

        try {
            const url: string | undefined = block.params.url

            const provider = config.api.getProviderId?.()

            // Web Fetch follows the request-frozen global Web Tools switch. A restored
            // approval from before request scopes existed falls back to the live setting.
            const webToolsEnabled =
                config.webToolsEnabled ?? config.services.stateManager.getGlobalSettingsKey("clineWebToolsEnabled") === true
            if (!webToolsEnabled) {
                return formatResponse.toolError(getPrompt("toolHandlers", "webToolsDisabled"))
            }
            // The local executor runs only on the local route. While the provider hosts
            // fetch, or the mode leaves no fetch route at all, a local call is refused
            // rather than silently bypassing the frozen route. A restored approval with
            // no request scope carries no plan and keeps its original local behavior.
            const webFetchRoute = config.webSearchRoutingPlan?.webFetchRoute
            if (webFetchRoute !== undefined && webFetchRoute !== "local") {
                return formatResponse.toolError(getPrompt("toolHandlers", "webFetchNotRoutedLocally"))
            }

            // Validate required parameters
            if (!url) {
                config.taskState.consecutiveMistakeCount++
                return await config.callbacks.sayAndCreateMissingParamError(this.name, "url", undefined, block.ts)
            }
            config.taskState.consecutiveMistakeCount = 0

            // Create message for approval
            const sharedMessageProps: UiSayTool = {
                tool: "webFetch",
                path: url,
                content: `Fetching URL: ${url}`,
                operationIsLocatedInWorkspace: false,
                webFetch: {
                    schemaVersion: 1,
                    status: "running",
                    url,
                },
            }
            terminalMessage = sharedMessageProps
            const completeMessage = JSON.stringify(sharedMessageProps)

            await config.callbacks.say("tool", completeMessage, undefined, undefined, false, block.ts)
            telemetryService.captureToolUsage(
                config.ulid ?? "",
                "web_fetch",
                config.api.getModel().id,
                provider ?? "",
                config.admissionOutcome === undefined,
                true,
                undefined,
                block.isNativeToolCall,
            )

            // Run PreToolUse hook after approval but before execution
            try {
                const { ToolHookUtils } = await import("../utils/ToolHookUtils")
                await ToolHookUtils.runPreToolUseIfEnabled(config, block, { beforeTaskCancellation: writeFailure })
            } catch (error) {
                const { PreToolUseHookCancellationError } = await import("@core/hooks/PreToolUseHookCancellationError")
                if (error instanceof PreToolUseHookCancellationError) {
                    await writeFailure(error.message)
                    return formatResponse.toolDenied()
                }
                throw error
            }

            throwIfCancelled(operationSignal)
            const prompt = this.provider.supportsPrompt ? block.params.prompt : undefined
            const pdfLimits = config.isSubagentExecution ? undefined : config.api.getDocumentInputLimits?.()
            const result = await this.provider.fetch({
                url,
                signal: operationSignal,
                ...(pdfLimits ? { pdfLimits } : {}),
                ...(prompt === undefined ? {} : { prompt }),
            })
            throwIfCancelled(operationSignal)
            let content: string
            const documents: ClineUserAttachedDocumentBlock[] = []
            if ("pdf" in result) {
                if (!pdfLimits) throw new PdfFetchError("pdfUnsupported")
                const { bytes, pageCount } = result.pdf
                const name = await saveTaskPdf(config.taskId, bytes, operationSignal).catch(() => {
                    throw new PdfFetchError("pdfStorage")
                })
                throwIfCancelled(operationSignal)
                documents.push({
                    type: "attached_document",
                    path: name,
                    media_type: PDF_MEDIA_TYPE,
                    byte_length: bytes.byteLength,
                    page_count: pageCount,
                    data: bytes.toString("base64"),
                    fallback_text: getPrompt("webFetch", "pdfUnavailable"),
                })
                content = `${name}: ${getPrompt("webFetch", "pdfReceipt")}`
            } else {
                content = result.content
            }
            const completedMessage: UiSayTool = {
                ...sharedMessageProps,
                content: `Fetched URL: ${result.url}`,
                webFetch: {
                    schemaVersion: 1,
                    status: "completed",
                    source: result.source,
                    url: result.url,
                    statusCode: result.statusCode,
                    content: documents[0]?.path ?? content,
                },
            }
            await config.callbacks.say("tool", JSON.stringify(completedMessage), undefined, undefined, false, block.ts)
            const response = formatResponse.toolResult(JSON.stringify({ url: result.url, source: result.source, content }))
            // A browser can extract a readable error page even though the server rejected the request.
            if (result.statusCode !== undefined && result.statusCode >= 400) return withToolDocuments(response, documents)
            return toolSuccess(response, documents)
        } catch (error) {
            if (operationSignal.aborted) {
                return NO_TOOL_RESULT
            }
            if (error instanceof PdfFetchError) {
                const reason = getPrompt("webFetch", error.reason)
                await writeFailure(reason)
                return formatResponse.toolError(reason)
            }
            const message = error instanceof Error ? error.message : String(error)
            await writeFailure(message)
            return `Error fetching web content: ${message}`
        }
    }
}
