import type { IdentityFactory } from "@core/api/transform/block-identity"
import type { ApiStreamServerToolChunk } from "@core/api/transform/stream"
import { declaredAnthropicHostedToolNames } from "@core/api/utils/messages_api_support"
import type { ClineStorageMessage, HostedToolReplayProtocol } from "@shared/messages/content"
import { ClineError } from "@/services/error"
import { type ProviderIdentity, waitRetryDelayUnlessAborted } from "../../../auto-retry"
import { getRetryDelay, MAX_AUTO_RETRY_ATTEMPTS } from "../../../auto-retry-schedule"
import type { ApiRequestTiming } from "../../../performance/api-request-timing"
import type { JournalWatermark } from "../../../stores"
import type { ProductionProviderChunk } from "../ProductionProviderAdapter"
import { ProviderFailure } from "../ProviderFailure"
import { closeQuietly } from "./detachOnAbort"
import { projectForEndpoint } from "./endpointMessages"
import type { McpToolResolver } from "./NativeToolCallMaterialization"
import type { PreparedProviderRequest, ProviderRequestFactory, ProviderServerToolRequestContext } from "./ProviderRequest"
import type { ProviderAttemptTiming } from "./ProviderRequestReport"

/** The automatic retries one turn may still spend, shared by every send of it. */
export interface RetryBudget {
    attempts: number
}

/** When the attempt that produced a turn's stream was sent and first answered. */
export interface AttemptClock {
    providerRequestStartedAtMs: number
    firstChunkAtMs: number
    /** The first chunk that carried content or reasoning; a usage-only opening chunk does not count. */
    firstContentAtMs?: number
}

/** Stream chunks that carry what the model generated, as opposed to usage bookkeeping. */
export const CONTENT_CHUNK_TYPES: ReadonlySet<string> = new Set(["text", "reasoning", "tool_calls", "server_tool"])

/** The completed attempt's own timing; earlier attempts and their backoff never enter it. */
export function attemptTimingOf(clock: AttemptClock, streamCompletedAtMs: number): ProviderAttemptTiming {
    const sentAt = clock.providerRequestStartedAtMs
    const durationMs = Math.max(0, Math.round(streamCompletedAtMs - sentAt))
    const firstContentAt = clock.firstContentAtMs
    if (firstContentAt === undefined) return { durationMs }
    return {
        durationMs,
        ttftMs: Math.max(0, Math.round(firstContentAt - sentAt)),
        generationMs: Math.max(0, Math.round(streamCompletedAtMs - firstContentAt)),
    }
}

/** What a retry chunk tells the chat about the attempt being waited for. */
export type ProviderRetryNoticeInput = Extract<ProductionProviderChunk, { kind: "retry" }>["notice"]

export interface PendingNativeTool {
    readonly functionId: string
    readonly dlineTid: string
    readonly presentationId: number
    name: string
    arguments: unknown
    signature?: string
}

/**
 * How a retry wait ended: `send` the next attempt, `cancelled` by the request's
 * signal, or `handed_back` to the user, which ends the request with the failure
 * the countdown was retrying.
 */
export type ProviderRetryWait = "send" | "cancelled" | "handed_back"

/** How a request that failed before its first chunk is sent again. */
export interface ProviderRetryPolicy {
    readonly maxAttempts: number
    /** Delay before one-based retry `attempt`. */
    delayMs(attempt: number): number
    /** Resolve `send` once the delay elapsed, `cancelled` as soon as the signal aborts. */
    wait(delayMs: number, signal: AbortSignal): Promise<ProviderRetryWait>
    /** The request left its retry loop: it produced a stream, failed for good, or was cancelled. */
    settled?(): void
    /** Whether the request starting now was opened by a manual Retry, which owns its failure. */
    claimManualTakeover?(): boolean
}

/** The automatic retry schedule the chat presents: five attempts, bounded at one minute. */
export const DEFAULT_PROVIDER_RETRY_POLICY: ProviderRetryPolicy = {
    maxAttempts: MAX_AUTO_RETRY_ATTEMPTS,
    delayMs: getRetryDelay,
    wait: async (delayMs, signal) => ((await waitRetryDelayUnlessAborted(delayMs, signal)) ? "send" : "cancelled"),
}

/** The request a reply is about to answer, as the deferred hosted calls of earlier replies see it. */
export interface DeferredHostedResumeRequest {
    /** History exactly as the endpoint receives it. */
    readonly history: readonly ClineStorageMessage[]
    readonly protocol?: HostedToolReplayProtocol
    /** Hosted tool names the request declares. */
    readonly replayHostedTools?: ReadonlySet<string>
}

export interface ProviderServerToolPresentationSession {
    consume(chunk: ApiStreamServerToolChunk): Promise<boolean>
    finalizeOpen(reason: string): Promise<void>
    /**
     * Settle the calls earlier replies deferred before this request is sent: fail those it cannot resume and
     * return, by provider call id, the trace id of each call it resumes, so the result completes the same row.
     */
    resumeDeferred?(request: DeferredHostedResumeRequest): Promise<ReadonlyMap<string, string>>
}

export interface ProviderServerToolPresentationPort {
    begin(context: ProviderServerToolRequestContext): ProviderServerToolPresentationSession
}

export type { ProviderServerToolRequestContext }

/**
 * How a request the provider refused as longer than its context window is recovered.
 *
 * Auto-compaction, when it is on, sizes the conversation from an estimate
 * before the request is sent, and nothing does when it is off; either way the
 * refusal is the first sign the request no longer fits. A compaction cannot
 * run inside the provider command that holds the turn, so the oldest settled
 * history is truncated and the request resent at once, instead of the user
 * reaching a dead end.
 */
export interface ProviderContextRecoveryPort {
    /** Remove settled history; resolves the position to resend through, or undefined when nothing is left to remove. */
    truncate(signal: AbortSignal): Promise<JournalWatermark | undefined>
}

export interface DefaultProductionProviderServiceOptions {
    readonly requests: ProviderRequestFactory
    readonly identities?: IdentityFactory
    readonly nextPresentationId?: () => number
    readonly onUsage?: (usage: Readonly<Record<string, number>>) => void
    readonly retry?: ProviderRetryPolicy
    readonly quotaRetry?: {
        readonly enabled: () => boolean
        readonly onDisabled: (stop: () => void) => () => void
    }
    readonly serverTools?: ProviderServerToolPresentationPort
    /** Resolve the server key and tool segment encoded in an advertised native MCP function name. */
    readonly resolveMcpTool?: McpToolResolver
    readonly contextRecovery?: ProviderContextRecoveryPort
    /**
     * Receives the phase timing of each request whose stream ran to its end.
     *
     * Local preparation covers everything before the attempt that answered was
     * sent, retries included, so it separates time spent in Dline from upstream
     * latency. A cancelled request reports nothing.
     */
    readonly onRequestTiming?: (timing: ApiRequestTiming) => void
}

/** What earlier deferred hosted calls need to know about the request this turn sends. */
export function deferredHostedResumeRequest(request: PreparedProviderRequest): DeferredHostedResumeRequest {
    const protocol = request.api.getHostedToolReplayProtocol?.()
    return {
        history: projectForEndpoint(request, request.messages),
        protocol,
        // Only the Messages API defers a hosted call behind client tools.
        ...(protocol === "anthropic_messages"
            ? { replayHostedTools: declaredAnthropicHostedToolNames(request.options?.serverTools) }
            : {}),
    }
}

/** Yield a stream's first chunk again, then the rest of it, forwarding early close to the source. */
export async function* continueFrom<T>(first: T, rest: AsyncIterator<T>): AsyncGenerator<T> {
    try {
        yield first
        yield* { [Symbol.asyncIterator]: () => rest }
    } finally {
        // A consumer that stops at the first chunk never reaches the delegation that would close the source.
        await closeQuietly(rest)
    }
}

/**
 * The failure as the chat's error box renders it.
 *
 * A provider's own parser knows its error shapes best; the generic transform
 * is the fallback. Describing a failure must never replace it with another.
 */
export function describeProviderError(request: PreparedProviderRequest, error: unknown, provider: ProviderIdentity): string {
    try {
        const parsed =
            request.api.parseError?.(error, provider.modelId) ??
            ClineError.transform(error, provider.modelId, provider.providerId)
        return parsed.serialize()
    } catch {
        return ClineError.transform(error, provider.modelId, provider.providerId).serialize()
    }
}

/**
 * The failure as it leaves this service: the original error, carrying how the
 * chat should explain it. Describing it must never replace it with another.
 */
export function describedFailure(request: PreparedProviderRequest, error: unknown): unknown {
    try {
        const provider: ProviderIdentity = { providerId: request.api.getProviderId?.(), modelId: request.api.getModel().id }
        return new ProviderFailure(error, describeProviderError(request, error, provider))
    } catch {
        return error
    }
}
