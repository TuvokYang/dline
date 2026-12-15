import type { ModelInfo } from "@shared/api"
import type { AccountUsageData, AccountUsageQuotaData } from "@shared/ExtensionMessage"
import type { ApiFormat, ModelPricing, ServerTool } from "@shared/proto/dline/models/metadata"
import type { ApiProfile, ImageGenerationSource } from "@shared/proto/dline/profile"
import type { WebToolsMode } from "@shared/proto/dline/provider/common"
import type { Mode } from "@shared/storage/types"
import type { ClineError } from "@/services/error"
import type { DocumentInputLimits } from "@/shared/messages/attached-documents"
import type { ClineStorageMessage, HostedToolReplayProtocol } from "@/shared/messages/content"
import {
    bindProviderAttemptScope,
    observeProviderCall,
    observeProviderStream,
    observeProviderStreamResponse,
    type ProviderAttemptAdapterIdentity,
    type ProviderAttemptIdentity,
    type ProviderAttemptObservationOptions,
    type ProviderAttemptObserver,
    type ProviderTelemetryRole,
    providerAttemptIdentityFromEncodedRequest,
    withProviderAttemptIdentity,
} from "@/shared/provider-attempt-observer"
import type { ClineTool } from "@/shared/tools"
import { selectPrices } from "./billing/selection"
import type { BillingResult, BillingTokens } from "./billing/types"
import { validateInstant, validateModelPricing, validateTokens } from "./billing/validation"
import type { ApiStream, ApiStreamUsageChunk } from "./transform/stream"
import type { UsageLimitExhaustion } from "./usage-limit"

const TOKENS_PER_PRICE_UNIT = 1_000_000

export type {
    ProviderAttemptAdapterIdentity,
    ProviderAttemptIdentity,
    ProviderAttemptObservationOptions,
    ProviderAttemptObserver,
    ProviderAttemptTerminalStatus,
    ProviderTelemetryRole,
} from "@/shared/provider-attempt-observer"

/** Runtime and Profile context shared by every Provider adapter. */
export interface ApiHandlerContext {
    profile: ApiProfile
    mode: Mode
    workspaceId?: string
    ulid?: string
    onRetryAttempt?: (attempt: number, maxRetries: number, delay: number, error: unknown) => void
    requestTimeoutMs?: number
    /** How long a provider stream may stay silent before it is treated as stalled. */
    streamIdleTimeoutSeconds?: number
    enableParallelToolCalling?: boolean
    onStreamEstimatedTokens?: (tokens: number) => void
}

/** Re-export shared account usage contracts from their canonical message definitions. */
export type UsageQuota = AccountUsageQuotaData
export type AccountUsage = AccountUsageData

/** Provider-neutral result of consuming one account usage reset credit. */
export interface AccountUsageResetResult {
    readonly outcome: string
    readonly quotaTypesReset: readonly string[]
}

/** Request-scoped generation controls resolved above Provider adapters. */
export interface ApiGenerationOptions {
    readonly purpose: "compaction"
    readonly maxOutputTokens: number
}

/** Owner responsible for retrying one logical Provider request. */
export type ApiRetryOwner = "task" | "subagent" | "compaction"

/**
 * Why an owner stopped a request's transport.
 *
 * `generation_loop` says the runtime stopped a reply that kept repeating one
 * unit without new information. That is an owner abort, never a user cancel, so
 * the attempt's terminal status and Usage attribution stay `aborted`.
 */
export type ApiAbortReason = "generation_loop"

export interface ApiImageArtifactReference {
    readonly artifactId: string
    readonly mimeType: string
    readonly base64: string
}

export interface ApiImageGenerationOptions {
    readonly references: readonly ApiImageArtifactReference[]
    readonly size?: { readonly width: number; readonly height: number }
    readonly partialImages?: number
}

/** Immutable request-level capabilities resolved before entering a Provider adapter. */
export interface ApiRequestOptions {
    /** Provider-hosted tools selected for this request. Local tools remain in `tools`. */
    readonly serverTools?: readonly ServerTool[]
    /** Stable Task identity used to isolate Provider-side prompt cache routing. */
    readonly taskNamespace?: string
    /** Start of the current stretch of work, stable across tool returns and retries. */
    readonly workStartedAt?: number
    /** Upper layer that owns retry orchestration; omitted requests use the Provider decorator. */
    readonly retryOwner?: ApiRetryOwner
    /** Optional generation policy for internal requests; ordinary requests omit this field. */
    readonly generation?: ApiGenerationOptions
    /** Ephemeral task-owned image inputs for Provider-hosted generation/editing. */
    readonly imageGeneration?: ApiImageGenerationOptions
    /** Semantic execution role consumed by the mandatory ApiHandler telemetry boundary. */
    readonly telemetryRole?: ProviderTelemetryRole
    /** Stable logical request identity shared by retries of the same execution. */
    readonly telemetryRequestId?: string
    /** Zero-based caller retry index; real sends are still counted independently by the Provider boundary. */
    readonly telemetryAttempt?: number
    /**
     * Request-scoped transport heartbeat injected by the stream idle watchdog.
     * Adapters performing multi-step pre-output work (such as sequential context
     * uploads) call this on each forward step so active progress resets the idle
     * timer without emitting synthetic stream chunks.
     */
    readonly onStreamActivity?: () => void
}

export interface ApiHandlerModel {
    id: string
    info: ModelInfo
}

export interface ApiProviderInfo {
    providerId: string
    model: ApiHandlerModel
    mode: Mode
    customPrompt?: string
}

export interface SingleCompletionHandler {
    completePrompt(prompt: string): Promise<string>
}

/**
 * Common Provider contract and the single implementation owner of real-send observation.
 * Provider adapters extend this class and implement only Provider-specific behavior.
 */
export abstract class ApiHandler {
    /**
     * Calculate one send/response from supplied standard tokens and send time.
     * No clock, usage collection, account mode, accumulation or persistence is owned here.
     * Missing pricing is not zero; a declared zero rate is a calculated amount.
     */
    static calculateUsageCost(pricing: ModelPricing | undefined, tokens: BillingTokens, sentAtMs: number): BillingResult {
        const pricingIssues = validateModelPricing(pricing)
        if (pricingIssues.length) return { kind: "invalid", issues: pricingIssues }
        if (!pricing) return { kind: "unavailable" }

        const issues = [...validateTokens(tokens), ...(pricing.strategy?.timeOfDay ? validateInstant(sentAtMs) : [])]
        if (issues.length) return { kind: "invalid", issues }
        const cacheWrite = tokens.cacheWriteTokens ?? 0
        const cacheRead = tokens.cacheReadTokens ?? 0
        const thoughts = tokens.thoughtsTokenCount ?? 0
        const selected = selectPrices(pricing, tokens.inputTokens + cacheWrite + cacheRead, sentAtMs)
        if (selected.kind === "invalid") return selected
        const prices = selected.prices
        const amount =
            (tokens.inputTokens * prices.inputPrice! +
                (tokens.outputTokens - thoughts) * prices.outputPrice! +
                thoughts * (prices.thinkingOutputPrice ?? prices.outputPrice!) +
                cacheWrite * (prices.cacheWritePrice ?? 0) +
                cacheRead * (prices.cacheReadPrice ?? 0)) /
            TOKENS_PER_PRICE_UNIT
        if (!Number.isFinite(amount)) {
            return {
                kind: "invalid",
                issues: [
                    {
                        path: "tokens",
                        code: "amount-overflow",
                        message: "The supplied token counts and rates exceed the supported amount range.",
                    },
                ],
            }
        }
        return { kind: "calculated", amount, currency: pricing.currency! }
    }

    /** Identify the effective Provider/model/thinking tuple from the final encoded request. */
    static identifyProviderAttempt(provider: string, encodedRequest: unknown): ProviderAttemptIdentity | undefined {
        return providerAttemptIdentityFromEncodedRequest(provider, encodedRequest)
    }

    /** Observe one real non-streaming SDK send. */
    static observeProviderCall<T>(
        identity: ProviderAttemptIdentity | undefined,
        send: () => T | PromiseLike<T>,
        options?: ProviderAttemptObservationOptions,
    ): Promise<T> {
        const observe = () => observeProviderCall(send, options)
        return identity ? withProviderAttemptIdentity(identity, observe) : observe()
    }

    /** Observe one real SDK send whose result is an AsyncIterable. */
    static observeProviderStream<T>(
        identity: ProviderAttemptIdentity | undefined,
        send: () => AsyncIterable<T> | PromiseLike<AsyncIterable<T>>,
        options?: ProviderAttemptObservationOptions,
    ): Promise<AsyncIterable<T>> {
        const observe = () => observeProviderStream(send, options)
        return identity ? withProviderAttemptIdentity(identity, observe) : observe()
    }

    /** Observe one real SDK send whose response exposes the stream separately. */
    static observeProviderStreamResponse<TResponse, TChunk>(
        identity: ProviderAttemptIdentity | undefined,
        send: () => TResponse | PromiseLike<TResponse>,
        selectStream: (response: TResponse) => AsyncIterable<TChunk> | undefined,
        options?: ProviderAttemptObservationOptions,
    ): Promise<{ response: TResponse; stream: AsyncIterable<TChunk> | undefined }> {
        const observe = () => observeProviderStreamResponse(send, selectStream, options)
        return identity ? withProviderAttemptIdentity(identity, observe) : observe()
    }

    /** Bind the Task-owned attempt observer around lazy ApiStream iteration. */
    static bindProviderAttemptScope<T>(
        iterable: AsyncIterable<T>,
        observer: ProviderAttemptObserver,
        adapter?: ProviderAttemptAdapterIdentity,
    ): AsyncIterable<T> {
        return bindProviderAttemptScope(iterable, observer, adapter)
    }

    abstract createMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        tools?: ClineTool[],
        options?: ApiRequestOptions,
    ): ApiStream

    abstract getModel(): ApiHandlerModel

    countInputTokens?(input: {
        readonly systemPrompt: string
        readonly messages: ClineStorageMessage[]
        /** Provider adapters receive their own encoded tool shape at this boundary. */
        readonly tools?: any[]
        readonly options?: ApiRequestOptions
    }): Promise<number | undefined>
    supportsServerTool?(tool: ServerTool): boolean
    getHostedToolReplayProtocol?(): HostedToolReplayProtocol | undefined
    getDocumentInputLimits?(): DocumentInputLimits | undefined
    getApiStreamUsage?(): Promise<ApiStreamUsageChunk | undefined>
    getAccountUsage?(): Promise<AccountUsage | undefined>
    /**
     * Recognize an exhausted account quota in a Provider failure.
     *
     * A limit means a quota window is used up, not that the transport,
     * credentials or request is wrong. Providers that expose quota windows
     * implement this so the quota path never shares the generic rate-limit or
     * billing classification. May read account usage to verify the window, the
     * exhaustion and its reset.
     */
    recognizeUsageLimit?(_error: unknown): Promise<UsageLimitExhaustion | undefined>
    declare readonly supportsAccountUsagePolling?: boolean
    consumeAccountUsageResetCredit?(creditId: string): Promise<AccountUsageResetResult>
    /**
     * Stop the transport of the request this handler is serving.
     *
     * @param reason Why the owner stops it. `generation_loop` marks a reply the
     *   runtime stopped because it kept repeating itself; that is an owner abort,
     *   not a user cancel. Without a reason the stop means what it always did.
     */
    abort?(_reason?: ApiAbortReason): void
    parseError?(error: any, modelId?: string): ClineError
    getProviderId?(): string
    isCustomModel?(): boolean
    getWebToolsMode?(): WebToolsMode | undefined
    getSelectedApiFormat?(): ApiFormat | undefined
    getDisabledServerTools?(): readonly ServerTool[] | undefined
    getImageGenerationSource?(): ImageGenerationSource | undefined
    /**
     * Adjust the stream idle timeout window for this Provider.
     *
     * Providers whose transport needs a larger silence window than the global
     * default return their effective timeout in milliseconds without overriding
     * larger user-configured values.
     */
    resolveStreamIdleTimeoutMs?(configuredTimeoutMs: number): number
}
