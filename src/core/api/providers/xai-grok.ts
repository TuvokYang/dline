import { xaiGrokDefaultModelId, xaiGrokModels } from "@shared/api"
import type OpenAI from "openai"
import type { ChatCompletionTool as OpenAITool } from "openai/resources/chat/completions"
import {
    type XaiGrokCredentialContext,
    type XaiGrokRuntimeMutationListener,
    xaiGrokOAuthManager,
} from "@/integrations/xai-grok/oauth"
import {
    buildXaiGrokProxyHeaders,
    resolveXaiGrokRuntimeConfig,
    type XaiGrokRuntimeConfig,
} from "@/integrations/xai-grok/runtime-config"
import { toXaiGrokAccountUsage, xaiGrokUsageClient } from "@/integrations/xai-grok/usage"
import type { ClineStorageMessage } from "@/shared/messages/content"
import { createOpenAIClient } from "@/shared/net"
import type { AccountUsage, ApiHandlerContext, ApiRequestOptions } from "../ApiHandler"
import { isOutputLimitExceededError } from "../stream/OutputLimitExceededError"
import type { ApiStream } from "../transform/stream"
import { blockingUsageQuota, type UsageLimitExhaustion, usageLimitFromQuota } from "../usage-limit"
import { XaiProtocolHandler, type XaiStatusErrorMapping } from "./xai"

interface XaiGrokHandlerOAuth {
    getCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null>
    forceRefreshCredentialContext(profileId: string): Promise<XaiGrokCredentialContext | null>
    subscribeToRuntimeMutations(listener: XaiGrokRuntimeMutationListener): () => void
}

interface XaiGrokHandlerUsage {
    getUsage(profileId: string, options?: { signal?: AbortSignal }): ReturnType<typeof xaiGrokUsageClient.getUsage>
}

export interface XaiGrokHandlerDependencies {
    readonly oauthManager?: XaiGrokHandlerOAuth
    readonly usageClient?: XaiGrokHandlerUsage
    readonly runtimeConfig?: XaiGrokRuntimeConfig
    readonly createClient?: typeof createOpenAIClient
}

/**
 * Grok Subscription (`xai-grok`) handler using xAI OAuth Bearer credentials and
 * `cli-chat-proxy.grok.com/v1`.
 *
 * Shares Responses API + Chat Completions request encoding, streaming, hosted
 * web search replay and token normalization with {@link XAIHandler} through
 * {@link XaiProtocolHandler}, while owning OAuth single-retry token refresh,
 * proxy identity headers, runtime mutation abort and subscription quota reads.
 */
export class XaiGrokHandler extends XaiProtocolHandler {
    private readonly profileId: string
    private readonly oauthManager: XaiGrokHandlerOAuth
    private readonly usageClient: XaiGrokHandlerUsage
    private readonly runtimeConfig: XaiGrokRuntimeConfig
    private readonly createClientFn: typeof createOpenAIClient

    private client: OpenAI | undefined
    private clientCredential: XaiGrokCredentialContext | undefined
    private accountUsageController: AbortController | undefined
    private runtimeMutationDispose: (() => void) | undefined
    private activeRuntimeOperations = 0

    override readonly supportsAccountUsagePolling = true

    constructor(ctx: ApiHandlerContext, deps: XaiGrokHandlerDependencies = {}) {
        super(ctx, {
            providerId: "xai-grok",
            config: ctx.profile.xaiGrok,
            models: xaiGrokModels,
            defaultModelId: xaiGrokDefaultModelId,
            includeUsageCost: false,
        })
        if (!ctx.profile.id?.trim()) {
            throw new Error("Grok Subscription requires a non-empty Profile ID.")
        }
        this.profileId = ctx.profile.id
        this.oauthManager = deps.oauthManager ?? xaiGrokOAuthManager
        this.usageClient = deps.usageClient ?? xaiGrokUsageClient
        this.runtimeConfig = deps.runtimeConfig ?? resolveXaiGrokRuntimeConfig()
        this.createClientFn = deps.createClient ?? createOpenAIClient
    }

    protected override getRedactedSecrets(): readonly (string | undefined)[] {
        return [this.clientCredential?.accessToken]
    }

    private beginRuntimeOperation(): () => void {
        this.activeRuntimeOperations++
        this.runtimeMutationDispose ??= this.oauthManager.subscribeToRuntimeMutations((event) => {
            if (event.profileId === this.profileId) this.abort()
        })
        let released = false
        return () => {
            if (released) return
            released = true
            this.activeRuntimeOperations--
            if (this.activeRuntimeOperations <= 0) {
                this.runtimeMutationDispose?.()
                this.runtimeMutationDispose = undefined
            }
        }
    }

    private isSameCredential(left: XaiGrokCredentialContext | undefined, right: XaiGrokCredentialContext): boolean {
        return left?.accessToken === right.accessToken && left.accountId === right.accountId
    }

    private ensureClientForCredential(credential: XaiGrokCredentialContext): OpenAI {
        if (this.client && this.isSameCredential(this.clientCredential, credential)) {
            return this.client
        }
        try {
            // Pass Bearer token via `apiKey` (OpenAI SDK emits Authorization) and proxy
            // identity headers via `defaultHeaders` to avoid duplicate Authorization headers.
            const proxyHeaders = buildXaiGrokProxyHeaders({
                userId: credential.accountId,
                cliVersion: this.runtimeConfig.cliVersion,
                userAgent: this.runtimeConfig.userAgent,
            })
            this.client = this.createClientFn({
                baseURL: this.runtimeConfig.apiBaseUrl,
                apiKey: credential.accessToken,
                timeout: this.ctx.requestTimeoutMs,
                defaultHeaders: proxyHeaders,
            })
            this.clientCredential = credential
            return this.client
        } catch (error) {
            const detail = this.sanitizeError(error instanceof Error ? error.message : String(error))
            throw new Error(`Error creating Grok Subscription client: ${detail}`)
        }
    }

    private isAuthenticationFailure(error: unknown): boolean {
        if (typeof error === "object" && error !== null) {
            const record = error as { status?: unknown; statusCode?: unknown; code?: unknown; response?: { status?: unknown } }
            const status = record.status ?? record.statusCode ?? record.response?.status
            if (status === 401) return true
            if (
                typeof record.code === "string" &&
                /^(?:401|unauthorized|invalid_token|authentication_error)$/i.test(record.code)
            ) {
                return true
            }
        }
        return false
    }

    override async getAccountUsage(): Promise<AccountUsage | undefined> {
        const releaseRuntime = this.beginRuntimeOperation()
        this.accountUsageController?.abort()
        const controller = new AbortController()
        this.accountUsageController = controller
        try {
            const snapshot = await this.usageClient.getUsage(this.profileId, { signal: controller.signal })
            // Missing credentials return undefined so the shared usage service suspends polling until sign-in.
            if (!snapshot) return undefined
            return (
                toXaiGrokAccountUsage(snapshot) ?? {
                    currency: "",
                    lastError: "Grok Subscription returned no usable account usage data",
                }
            )
        } finally {
            if (this.accountUsageController === controller) {
                this.accountUsageController = undefined
            }
            releaseRuntime()
        }
    }

    /**
     * Confirm an exhausted Grok subscription quota window behind a 429 response.
     * Short-term throttling without an exhausted billing window stays on the ordinary error path.
     */
    override async recognizeUsageLimit(error: unknown): Promise<UsageLimitExhaustion | undefined> {
        const record = typeof error === "object" && error !== null ? (error as Record<string, unknown>) : undefined
        const status = record?.status ?? record?.statusCode ?? (record?.response as { status?: unknown } | undefined)?.status
        const code = typeof record?.code === "string" ? record.code : undefined
        if (status !== 429 && code !== "rate_limit_exceeded" && code !== "insufficient_quota") {
            return undefined
        }
        let usage: AccountUsage | undefined
        try {
            usage = await this.getAccountUsage()
        } catch {
            return undefined
        }
        const exhausted = blockingUsageQuota(usage, Date.now())
        if (!exhausted) return undefined
        const rawMessage = error instanceof Error && error.message.trim() ? error.message : String(error)
        return usageLimitFromQuota(exhausted, this.sanitizeError(rawMessage))
    }

    async *createMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools?: OpenAITool[],
        options?: ApiRequestOptions,
    ): ApiStream {
        this.requestController?.abort()
        const requestController = new AbortController()
        const { signal } = requestController
        this.requestController = requestController
        const releaseRuntime = this.beginRuntimeOperation()
        try {
            let credential = await this.oauthManager.getCredentialContext(this.profileId)
            signal.throwIfAborted()
            if (!credential) {
                throw Object.assign(new Error("Not authenticated with Grok Subscription. Sign in to this Profile in Settings."), {
                    status: 401,
                })
            }

            let didRefreshAuth = false
            while (true) {
                let emitted = false
                try {
                    const client = this.ensureClientForCredential(credential)
                    for await (const chunk of this.streamProtocolMessage(
                        client,
                        systemPrompt,
                        messages,
                        tools,
                        options,
                        signal,
                    )) {
                        emitted = true
                        yield chunk
                    }
                    return
                } catch (error) {
                    if (!signal.aborted && !emitted && this.isAuthenticationFailure(error)) {
                        if (!didRefreshAuth) {
                            didRefreshAuth = true
                            const refreshed = await this.oauthManager.forceRefreshCredentialContext(this.profileId)
                            signal.throwIfAborted()
                            if (refreshed) {
                                credential = refreshed
                                continue
                            }
                        }
                        throw Object.assign(
                            new Error("Not authenticated with Grok Subscription. Sign in to this Profile again."),
                            { status: 401 },
                        )
                    }
                    if (isOutputLimitExceededError(error)) {
                        throw error
                    }
                    throw error
                }
            }
        } finally {
            if (this.requestController === requestController) {
                this.requestController = undefined
            }
            releaseRuntime()
        }
    }

    override abort(): void {
        super.abort()
        this.accountUsageController?.abort()
        this.runtimeMutationDispose?.()
        this.runtimeMutationDispose = undefined
    }

    protected override mapStatusError(status: number, message: string, retryAfter?: string): XaiStatusErrorMapping | undefined {
        if (status === 401) {
            return {
                code: "unauthorized",
                message: message || "Not authenticated with Grok Subscription. Sign in to this Profile again.",
            }
        }
        if (status === 403) {
            return {
                code: "forbidden",
                message: message || "Grok Subscription refused the request. Verify your subscription status and model access.",
            }
        }
        if (status === 426) {
            return {
                code: "upgrade_required",
                message:
                    message ||
                    "Grok Subscription client version was rejected (HTTP 426). Set XAI_GROK_CLI_VERSION to a newer version or update Dline.",
            }
        }
        if (status === 429) {
            const suffix = retryAfter ? ` (retry-after: ${retryAfter})` : ""
            return {
                code: "rate_limit_exceeded",
                message: (message || "Grok Subscription rate limit or quota reached. Please retry later.") + suffix,
            }
        }
        return super.mapStatusError(status, message, retryAfter)
    }
}
