import { randomUUID } from "node:crypto"
import {
    type CompactionWireDiagnosticSnapshot,
    createCompactionWireDiagnosticSnapshot,
    findCompactionWireFirstDivergence,
    hashCompactionDiagnosticValue,
    isCompactionDevDiagnosticsEnabled,
} from "@core/context/context-management/compaction-dev-diagnostics"
import { discoverCodexModels } from "@core/model-registry/remote/codex-models"
import { ModelInfo, OpenAiCodexModelId, openAiCodexDefaultModelId, openAiCodexModels } from "@shared/api"
import { providerFetch } from "@shared/net"
import { buildEffectiveModelInfo } from "@shared/providers/effective-model-info"
import { resolveOpenAIModel } from "@shared/providers/openai-model-info"
import { PERSISTENT_REASONING_EFFORT, thinkingModeFacts } from "@shared/providers/openai-thinking-mode"
import { normalizeOpenAiServiceTier } from "@shared/storage/types"
import OpenAI from "openai"
import type { ChatCompletionTool } from "openai/resources/chat/completions"
import * as os from "os"
import { MessageEvent as UndiciMessageEvent, WebSocket as UndiciWebSocket } from "undici"
import { type OpenAiCodexCredentialContext, openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { resolveOpenAiCodexRuntimeConfig } from "@/integrations/openai-codex/runtime-config"
import { openAiCodexUsageClient, toAccountUsage } from "@/integrations/openai-codex/usage"
import { ExtensionRegistryInfo } from "@/registry"
import { buildExternalBasicHeaders } from "@/services/EnvUtils"
import { ClineStorageMessage, type HostedToolReplayProtocol } from "@/shared/messages/content"
import { ApiFormat, ServerTool, type ThinkingConfig } from "@/shared/proto/dline/models/metadata"
import { Logger } from "@/shared/services/Logger"
import { redactDiagnosticString } from "@/shared/services/logging/safe-diagnostic-value"
import { AccountUsage, type AccountUsageResetResult, ApiHandler, ApiHandlerContext, type ApiRequestOptions } from "../ApiHandler"
import { isOutputLimitExceededError, OutputLimitExceededError } from "../stream/OutputLimitExceededError"
import {
    type OpenAIResponsesSystemPromptPlacement,
    projectOpenAIResponsesPromptCache,
    usesResponsesDeveloperSystemPrompt,
} from "../transform/openai-prompt-cache"
import { convertToOpenAIResponsesInput, declaredResponsesHostedToolNames } from "../transform/openai-response-format"
import { ApiStream } from "../transform/stream"
import { blockingUsageQuota, type UsageLimitExhaustion, usageLimitFromQuota } from "../usage-limit"
import { handleResponsesApiStreamResponse } from "../utils/responses_api_support"
import { openAiCodexModelInfoSaneDefaults } from "./models/openai-codex"
import { CodexPersistentClock } from "./openai-codex/persistent-clock"
import { resolveCodexReasoning } from "./openai-codex/reasoning"
import { canonicalizeOpenAiCodexResponseEvents } from "./openai-codex-response-events"

const SAFE_CODEX_ERROR_CODES = new Set([
    "authentication_error",
    "insufficient_quota",
    "invalid_request_error",
    "invalid_token",
    "previous_response_not_found",
    "provider_failure",
    "rate_limit_exceeded",
    "unauthorized",
    "websocket_closed",
    "websocket_concurrency_limit",
    "websocket_error",
    "websocket_parse_error",
])

/**
 * OpenAiCodexHandler - Uses OpenAI Responses API with OAuth authentication
 *
 * Key differences from OpenAiHandler:
 * - Uses OAuth Bearer tokens instead of API keys
 * - Routes requests to Codex backend (chatgpt.com/backend-api/codex)
 * - Subscription-based pricing (no per-token costs)
 * - Limited model subset
 * - Custom headers for Codex backend
 */
export class OpenAiCodexHandler extends ApiHandler {
    private client?: OpenAI
    private responsesWs: UndiciWebSocket | undefined
    private responsesWsCredentialContext: OpenAiCodexCredentialContext | undefined
    /** The request holding the single websocket slot; each request releases only its own claim. */
    private websocketRequestOwner?: AbortSignal
    // Abort controller for cancelling ongoing requests
    private abortController?: AbortController
    private accountUsageController?: AbortController
    private accountUsageActionController?: AbortController
    private readonly profileId: string
    private runtimeMutationDispose?: () => void
    private latestOrdinaryCodexDiagnostic?: {
        primary: CompactionWireDiagnosticSnapshot
        fallback: CompactionWireDiagnosticSnapshot
    }
    private activeRuntimeOperations = 0
    /** Latches if the Codex backend rejects HTTP requests that omit top-level `instructions`. */
    private codexDeveloperPromptRejected = false
    private readonly runtimeConfig = resolveOpenAiCodexRuntimeConfig()
    private readonly persistentClock = new CodexPersistentClock()

    constructor(private ctx: ApiHandlerContext) {
        super()
        if (!ctx.profile.id?.trim()) throw new Error("OpenAI Codex requires a non-empty Profile ID.")
        this.profileId = ctx.profile.id
    }

    private get config() {
        // Provider config fields are generated from proto as camelCase members.
        return this.ctx.profile.openaiCodex
    }
    private get modelId() {
        return this.ctx.profile.modelId || ""
    }
    private get modelInfo() {
        return this.ctx.profile.modelInfo as ModelInfo | undefined
    }
    private get reasoningConfig() {
        return this.config?.reasoning
    }
    private get serviceTier() {
        return this.config?.serviceTierEnabled === false ? undefined : normalizeOpenAiServiceTier(this.config?.serviceTier)
    }
    private get userAgent(): string {
        return `dline/${ExtensionRegistryInfo.version} (${os.platform()} ${os.release()}; ${os.arch()}) node/${process.version.slice(1)}`
    }

    private recordCodexCompactionDiagnostic(input: {
        requestKind: "ordinary" | "compaction"
        modelId: string
        taskNamespace?: string
        useWebsocketMode: boolean
        primaryBody: Record<string, unknown>
        fallbackBody: Record<string, unknown>
    }): void {
        if (!isCompactionDevDiagnosticsEnabled()) return

        const createSnapshot = (body: Record<string, unknown>) =>
            createCompactionWireDiagnosticSnapshot({
                requestKind: input.requestKind,
                promptCacheKey: String(body.prompt_cache_key ?? ""),
                instructions: body.instructions,
                tools: Array.isArray(body.tools) ? body.tools : [],
                previousResponseId: typeof body.previous_response_id === "string" ? body.previous_response_id : undefined,
                wireInput: body.input,
            })
        const primary = createSnapshot(input.primaryBody)
        const fallback = createSnapshot(input.fallbackBody)
        const ordinaryBaseline = input.requestKind === "ordinary" ? undefined : this.latestOrdinaryCodexDiagnostic
        Logger.debug("[CompactionDiag] openai-codex-wire", {
            requestKind: input.requestKind,
            modelId: input.modelId,
            taskNamespaceHash: hashCompactionDiagnosticValue(input.taskNamespace ?? null),
            useWebsocketMode: input.useWebsocketMode,
            primaryPreviousResponseIdPresent: typeof input.primaryBody.previous_response_id === "string",
            fallbackPreviousResponseIdPresent: typeof input.fallbackBody.previous_response_id === "string",
            primaryPromptCacheKeyHash: primary.promptCacheKeyHash,
            fallbackPromptCacheKeyHash: fallback.promptCacheKeyHash,
            primaryInputCount: primary.inputHashes.length,
            fallbackInputCount: fallback.inputHashes.length,
            ordinaryBaselineAvailable: ordinaryBaseline !== undefined,
            primaryFirstDivergence: ordinaryBaseline
                ? findCompactionWireFirstDivergence(ordinaryBaseline.primary, primary)
                : null,
            fallbackFirstDivergence: ordinaryBaseline
                ? findCompactionWireFirstDivergence(ordinaryBaseline.fallback, fallback)
                : null,
            primaryToFallbackDivergence: findCompactionWireFirstDivergence(primary, fallback),
        })
        if (input.requestKind === "ordinary") this.latestOrdinaryCodexDiagnostic = { primary, fallback }
    }

    private buildCodexHeaders(credential: OpenAiCodexCredentialContext): Record<string, string> {
        const headers: Record<string, string> = {
            originator: "dline",
            "User-Agent": this.userAgent,
            ...(credential.accountId ? { "ChatGPT-Account-Id": credential.accountId } : {}),
            ...buildExternalBasicHeaders(),
        }
        if (this.ctx.workspaceId) {
            headers["session-id"] = this.ctx.workspaceId
        }
        if (this.ctx.ulid) {
            headers["thread-id"] = this.ctx.ulid
            headers["x-client-request-id"] = this.ctx.ulid
        }
        return headers
    }

    private beginRuntimeOperation(): () => void {
        this.activeRuntimeOperations++
        this.ensureRuntimeMutationSubscription()
        let released = false
        return () => {
            if (released) return
            released = true
            this.activeRuntimeOperations--
            this.releaseRuntimeMutationSubscriptionIfIdle()
        }
    }

    private ensureRuntimeMutationSubscription(): void {
        this.runtimeMutationDispose ??= openAiCodexOAuthManager.subscribeToRuntimeMutations((event) => {
            if (event.profileId === this.profileId) this.abort()
        })
    }

    private releaseRuntimeMutationSubscriptionIfIdle(): void {
        const websocketOpen =
            this.responsesWs?.readyState === UndiciWebSocket.OPEN || this.responsesWs?.readyState === UndiciWebSocket.CONNECTING
        if (this.activeRuntimeOperations > 0 || websocketOpen) return
        this.runtimeMutationDispose?.()
        this.runtimeMutationDispose = undefined
    }

    private isSameCredentialContext(
        left: OpenAiCodexCredentialContext | undefined,
        right: OpenAiCodexCredentialContext,
    ): boolean {
        return left?.accessToken === right.accessToken && left.accountId === right.accountId
    }

    private safeErrorStatus(error: unknown): number | undefined {
        if (typeof error !== "object" || error === null || !("status" in error)) return undefined
        const status = (error as { status?: unknown }).status
        return typeof status === "number" && Number.isInteger(status) ? status : undefined
    }

    private safeErrorCode(error: unknown): string | undefined {
        if (typeof error !== "object" || error === null || !("code" in error)) return undefined
        const code = (error as { code?: unknown }).code
        return typeof code === "string" && SAFE_CODEX_ERROR_CODES.has(code) ? code : undefined
    }

    private redactProviderErrorText(value: string): string {
        return redactDiagnosticString(value).replace(
            /(\b(?:access[_-]?token|refresh[_-]?token|id[_-]?token|api[_-]?key|client[_-]?secret|password|account[_-]?payload|chatgpt[_-]?account[_-]?id)\b(?:["']?\s*[:=]\s*["']?))([^"'&,\s}\]]+)/gi,
            "$1[REDACTED]",
        )
    }

    private redactProviderErrorValue(value: unknown, depth = 0): unknown {
        if (typeof value === "string") return this.redactProviderErrorText(value)
        if (value === null || typeof value !== "object" || depth >= 6) return value
        if (Array.isArray(value)) return value.map((entry) => this.redactProviderErrorValue(entry, depth + 1))
        const redacted: Record<string, unknown> = {}
        for (const [key, entry] of Object.entries(value)) {
            const normalizedKey = key.toLowerCase().replaceAll("-", "").replaceAll("_", "")
            redacted[key] = /^(?:accesstoken|refreshtoken|idtoken|apikey|clientsecret|password|authorization|cookie)$/.test(
                normalizedKey,
            )
                ? "[REDACTED]"
                : this.redactProviderErrorValue(entry, depth + 1)
        }
        return redacted
    }

    private getProviderErrorMessage(error: unknown): string {
        let message: string
        if (error instanceof Error && error.message) message = error.message
        else if (typeof error === "string" && error) message = error
        else if (typeof error === "object" && error !== null && "message" in error) {
            const candidate = (error as { message?: unknown }).message
            message = typeof candidate === "string" && candidate ? candidate : JSON.stringify(error)
        } else {
            try {
                message = JSON.stringify(error) || String(error)
            } catch {
                message = String(error)
            }
        }
        return this.redactProviderErrorText(message)
    }

    private toProviderError(error: unknown): Error & { status?: number; code?: string; responseBody?: string } {
        const providerError = new Error(this.getProviderErrorMessage(error)) as Error & {
            status?: number
            code?: string
            responseBody?: string
        }
        const redacted = this.redactProviderErrorValue(error)
        if (typeof redacted === "object" && redacted !== null) Object.assign(providerError, redacted)
        providerError.message = this.getProviderErrorMessage(error)
        return providerError
    }

    private isAuthenticationFailure(error: unknown): boolean {
        if (typeof error === "object" && error !== null) {
            const status = "status" in error ? (error as { status?: unknown }).status : undefined
            if (status === 401) return true
            const code = "code" in error ? (error as { code?: unknown }).code : undefined
            if (typeof code === "string" && /^(?:401|unauthorized|invalid_token|authentication_error)$/i.test(code)) return true
        }
        const message = error instanceof Error ? error.message : String(error)
        return /unauthorized|invalid token|not authenticated|authentication|401/i.test(message)
    }

    private isMissingCodexInstructionsError(error: unknown): boolean {
        const status = this.safeErrorStatus(error)
        if (status !== undefined && status !== 400) return false
        const candidates: string[] = []
        let isValidationCode = status === 400
        if (error instanceof Error && error.message) candidates.push(error.message)
        if (typeof error === "object" && error !== null) {
            const record = error as {
                type?: unknown
                code?: unknown
                message?: unknown
                param?: unknown
                responseBody?: unknown
                detail?: unknown
                error?: { type?: unknown; code?: unknown; message?: unknown; param?: unknown }
            }
            for (const code of [record.type, record.code, record.error?.type, record.error?.code]) {
                if (typeof code === "string" && /^(?:invalid_request_error|missing_required_parameter)$/i.test(code)) {
                    isValidationCode = true
                }
            }
            for (const value of [
                record.message,
                record.param,
                record.responseBody,
                record.detail,
                record.error?.message,
                record.error?.param,
            ]) {
                if (typeof value === "string" && value) candidates.push(value)
            }
        }
        if (!isValidationCode) {
            return candidates.some((text) => /\binstructions\b.*\brequired\b|\bmissing\b.*\binstructions\b/i.test(text))
        }
        return candidates.some((text) => /\binstructions\b/i.test(text))
    }

    override supportsServerTool(tool: ServerTool): boolean {
        if (tool !== ServerTool.WEB_SEARCH) {
            return false
        }
        return this.usesResponsesApi()
    }

    /** Hosted Web Search calls this endpoint ran go back verbatim on later requests, as Codex replays them. */
    override getHostedToolReplayProtocol(): HostedToolReplayProtocol | undefined {
        return this.usesResponsesApi() ? "openai_responses" : undefined
    }

    private usesResponsesApi(): boolean {
        return this.getSelectedApiFormat() === ApiFormat.OPENAI_RESPONSES
    }

    /** Keep the account quota snapshot current through the shared polling policy. */
    override readonly supportsAccountUsagePolling = true

    /** Fetch current ChatGPT Codex quota windows for this OAuth account. */
    override async getAccountUsage(): Promise<AccountUsage | undefined> {
        const releaseRuntime = this.beginRuntimeOperation()
        this.accountUsageController?.abort()
        const controller = new AbortController()
        this.accountUsageController = controller
        try {
            const snapshot = await openAiCodexUsageClient.getUsage(this.profileId, { signal: controller.signal })
            // Only missing credentials suspend polling. An unreadable response must be retried.
            if (!snapshot) return undefined
            return toAccountUsage(snapshot) ?? { currency: "", lastError: "Codex returned no usable account usage data" }
        } finally {
            if (this.accountUsageController === controller) {
                this.accountUsageController = undefined
            }
            releaseRuntime()
        }
    }

    /**
     * Report an exhausted Codex quota window.
     *
     * A 429 alone can be short-term throttling, so a window counts as exhausted
     * only when the account's own usage reading says so.
     */
    override async recognizeUsageLimit(error: unknown): Promise<UsageLimitExhaustion | undefined> {
        const status = this.safeErrorStatus(error)
        const code = this.safeErrorCode(error)
        if (status !== 429 && code !== "rate_limit_exceeded" && code !== "insufficient_quota") return undefined
        let usage: AccountUsage | undefined
        try {
            usage = await this.getAccountUsage()
        } catch {
            return undefined
        }
        const exhausted = blockingUsageQuota(usage, Date.now())
        return exhausted ? usageLimitFromQuota(exhausted, this.getProviderErrorMessage(error)) : undefined
    }

    override async consumeAccountUsageResetCredit(creditId: string): Promise<AccountUsageResetResult> {
        const releaseRuntime = this.beginRuntimeOperation()
        this.accountUsageActionController?.abort()
        const controller = new AbortController()
        this.accountUsageActionController = controller
        try {
            const result = await openAiCodexUsageClient.consumeRateLimitResetCredit(this.profileId, creditId, randomUUID(), {
                signal: controller.signal,
            })
            if (!result) throw new Error("OpenAI Codex authentication is unavailable.")
            return { outcome: result.outcome, quotaTypesReset: result.windowsReset }
        } finally {
            if (this.accountUsageActionController === controller) {
                this.accountUsageActionController = undefined
            }
            releaseRuntime()
        }
    }

    async *createMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools?: ChatCompletionTool[],
        options?: ApiRequestOptions,
    ): ApiStream {
        // One controller per request, published before the first await so a cancel during
        // credential lookup still reaches it. A cancelled request can keep unwinding after a
        // newer one starts, so every step below reads this signal, never the shared field.
        const controller = new AbortController()
        const { signal } = controller
        this.abortController = controller
        const releaseRuntime = this.beginRuntimeOperation()
        try {
            const model = this.getModel()

            // Resolve token and account identity from one Profile-owned snapshot.
            let credential = await openAiCodexOAuthManager.getCredentialContext(this.profileId)
            signal.throwIfAborted()
            if (!credential) {
                throw new Error(
                    "Not authenticated with OpenAI Codex. Please sign in using the OpenAI Codex OAuth flow in settings.",
                )
            }
            const preset = await this.persistentPreset(model.id, credential, options, signal)
            signal.throwIfAborted()
            const persistent = preset && this.persistentClock.guidance(preset, options?.workStartedAt, Date.now())
            const useWebsocketMode = this.shouldUseWebsocketMode(this.getSelectedApiFormat())
            const replayHostedTools = declaredResponsesHostedToolNames(options?.serverTools)
            const { input: primaryInput, previousResponseId } = convertToOpenAIResponsesInput(messages, {
                // Rebuild the active budget from the current root turn rather than repeatedly
                // appending developer reminders to a server-side chain.
                usePreviousResponseId: useWebsocketMode && !persistent,
                replayHostedTools,
            })
            // When chaining with `previous_response_id`, keep a separate complete conversion so
            // WebSocket resets, `previous_response_not_found`, and HTTP fallbacks replay the full
            // conversation history (plus any leading GPT-6.2+ developer prompt) instead of a slice.
            const fullInput = previousResponseId
                ? convertToOpenAIResponsesInput(messages, {
                      usePreviousResponseId: false,
                      replayHostedTools,
                  }).input
                : primaryInput

            // On GPT-6.2+, place the reusable system prompt in a leading `developer` message on
            // full-context requests (initial turns and fallbacks) and inherit it across
            // `previous_response_id` continuations so it is never duplicated into the chain.
            const resolveSystemPromptPlacement = (
                chainPreviousResponseId: string | undefined,
            ): OpenAIResponsesSystemPromptPlacement | undefined => {
                if (this.codexDeveloperPromptRejected) return "instructions"
                if (chainPreviousResponseId && usesResponsesDeveloperSystemPrompt(model.id)) {
                    return "inherited"
                }
                return undefined
            }
            let requestBody = this.buildRequestBody(
                model,
                primaryInput,
                systemPrompt,
                tools,
                previousResponseId,
                options,
                resolveSystemPromptPlacement(previousResponseId),
                persistent,
            )
            let fallbackRequestBody = this.buildRequestBody(
                model,
                fullInput,
                systemPrompt,
                tools,
                undefined,
                options,
                resolveSystemPromptPlacement(undefined),
                persistent,
            )
            this.recordCodexCompactionDiagnostic({
                requestKind: options?.generation?.purpose === "compaction" ? "compaction" : "ordinary",
                modelId: model.id,
                taskNamespace: options?.taskNamespace,
                useWebsocketMode,
                primaryBody: requestBody,
                fallbackBody: fallbackRequestBody,
            })

            // Make the request with retry on auth failure or Codex `instructions`-required rejection.
            let didRefreshAuth = false
            let didFallbackToInstructions = false
            while (true) {
                let emitted = false
                try {
                    for await (const chunk of this.executeRequest(
                        requestBody,
                        fallbackRequestBody,
                        model,
                        credential,
                        useWebsocketMode,
                        signal,
                    )) {
                        emitted = true
                        yield chunk
                    }
                    return
                } catch (error) {
                    if (
                        !signal.aborted &&
                        !emitted &&
                        !didFallbackToInstructions &&
                        requestBody.instructions === undefined &&
                        this.isMissingCodexInstructionsError(error)
                    ) {
                        this.codexDeveloperPromptRejected = true
                        didFallbackToInstructions = true
                        Logger.warn(
                            "OpenAI Codex endpoint rejected omitted top-level instructions; retrying with top-level instructions.",
                        )
                        requestBody = this.buildRequestBody(
                            model,
                            primaryInput,
                            systemPrompt,
                            tools,
                            previousResponseId,
                            options,
                            "instructions",
                            persistent,
                        )
                        fallbackRequestBody = this.buildRequestBody(
                            model,
                            fullInput,
                            systemPrompt,
                            tools,
                            undefined,
                            options,
                            "instructions",
                            persistent,
                        )
                        continue
                    }
                    if (!signal.aborted && this.isAuthenticationFailure(error)) {
                        if (!didRefreshAuth) {
                            didRefreshAuth = true
                            const refreshed = await openAiCodexOAuthManager.forceRefreshCredentialContext(this.profileId)
                            signal.throwIfAborted()
                            if (refreshed) {
                                credential = refreshed
                                continue
                            }
                        }
                        throw Object.assign(new Error("Not authenticated with OpenAI Codex. Sign in to this Profile again."), {
                            status: 401,
                        })
                    }
                    if (isOutputLimitExceededError(error)) throw error
                    throw this.toProviderError(error)
                }
            }
        } finally {
            if (this.abortController === controller) this.abortController = undefined
            releaseRuntime()
        }
    }

    private async persistentPreset(
        modelId: string,
        credential: OpenAiCodexCredentialContext,
        options: ApiRequestOptions | undefined,
        signal: AbortSignal,
    ): Promise<ThinkingConfig | undefined> {
        if (
            this.reasoningConfig?.effort !== PERSISTENT_REASONING_EFFORT ||
            options?.generation?.purpose === "compaction" ||
            options?.retryOwner === "subagent"
        ) {
            return undefined
        }
        const models = await discoverCodexModels(this.profileId, credential, { signal })
        const capabilities = models[modelId]?.capabilities
        if (
            !this.usesResponsesApi() ||
            !thinkingModeFacts(capabilities).persistentSupported ||
            this.config?.capabilities?.supportsReasoning === false ||
            this.config?.capabilities?.thinking?.supported === false ||
            this.config?.capabilities?.thinking?.persistentSupported === false
        ) {
            throw Object.assign(
                new Error("Persistent reasoning is not available for this model on the current OpenAI Codex account."),
                { status: 400 },
            )
        }
        return capabilities?.thinking
    }

    private shouldUseWebsocketMode(apiFormat: ApiFormat = this.getSelectedApiFormat()): boolean {
        return apiFormat === ApiFormat.OPENAI_RESPONSES && this.config?.websocketEnabled === true
    }

    private buildRequestBody(
        model: { id: string; info: ModelInfo },
        formattedInput: any,
        systemPrompt: string,
        tools?: ChatCompletionTool[],
        previousResponseId?: string,
        options?: ApiRequestOptions,
        systemPromptPlacement?: OpenAIResponsesSystemPromptPlacement,
        persistent?: string,
    ): any {
        const reasoning = resolveCodexReasoning(model.info.capabilities, this.reasoningConfig, persistent !== undefined)
        const includeReasoning = reasoning.enabled
        const hostedWebSearch = options?.serverTools?.includes(ServerTool.WEB_SEARCH) === true
        const responseTools: OpenAI.Responses.Tool[] = (tools ?? [])
            .filter((tool) => tool.type === "function")
            .filter((tool) => !hostedWebSearch || tool.function.name !== "web_search")
            .map((tool) => ({
                type: "function" as const,
                name: tool.function.name,
                description: tool.function.description,
                parameters: tool.function.parameters ?? null,
                strict: tool.function.strict ?? true,
            }))
        if (hostedWebSearch) responseTools.push({ type: "web_search" })
        const input = formattedInput as OpenAI.Responses.ResponseInput
        const budgetMessage: OpenAI.Responses.EasyInputMessage | undefined = persistent
            ? { type: "message", role: "developer", content: [{ type: "input_text", text: persistent }] }
            : undefined
        const promptCache = projectOpenAIResponsesPromptCache({
            modelId: model.id,
            systemPrompt,
            input: budgetMessage ? [...input, budgetMessage] : input,
            tools: responseTools,
            taskNamespace: options?.taskNamespace,
            ...(systemPromptPlacement ? { systemPromptPlacement } : {}),
        })
        const include = [
            ...(includeReasoning ? ["reasoning.encrypted_content"] : []),
            ...(hostedWebSearch ? ["web_search_call.results", "web_search_call.action.sources"] : []),
        ]

        return {
            model: model.id,
            ...(promptCache.instructions === undefined ? {} : { instructions: promptCache.instructions }),
            input: promptCache.input,
            prompt_cache_key: promptCache.promptCacheKey,
            stream: true,
            store: false,
            ...(responseTools.length > 0 ? { tools: responseTools } : {}),
            ...(this.serviceTier ? { service_tier: this.serviceTier } : {}),
            ...(previousResponseId ? { previous_response_id: previousResponseId } : {}),
            // The ChatGPT Codex Responses endpoint rejects `max_output_tokens`.
            // Compaction still uses its output cap for local fitting and budgeting,
            // but the transport must omit this unsupported request parameter.
            ...(include.length > 0 ? { include } : {}),
            ...(reasoning.reasoning ? { reasoning: reasoning.reasoning } : {}),
        }
    }

    private async *executeRequest(
        requestBody: any,
        fallbackRequestBody: any,
        model: { id: string; info: ModelInfo },
        credential: OpenAiCodexCredentialContext,
        useWebsocketMode: boolean,
        signal: AbortSignal,
    ): ApiStream {
        // Build Codex-specific headers from the same credential and task identity snapshot.
        const codexHeaders = this.buildCodexHeaders(credential)

        if (useWebsocketMode) {
            try {
                yield* this.createResponseStreamWebsocket(
                    requestBody,
                    fallbackRequestBody,
                    credential,
                    codexHeaders,
                    model,
                    signal,
                )
                return
            } catch (error) {
                // A cancelled request neither falls back nor closes the socket a newer request may own.
                if (
                    signal.aborted ||
                    isOutputLimitExceededError(error) ||
                    this.isAuthenticationFailure(error) ||
                    (requestBody.instructions === undefined && this.isMissingCodexInstructionsError(error))
                ) {
                    throw error
                }
                const diagnostic = this.toProviderError(error)
                Logger.error(
                    `OpenAI Codex websocket mode failed; falling back to HTTP Responses API (status=${diagnostic.status ?? "unknown"}, code=${diagnostic.code ?? "unknown"}).`,
                )
                this.closeResponsesWebsocket()
            }
        }

        // HTTP cannot resolve a WebSocket-local `previous_response_id` (especially with `store: false`),
        // so falling back from WebSocket to HTTP must send the complete fallback body.
        const httpRequestBody = useWebsocketMode ? fallbackRequestBody : requestBody

        // Try using OpenAI SDK first
        try {
            const client =
                this.client ??
                new OpenAI({
                    apiKey: credential.accessToken,
                    baseURL: this.runtimeConfig.apiBaseUrl,
                    defaultHeaders: codexHeaders,
                    fetch: providerFetch,
                    maxRetries: 0,
                })

            const sentAtMs = Date.now()
            const stream = (await (client as any).responses.create(httpRequestBody, {
                signal,
                headers: codexHeaders,
            })) as AsyncIterable<any>

            if (typeof (stream as any)?.[Symbol.asyncIterator] !== "function") {
                throw new Error("OpenAI SDK did not return an AsyncIterable")
            }

            yield* this.handleResponseEvents(stream, model, sentAtMs)
        } catch (error) {
            if (
                signal.aborted ||
                isOutputLimitExceededError(error) ||
                this.isAuthenticationFailure(error) ||
                (httpRequestBody.instructions === undefined && this.isMissingCodexInstructionsError(error))
            ) {
                throw error
            }
            // Fallback to manual SSE via fetch
            yield* this.makeCodexRequest(httpRequestBody, model, credential, signal)
        }
    }

    private async *createResponseStreamWebsocket(
        primaryParams: OpenAI.Responses.ResponseCreateParamsStreaming,
        fallbackParams: OpenAI.Responses.ResponseCreateParamsStreaming,
        credential: OpenAiCodexCredentialContext,
        codexHeaders: Record<string, string>,
        model: { id: string; info: ModelInfo },
        signal: AbortSignal,
    ): ApiStream {
        let emitted = false
        try {
            for await (const chunk of this.createResponseEventsViaWebsocket(
                primaryParams,
                credential,
                codexHeaders,
                signal,
                model,
            )) {
                emitted = true
                yield chunk
            }
        } catch (error) {
            // A cancelled request must not open a fresh socket or close the one a newer request owns.
            if (
                !signal.aborted &&
                !emitted &&
                this.shouldRetryWebsocketWithFullContext(error, !!primaryParams.previous_response_id)
            ) {
                Logger.log(
                    "Retrying Codex websocket response with full context after previous_response_not_found or socket reset",
                )
                this.closeResponsesWebsocket()
                yield* this.createResponseEventsViaWebsocket(fallbackParams, credential, codexHeaders, signal, model)
                return
            }
            throw error
        }
    }

    private async *handleResponseEvents(
        events: AsyncIterable<unknown>,
        model: { id: string; info: ModelInfo },
        sentAtMs: number,
    ): ApiStream {
        yield* handleResponsesApiStreamResponse(canonicalizeOpenAiCodexResponseEvents(events), model.info, sentAtMs)
    }

    private shouldRetryWebsocketWithFullContext(error: unknown, hadPreviousResponseId: boolean): boolean {
        const errorCode =
            typeof error === "object" && error && "code" in error && typeof (error as { code: unknown }).code === "string"
                ? (error as { code: string }).code
                : undefined

        if (
            hadPreviousResponseId &&
            (errorCode === "previous_response_not_found" ||
                /previous_response_not_found|previous response.*not found/i.test(this.getProviderErrorMessage(error)))
        ) {
            return true
        }
        if (errorCode === "websocket_closed" || errorCode === "websocket_error") {
            return true
        }
        return false
    }

    private async ensureResponsesWebsocket(
        credential: OpenAiCodexCredentialContext,
        codexHeaders: Record<string, string>,
        signal: AbortSignal,
    ): Promise<UndiciWebSocket> {
        if (
            this.responsesWs &&
            this.responsesWs.readyState === UndiciWebSocket.OPEN &&
            this.isSameCredentialContext(this.responsesWsCredentialContext, credential)
        ) {
            return this.responsesWs
        }

        this.closeResponsesWebsocket()
        signal.throwIfAborted()

        const ws = new UndiciWebSocket(this.runtimeConfig.responsesWebsocketUrl, {
            headers: {
                Authorization: `Bearer ${credential.accessToken}`,
                "OpenAI-Beta": "responses_websockets=2026-02-06",
                ...codexHeaders,
            },
        })

        // A socket cancelled while connecting is not published yet, so abort() cannot reach
        // it through the shared field; the request closes it here instead.
        await new Promise<void>((resolve, reject) => {
            const cleanup = () => {
                ws.removeEventListener("open", handleOpen)
                ws.removeEventListener("error", handleError)
                ws.removeEventListener("close", handleClose)
                signal.removeEventListener("abort", handleAbort)
            }
            const handleOpen = () => {
                cleanup()
                resolve()
            }
            const handleError = () => {
                cleanup()
                reject(new Error("Failed to open Codex Responses websocket"))
            }
            const handleClose = () => {
                cleanup()
                reject(new Error("Codex Responses websocket closed before opening"))
            }
            const handleAbort = () => {
                cleanup()
                try {
                    ws.close()
                } catch {}
                reject(signal.reason)
            }
            ws.addEventListener("open", handleOpen)
            ws.addEventListener("error", handleError)
            ws.addEventListener("close", handleClose)
            signal.addEventListener("abort", handleAbort, { once: true })
        })

        this.responsesWs = ws
        this.responsesWsCredentialContext = { ...credential }
        this.ensureRuntimeMutationSubscription()
        return ws
    }

    private closeResponsesWebsocket() {
        if (this.responsesWs) {
            try {
                this.responsesWs.close()
            } catch {}
            this.responsesWs = undefined
            this.responsesWsCredentialContext = undefined
        }
        this.releaseRuntimeMutationSubscriptionIfIdle()
    }

    private async *createResponseEventsViaWebsocket(
        params: OpenAI.Responses.ResponseCreateParamsStreaming,
        credential: OpenAiCodexCredentialContext,
        codexHeaders: Record<string, string>,
        signal: AbortSignal,
        model: { id: string; info: ModelInfo },
    ): ApiStream {
        if (this.websocketRequestOwner) {
            const error: Error & { code?: string } = new Error("Websocket response.create is already in progress")
            error.code = "websocket_concurrency_limit"
            throw error
        }
        // Claimed before connecting so a second request cannot open a competing socket meanwhile.
        this.websocketRequestOwner = signal
        try {
            yield* this.streamWebsocketResponse(params, credential, codexHeaders, signal, model)
        } finally {
            if (this.websocketRequestOwner === signal) this.websocketRequestOwner = undefined
        }
    }

    private async *streamWebsocketResponse(
        params: OpenAI.Responses.ResponseCreateParamsStreaming,
        credential: OpenAiCodexCredentialContext,
        codexHeaders: Record<string, string>,
        signal: AbortSignal,
        model: { id: string; info: ModelInfo },
    ): ApiStream {
        const ws = await this.ensureResponsesWebsocket(credential, codexHeaders, signal)

        const eventQueue: OpenAI.Responses.ResponseStreamEvent[] = []
        let resolver: (() => void) | undefined
        let completed = false
        let failure: (Error & { code?: string }) | undefined

        const wake = () => {
            const next = resolver
            resolver = undefined
            next?.()
        }

        const handleMessage = (evt: UndiciMessageEvent) => {
            try {
                let raw = ""
                if (typeof evt.data === "string") {
                    raw = evt.data
                } else if (evt.data instanceof ArrayBuffer) {
                    raw = new TextDecoder().decode(new Uint8Array(evt.data))
                } else if (ArrayBuffer.isView(evt.data)) {
                    raw = new TextDecoder().decode(new Uint8Array(evt.data.buffer, evt.data.byteOffset, evt.data.byteLength))
                } else {
                    raw = String(evt.data)
                }

                const parsed = JSON.parse(raw)
                if (parsed?.type === "error" && parsed?.error) {
                    const error = this.toProviderError(parsed.error)
                    error.responseBody = this.redactProviderErrorText(raw)
                    failure = error
                    completed = true
                    wake()
                    return
                }

                if (parsed?.type === "response.failed") {
                    const responseError = parsed.response?.error
                    const failedError = this.toProviderError(responseError ?? parsed.response ?? parsed)
                    failedError.responseBody = this.redactProviderErrorText(raw)
                    failure = failedError
                    completed = true
                    wake()
                    return
                }
                if (parsed?.type === "response.incomplete") {
                    failure =
                        parsed.response?.incomplete_details?.reason === "max_output_tokens"
                            ? new OutputLimitExceededError("openai_responses", "max_output_tokens")
                            : new Error("Codex Responses websocket request was incomplete")
                    completed = true
                    wake()
                    return
                }

                eventQueue.push(parsed as OpenAI.Responses.ResponseStreamEvent)
                if (parsed?.type === "response.completed") completed = true
                wake()
            } catch (error) {
                const parseError: Error & { code?: string } = new Error(
                    `Failed to parse websocket event: ${error instanceof Error ? error.message : String(error)}`,
                )
                parseError.code = "websocket_parse_error"
                failure = parseError
                completed = true
                wake()
            }
        }

        const handleError = () => {
            const error: Error & { code?: string } = new Error("Codex Responses websocket emitted an error event")
            error.code = "websocket_error"
            failure = error
            completed = true
            wake()
        }

        const handleClose = () => {
            if (!completed) {
                const error: Error & { code?: string } = new Error("Codex Responses websocket closed during response stream")
                error.code = "websocket_closed"
                failure = error
                completed = true
                wake()
            }
        }

        // Cancellation ends the wait even when the socket never reports its close.
        const handleAbort = () => {
            failure = Object.assign(new Error("Codex request aborted"), { name: "AbortError" })
            completed = true
            wake()
        }

        ws.addEventListener("message", handleMessage)
        ws.addEventListener("error", handleError)
        ws.addEventListener("close", handleClose)
        signal.addEventListener("abort", handleAbort, { once: true })

        try {
            const identity = ApiHandler.identifyProviderAttempt("openai-codex", params)
            let sentAtMs = Number.NaN
            const responseEvents = await ApiHandler.observeProviderStream(
                identity,
                () => {
                    signal.throwIfAborted()
                    const websocketParams = { ...params } as Record<string, unknown>
                    delete websocketParams.stream
                    const payload = JSON.stringify({ type: "response.create", ...websocketParams })
                    sentAtMs = Date.now()
                    ws.send(payload)
                    return (async function* () {
                        while (!completed || eventQueue.length > 0) {
                            if (eventQueue.length === 0) {
                                await new Promise<void>((resolve) => {
                                    resolver = resolve
                                })
                                continue
                            }

                            const event = eventQueue.shift()
                            if (event) yield event
                        }

                        if (failure) throw failure
                    })()
                },
                { signal },
            )
            yield* this.handleResponseEvents(responseEvents, model, sentAtMs)
        } finally {
            ws.removeEventListener("message", handleMessage)
            ws.removeEventListener("error", handleError)
            ws.removeEventListener("close", handleClose)
            signal.removeEventListener("abort", handleAbort)
        }
    }

    private async *makeCodexRequest(
        requestBody: any,
        model: { id: string; info: ModelInfo },
        credential: OpenAiCodexCredentialContext,
        signal: AbortSignal,
    ): ApiStream {
        const url = `${this.runtimeConfig.apiBaseUrl}/responses`

        const headers: Record<string, string> = {
            "Content-Type": "application/json",
            Authorization: `Bearer ${credential.accessToken}`,
            ...this.buildCodexHeaders(credential),
        }

        try {
            const sentAtMs = Date.now()
            const response = await providerFetch(url, {
                method: "POST",
                headers,
                body: JSON.stringify(requestBody),
                signal,
            })

            if (!response.ok) {
                const responseBody = await response.text()
                let payload: unknown
                try {
                    payload = responseBody ? JSON.parse(responseBody) : undefined
                } catch {
                    payload = undefined
                }
                const errorPayload =
                    typeof payload === "object" && payload !== null && "error" in payload
                        ? (payload as { error?: unknown }).error
                        : payload
                const providerError = this.toProviderError(
                    errorPayload ?? responseBody ?? `Codex API request rejected with status ${response.status}`,
                )
                providerError.status = response.status
                providerError.responseBody = this.redactProviderErrorText(responseBody)
                throw providerError
            }

            if (!response.body) {
                throw new Error("No response body from Codex API")
            }

            yield* this.handleStreamResponse(response.body, model, signal, sentAtMs)
        } catch (error) {
            if (isOutputLimitExceededError(error)) {
                throw error
            }
            throw this.toProviderError(error)
        }
    }

    private async *handleStreamResponse(
        body: ReadableStream<Uint8Array>,
        model: { id: string; info: ModelInfo },
        signal: AbortSignal,
        sentAtMs: number,
    ): ApiStream {
        yield* this.handleResponseEvents(this.readStreamEvents(body, signal), model, sentAtMs)
    }

    private async *readStreamEvents(body: ReadableStream<Uint8Array>, signal: AbortSignal): AsyncGenerator<unknown> {
        const reader = body.getReader()
        const decoder = new TextDecoder()
        let buffer = ""
        let reachedEof = false
        let terminalReason: unknown

        try {
            while (true) {
                if (signal.aborted) {
                    terminalReason = new DOMException("Codex request aborted", "AbortError")
                    return
                }

                const { done, value } = await reader.read()
                if (done) {
                    reachedEof = true
                    break
                }

                buffer += decoder.decode(value, { stream: true })
                const lines = buffer.split("\n")
                buffer = lines.pop() || ""

                for (const line of lines) {
                    if (line.startsWith("data: ")) {
                        const data = line.slice(6).trim()
                        if (data === "[DONE]") {
                            continue
                        }

                        try {
                            yield JSON.parse(data)
                        } catch (e) {
                            if (!(e instanceof SyntaxError)) {
                                throw e
                            }
                        }
                    }
                }
            }
        } catch (error) {
            terminalReason = error
            throw error
        } finally {
            try {
                if (!reachedEof) await reader.cancel(terminalReason)
            } finally {
                reader.releaseLock()
            }
        }
    }

    override abort(): void {
        this.closeResponsesWebsocket()
        this.abortController?.abort()
        this.accountUsageController?.abort()
        this.accountUsageActionController?.abort()
        this.runtimeMutationDispose?.()
        this.runtimeMutationDispose = undefined
    }

    override getSelectedApiFormat(): ApiFormat {
        return this.getModel().info.apiFormats?.[0] ?? ApiFormat.OPENAI_RESPONSES
    }

    getModel(): { id: OpenAiCodexModelId; info: ModelInfo } {
        const id = (this.modelId || this.modelInfo?.id || openAiCodexDefaultModelId) as OpenAiCodexModelId
        if (this.modelInfo?.id === id) return { id, info: this.modelInfo }
        const base = openAiCodexModels[id] ?? { ...openAiCodexModelInfoSaneDefaults, id }
        const info = buildEffectiveModelInfo(id, resolveOpenAIModel(id, base, openAiCodexModels), {
            capabilities: this.config?.capabilities,
        })
        return { id, info }
    }
}
