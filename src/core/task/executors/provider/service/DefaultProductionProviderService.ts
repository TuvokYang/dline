import {
    createGenerationLoopDetector,
    type GenerationLoopVerdict,
    readableReasoning,
} from "@core/api/stream/generation-loop-detector"
import { createIdentityFactory, type IdentityFactory } from "@core/api/transform/block-identity"
import type { ApiStreamChunk, ApiStreamToolCallsChunk } from "@core/api/transform/stream"
import { createStreamNormalizer, normalizeApiStream } from "@core/api/transform/stream-identity-normalizer"
import { createZaiToolMarkup, type ZaiToolMarkupOptions } from "@core/api/transform/zai-format"
import {
    advanceUsageLimitWait,
    MAX_USAGE_LIMIT_CHECKS,
    planQuotaResetRetry,
    type UsageLimitWaitState,
} from "@core/api/usage-limit"
import { parseAssistantMessage, type ToolUse } from "@core/assistant-message"
import { isDeterministicToolPairingError } from "@core/context/context-management/compaction-retryability"
import { checkContextWindowExceededError } from "@core/context/context-management/context-error-handling"
import type { ClineAssistantContent, ClineAssistantToolUseBlock, ClineStorageMessage } from "@shared/messages/content"
import { splitResumedHostedResults } from "@shared/messages/hosted-tool-deferral"
import { Logger } from "@shared/services/Logger"
import { isTurnEndingToolName, orderTurnEndingContentBlocks } from "../../../assistant-message-order"
import { isRetryableProviderError, type ProviderIdentity } from "../../../auto-retry"
import { ContextWindowReceivingTracker } from "../../../ContextWindowReceivingTracker"
import { calculateApiRequestTiming } from "../../../performance/api-request-timing"
import { ReasoningIndicator } from "../../../reasoning-indicator"
import { StreamResponseHandler } from "../../../StreamResponseHandler"
import type { JournalWatermark } from "../../../stores"
import type {
    ProviderBlockOutput,
    ProviderDraftEnvelope,
    ToolInvocationEnvelope,
} from "../../../stores/payload/TaskPayloadEnvelopes"
import { describeExecutorFailure } from "../../contracts"
import type { ProductionProviderChunk, ProductionProviderService } from "../ProductionProviderAdapter"
import { closeQuietly, detachOnAbort } from "./detachOnAbort"
import { projectForEndpoint } from "./endpointMessages"
import { materializeNativeToolCall, materializePartialNativeToolCall } from "./NativeToolCallMaterialization"
import { PartialParseTimer } from "./PartialParseTimer"
import {
    type AttemptClock,
    attemptTimingOf,
    CONTENT_CHUNK_TYPES,
    continueFrom,
    DEFAULT_PROVIDER_RETRY_POLICY,
    type DefaultProductionProviderServiceOptions,
    deferredHostedResumeRequest,
    describedFailure,
    describeProviderError,
    type PendingNativeTool,
    type ProviderRetryNoticeInput,
    type ProviderRetryPolicy,
    type ProviderServerToolPresentationSession,
    type RetryBudget,
} from "./ProductionProviderContracts"
import { repairProviderPairing } from "./ProviderPairingRepair"
import type { PreparedProviderRequest } from "./ProviderRequest"
import { ProviderUsageIncrements } from "./ProviderUsageIncrements"
import { TurnRequest } from "./TurnRequest"
import { duplicateCallKey, mergeArguments, xmlCardProjection } from "./toolCallShape"
import { assistantProse, mayPreviewToolCall, proseOf, XmlToolPreview } from "./XmlToolPreview"

export type {
    DefaultProductionProviderServiceOptions,
    DeferredHostedResumeRequest,
    ProviderContextRecoveryPort,
    ProviderRetryPolicy,
    ProviderRetryWait,
    ProviderServerToolPresentationPort,
    ProviderServerToolPresentationSession,
    ProviderServerToolRequestContext,
} from "./ProductionProviderContracts"
export { DEFAULT_PROVIDER_RETRY_POLICY } from "./ProductionProviderContracts"

/** Closes a reply the user stopped, so the next request knows it was cut short on purpose. */
export const USER_INTERRUPTION_NOTICE = "[Response interrupted by user]"

/** Closes a hosted call whose stream dropped before the call returned, whether or not the reply is then sent again. */
const DROPPED_HOSTED_CALL_REASON = "Provider stream failed before this hosted tool call returned a result."

/**
 * What a stopped reply leaves in the conversation.
 *
 * Only what the model already said is kept: its reasoning and prose. A tool
 * call it was still writing never ran, so it is dropped rather than replayed.
 */
function interruptedTurn(
    reasoningContent: readonly ClineAssistantContent[],
    reasoningText: string,
    prose: string,
): { content: ClineAssistantContent[]; text: string; reasoning?: string } | undefined {
    if (reasoningContent.length === 0 && !prose.trim()) return undefined
    const content: ClineAssistantContent[] = [...reasoningContent]
    content.push({ type: "text", text: prose.trim() ? `${prose}\n\n${USER_INTERRUPTION_NOTICE}` : USER_INTERRUPTION_NOTICE })
    return { content, text: prose, ...(reasoningText ? { reasoning: reasoningText } : {}) }
}

/** Production provider executor: request preparation is injected; stream folding stays provider-domain local. */
export class DefaultProductionProviderService implements ProductionProviderService {
    private readonly identities: IdentityFactory
    private readonly nextPresentationId: () => number
    private readonly retry: ProviderRetryPolicy

    constructor(private readonly options: DefaultProductionProviderServiceOptions) {
        this.identities = options.identities ?? createIdentityFactory()
        let presentationId = Date.now()
        this.nextPresentationId = options.nextPresentationId ?? (() => ++presentationId)
        this.retry = options.retry ?? DEFAULT_PROVIDER_RETRY_POLICY
    }

    async *start(input: {
        readonly draftRef: string
        readonly draft: ProviderDraftEnvelope
        readonly turnId?: string
        readonly signal: AbortSignal
    }): AsyncIterable<ProductionProviderChunk> {
        const requestStartedAtMs = performance.now()
        const clock: AttemptClock = { providerRequestStartedAtMs: requestStartedAtMs, firstChunkAtMs: requestStartedAtMs }
        let streamCompletedAtMs: number | undefined
        // Shared by every send of this turn, before and after a first chunk.
        // A manual Retry owns this request, so its failure returns to the user
        // rather than opening a second automatic sequence.
        const retryBudget: RetryBudget = { attempts: this.retry.claimManualTakeover?.() ? this.retry.maxAttempts : 0 }
        // Quota rechecks are their own budget: waiting for a window to reset must
        // not spend the attempts that cover ordinary transient failures.
        const quotaWait: UsageLimitWaitState = { checks: 0, pastReset: false, resetRearmed: false, finalRearmed: false }
        // Prepared once: every retry below replays exactly this request, so a
        // prompt refresh or a newer journal entry cannot change a turn in flight.
        // Only a replaced handler prepares it again, for the same turn.
        let prepared: PreparedProviderRequest | undefined
        try {
            prepared = yield* this.prepareTurn(input.draft, input.signal, retryBudget)
        } finally {
            // A request that never reached its first send leaves no countdown behind.
            if (!prepared) this.retry.settled?.()
        }
        if (!prepared) return
        const turn = new TurnRequest(prepared, { ...input.draft, turnId: prepared.turnId })
        const transientId = `provider:${prepared.turnId}`
        // A GLM model served by an OpenAI-compatible gateway can write its call as
        // text instead of returning a native tool call. The reply is parsed from
        // that dialect restated in Dline's markup; history keeps what it sent.
        let replyModelId = turn.request.api.getModel().id
        let translateReply = createZaiToolMarkup(replyModelId)
        // The task can replace its handler mid-turn, and the replacement may
        // serve another model, so the dialect follows the model that answered.
        const replyMarkup = (value: string, options?: ZaiToolMarkupOptions): string => {
            const modelId = turn.request.api.getModel().id
            if (modelId !== replyModelId) {
                replyModelId = modelId
                translateReply = createZaiToolMarkup(modelId)
            }
            return translateReply(value, options)
        }
        let text = ""
        // What the chat shows of `text` so far; its tool markup is drawn as cards instead.
        let prose = ""
        // Kept across attempts: a resent stream redraws its calls on the rows the failed
        // one opened, and the presenter withdraws whichever rows the turn never settles.
        const xmlPreview = new XmlToolPreview(this.nextPresentationId)
        let reasoningText = ""
        let reasoningIndicator = new ReasoningIndicator()
        // Replay needs what the provider signed, not only what it said: Anthropic
        // drops an unsigned thinking block and the Responses API replays summaries
        // and encrypted items, so the same accumulator dev and subagents use folds them.
        const newReasoning = () => new StreamResponseHandler(() => Date.now()).getHandlers().reasonsHandler
        let reasoning = newReasoning()
        const nativeTools = new Map<string, PendingNativeTool>()
        // Hosted calls the provider ran (or deferred) in this reply; later requests replay them verbatim.
        const hostedToolBlocks: ClineAssistantContent[] = []
        // A cancelled command cannot authorize a tool in a later turn.
        const abort = () => turn.abandon()
        input.signal.addEventListener("abort", abort, { once: true })
        // Set once a turn-ending call is complete. From then on the user owns the
        // next interaction, so only the final usage is still read: anything else
        // the provider streams belongs to a continuation Dline will never render.
        let turnEnded = false
        let serverTools: ProviderServerToolPresentationSession | undefined
        let streamFailed = false
        // What the response occupies while it streams; the final usage settles it.
        let receiving = new ContextWindowReceivingTracker()
        let usage = new ProviderUsageIncrements()
        let receivingTokens = 0
        let authoritativeContextTokens = 0
        const replyRows = { reasoning: this.nextPresentationId(), text: this.nextPresentationId() }
        const partialParse = new PartialParseTimer()
        // One attempt's own bounded detector: prose and readable reasoning are the only
        // output it judges, and a repeated unit is reported once for that channel.
        const loopDetector = createGenerationLoopDetector()
        // The detector judges only the prose each frame added: the preview owns the
        // watermark, so a withheld tail tag that is taken back re-anchors instead of
        // being fed again. One verdict per attempt, for one channel.
        let loopVerdict: GenerationLoopVerdict | undefined

        try {
            serverTools = this.options.serverTools?.begin(turn.request.serverToolContext)
            turn.carriedServerToolTraceIds =
                (await serverTools?.resumeDeferred?.(deferredHostedResumeRequest(turn.request))) ?? new Map()
            for (;;) {
                const stream = yield* this.openStream(turn, input.signal, retryBudget, clock, quotaWait)
                if (!stream) return
                try {
                    for await (const chunk of stream) {
                        if (input.signal.aborted) break
                        if (turnEnded && chunk.type !== "usage") {
                            // Leaving the loop closes the iterator; aborting the handler also
                            // ends a transport that would otherwise stay open behind it.
                            turn.request.api.abort?.()
                            break
                        }
                        if (clock.firstContentAtMs === undefined && CONTENT_CHUNK_TYPES.has(chunk.type)) {
                            clock.firstContentAtMs = performance.now()
                        }
                        switch (chunk.type) {
                            case "usage":
                                const increment = usage.next(chunk)
                                yield { kind: "usage", usage: increment, ...(usage.currency ? { currency: usage.currency } : {}) }
                                break
                            case "text": {
                                text += chunk.text
                                const frame = partialParse.time("xml", () =>
                                    xmlPreview.read(replyMarkup(text, { holdOpenCall: true })),
                                )
                                prose = frame.prose
                                // Judge this chunk's own prose. A verdict leaves before anything of
                                // the stopped reply is shown: the check below the switch aborts the
                                // transport and closes the stream, however much it still held.
                                if (!loopVerdict && frame.proseDelta) {
                                    loopVerdict = loopDetector.observe("text", frame.proseDelta)
                                }
                                if (loopVerdict) break
                                // The prose first, so its row is opened above the cards of the calls it introduces.
                                yield { kind: "partial", transientId, text: prose, replyRows }
                                for (const card of frame.cards()) {
                                    yield {
                                        kind: "partial",
                                        transientId,
                                        text: prose,
                                        replyRows,
                                        projection: xmlCardProjection(card),
                                    }
                                }
                                break
                            }
                            case "reasoning":
                                reasoning.processReasoningDelta({
                                    provider_metadata: chunk.provider_metadata,
                                    reasoning: chunk.reasoning,
                                    signature: chunk.signature,
                                    details:
                                        chunk.details === undefined
                                            ? []
                                            : Array.isArray(chunk.details)
                                              ? chunk.details
                                              : [chunk.details],
                                    redacted_data: chunk.redacted_data,
                                    redacted_phase: chunk.redacted_phase,
                                })
                                const action = reasoningIndicator.decide({
                                    hasPlainReasoning: Boolean(chunk.reasoning),
                                    hasEncryptedReasoning: Boolean(chunk.redacted_data),
                                    assistantTextStarted: prose.length > 0,
                                    hasPendingNativeToolUse: nativeTools.size > 0,
                                })
                                if (chunk.reasoning) reasoningText += chunk.reasoning
                                // Encrypted or redacted payloads are not words the model wrote.
                                if (!loopVerdict) {
                                    const readable = readableReasoning(chunk.reasoning)
                                    if (readable) loopVerdict = loopDetector.observe("reasoning", readable)
                                }
                                if (loopVerdict) break
                                if (action === "open_placeholder") {
                                    yield { kind: "partial", transientId, text: prose, reasoning: "", replyRows }
                                } else if (action === "publish_text") {
                                    yield {
                                        kind: "partial",
                                        transientId,
                                        text: prose,
                                        reasoning: reasoningText,
                                        replyRows,
                                    }
                                }
                                break
                            case "tool_calls":
                                // Reply rows were reserved before any native or XML call could claim a row.
                                const partialBlock = partialParse.time("native", () => {
                                    this.consumeNativeTool(nativeTools, chunk)
                                    return this.previewNativeTool(nativeTools.get(chunk.dline_tid))
                                })
                                // The completed chunk may omit the name, so it is read from the call
                                // the earlier deltas accumulated.
                                if (chunk.phase === "completed" && isTurnEndingToolName(nativeTools.get(chunk.dline_tid)?.name))
                                    turnEnded = true
                                yield {
                                    kind: "partial",
                                    transientId,
                                    text: prose,
                                    replyRows,
                                    projection: {
                                        kind: "provider.tool_partial",
                                        dlineTid: chunk.dline_tid,
                                        provisional: true,
                                        ...(partialBlock ? { block: partialBlock } : {}),
                                    },
                                }
                                break
                            case "server_tool":
                                if (chunk.replay) hostedToolBlocks.push(chunk.replay)
                                await serverTools?.consume(chunk)
                                yield {
                                    kind: "partial",
                                    transientId,
                                    text: prose,
                                    projection: {
                                        kind: "provider.server_tool",
                                        tool: chunk.tool,
                                        phase: chunk.phase,
                                        dlineTid: chunk.dline_tid,
                                    },
                                }
                                break
                        }
                        if (loopVerdict) {
                            // Abort first, before this frame settles anything and before the SDK
                            // reports its own AbortError for a transport this stops. Leaving the
                            // stream is the next statement, so a reply that repeated inside one
                            // chunk still ends here instead of waiting for the provider's next read.
                            turn.request.api.abort?.("generation_loop")
                            break
                        }
                        const estimate = receiving.apply(chunk)
                        if (
                            estimate.receivingTokens !== receivingTokens ||
                            estimate.authoritativeContextTokens !== authoritativeContextTokens
                        ) {
                            receivingTokens = estimate.receivingTokens
                            authoritativeContextTokens = estimate.authoritativeContextTokens
                            yield { kind: "receiving", receivingTokens, authoritativeContextTokens }
                        }
                    }
                    streamCompletedAtMs = performance.now()
                    break
                } catch (error) {
                    if (input.signal.aborted) throw error
                    // A provider can refuse a request for length after its first chunk too.
                    const overflow = checkContextWindowExceededError(error) && this.options.contextRecovery !== undefined
                    const notice = overflow ? undefined : await this.midStreamRetry(error, turn.request, retryBudget, quotaWait)
                    if (!overflow && !notice) throw error
                    // The rows the failed stream showed are transient and keyed by this
                    // turn's stream, so the resent stream rewrites them from scratch.
                    // Nothing it streamed was acted on: tool calls only run from the
                    // final reply, so the resent stream starts the reply over.
                    text = ""
                    prose = ""
                    reasoningText = ""
                    reasoningIndicator = new ReasoningIndicator()
                    reasoning = newReasoning()
                    nativeTools.clear()
                    hostedToolBlocks.length = 0
                    receiving = new ContextWindowReceivingTracker()
                    usage = new ProviderUsageIncrements()
                    receivingTokens = 0
                    authoritativeContextTokens = 0
                    turnEnded = false
                    // The resent stream starts the reply over, so it is judged from scratch.
                    loopDetector.reset()
                    xmlPreview.resetProse()
                    loopVerdict = undefined
                    // Hosted calls the dropped stream left open get no result from it;
                    // the resent stream opens its own rows.
                    await serverTools?.finalizeOpen(DROPPED_HOSTED_CALL_REASON)
                    if (!notice) {
                        if (yield* this.truncateTurn(turn, input.signal, retryBudget)) continue
                        if (input.signal.aborted) return
                        throw error
                    }
                    yield { kind: "retry", notice }
                    const waited = await this.retry.wait(notice.delayMs, input.signal)
                    if (waited === "handed_back") throw error
                    if (waited !== "send" || input.signal.aborted) return
                    if (turn.stale && !(yield* this.reprepare(turn, input.signal, retryBudget))) return
                }
            }
        } catch (error) {
            streamFailed = true
            // A stream the user stopped ends however its transport reports it.
            if (!input.signal.aborted) throw describedFailure(turn.request, error)
        } finally {
            await serverTools?.finalizeOpen(
                input.signal.aborted
                    ? "Provider-hosted tool cancelled before it returned a result."
                    : streamFailed
                      ? DROPPED_HOSTED_CALL_REASON
                      : "Provider stream ended before this hosted tool call returned a result.",
            )
            input.signal.removeEventListener("abort", abort)
            // However the stream ends, no countdown remains for the chat to show.
            this.retry.settled?.()
            partialParse.flush()
        }
        if (loopVerdict && !input.signal.aborted) {
            // The reply never settled, so it is not a turn: cancellation still wins, and
            // what the provider already ran is carried as fact rather than replayed prose.
            // Only the identity the provider signed survives: its readable reasoning is
            // the very text that repeated, so replaying it would invite the same reply.
            const content: ClineAssistantContent[] = [...hostedToolBlocks, ...reasoning.getRedactedThinking()]
            yield { kind: "generation_loop", transientId, channel: loopVerdict.channel, content }
            return
        }
        if (input.signal.aborted) {
            const reasoningContent: ClineAssistantContent[] = [...reasoning.getRedactedThinking()]
            const thinking = reasoning.getCurrentReasoning()
            if (thinking) reasoningContent.push(thinking)
            const interrupted = interruptedTurn(reasoningContent, reasoningText, assistantProse(replyMarkup(text)))
            if (interrupted) yield { kind: "interrupted", transientId, ...interrupted }
            return
        }
        if (streamCompletedAtMs !== undefined) {
            this.options.onRequestTiming?.(calculateApiRequestTiming({ requestStartedAtMs, ...clock, streamCompletedAtMs }))
            yield { kind: "timing", timing: attemptTimingOf(clock, streamCompletedAtMs) }
        }

        // The request that produced the stream decides how its reply is read.
        // A provider can still return native tool_use blocks to a request that
        // described its tools as markup (Claude Code does); those calls are
        // the model's actual reply, so dropping them would lose the turn.
        const request = turn.request
        // The reply is parsed from the model's dialect, while history keeps what it sent.
        const replyText = replyMarkup(text)
        const materialized =
            request.nativeTools || nativeTools.size > 0
                ? this.materializeNativeTools(nativeTools, replyText, xmlPreview)
                : this.materializeXmlTools(replyText, xmlPreview)
        // The provider opens its reply with the results of calls an earlier reply
        // deferred, and only accepts the next request when the turn keeps them first.
        const hostedTurn = splitResumedHostedResults(hostedToolBlocks)
        const content: ClineAssistantContent[] = [...hostedTurn.resumed, ...reasoning.getRedactedThinking()]
        const thinking = reasoning.getCurrentReasoning()
        if (thinking) content.push(thinking)
        // Hosted calls ran before the visible answer, so they precede it in the stored turn.
        content.push(...hostedTurn.others)
        // History records what the model actually sent. A call it wrote as markup
        // beside native tools stays markup there: turning it into a native call
        // would replay an invented call id the provider never issued.
        const historyText = request.nativeTools ? text : materialized.text
        if (historyText.trim().length > 0) content.push({ type: "text", text: historyText })
        const recorded = (tool: ToolUse) => !request.nativeTools || tool.isNativeToolCall === true
        content.push(...materialized.tools.filter(recorded).map((tool) => this.toAssistantToolUse(tool)))
        // The execution pool then admits only the first ending and skips any later ending.
        const orderedTools = orderTurnEndingContentBlocks(materialized.tools)
        const firstEnding = orderedTools.find((tool) => isTurnEndingToolName(tool.name))
        const presentedTools = orderedTools.filter((tool) => !isTurnEndingToolName(tool.name) || tool === firstEnding)
        const blocks = await Promise.all(
            orderedTools.map((tool, index) => this.createBlock(request, tool, index, recorded(tool))),
        )
        const ending = usage.ending()
        yield {
            kind: "final",
            turnId: request.turnId,
            transientId,
            text: materialized.text,
            ...(reasoningText.length > 0 ? { reasoning: reasoningText } : {}),
            content,
            ...(request.modelInfo === undefined ? {} : { modelInfo: request.modelInfo }),
            modelCustom: request.api.isCustomModel?.() === true,
            ...(ending === undefined ? {} : { ending }),
            mode: blocks.length > 1 ? request.mode : "serial",
            blocks,
            ...(presentedTools.length > 0 ? { toolRows: presentedTools.map((tool) => tool.ts) } : {}),
        }
    }

    recordUsage(usage: Readonly<Record<string, number>>): void {
        this.options.onUsage?.(usage)
    }

    /**
     * Open the request's stream, sending it again until it produces a first chunk.
     *
     * Only a failure before the first chunk is replayed here: nothing reached the
     * conversation or the chat yet, so the same request can simply be sent
     * again. A stream that fails later is sent again by `start`, which first
     * clears what the failed stream showed.
     *
     * A deterministic tool-pairing rejection is not transient, so waiting would
     * repeat it. The conversation is rebuilt with canonical pairing once and
     * sent immediately; a second rejection fails the request.
     *
     * A handler the task replaced meanwhile (a Profile, Mode or configuration
     * change) prepares the turn again before the next attempt. An attempt that
     * failed after its handler was replaced is sent again at once without
     * spending the retry budget: the replacement aborted it, or its failure
     * belonged to a provider the task no longer uses.
     *
     * Returns undefined when cancellation ended the attempt.
     */
    private async *openStream(
        turn: TurnRequest,
        signal: AbortSignal,
        budget: RetryBudget,
        clock: AttemptClock,
        quota: UsageLimitWaitState,
    ): AsyncGenerator<ProductionProviderChunk, AsyncIterable<ApiStreamChunk> | undefined> {
        try {
            return yield* this.sendUntilFirstChunk(turn, signal, budget, clock, quota)
        } finally {
            // However the loop ends, no countdown remains for the chat to show.
            this.retry.settled?.()
        }
    }

    /**
     * Prepare the turn's request, preparing it again while its failure may pass.
     *
     * Preparation rebuilds the handler, validates its credentials and resolves
     * the prompt, so a dropped connection or a briefly unavailable owner fails
     * it as easily as a send. It spends the turn's retry budget and shows the
     * same countdown; a failure only the user can resolve, such as a Profile
     * that cannot be admitted, ends the request at once. The caller settles
     * the countdown, which may go on into the sends that follow.
     *
     * Returns undefined when cancellation ended it.
     */
    private async *prepareTurn(
        draft: ProviderDraftEnvelope,
        signal: AbortSignal,
        budget: RetryBudget,
    ): AsyncGenerator<ProductionProviderChunk, PreparedProviderRequest | undefined> {
        for (;;) {
            let failure: unknown
            try {
                return await this.options.requests.prepare(draft, signal)
            } catch (error) {
                failure = error
            }
            if (signal.aborted) return undefined
            if (budget.attempts >= this.retry.maxAttempts || !isRetryableProviderError(failure)) throw failure
            budget.attempts++
            const delayMs = this.retry.delayMs(budget.attempts)
            Logger.warn(`[provider] request preparation failed; retry ${budget.attempts} in ${delayMs}ms`, failure)
            yield {
                kind: "retry",
                notice: {
                    attempt: budget.attempts,
                    maxAttempts: this.retry.maxAttempts,
                    delayMs,
                    errorMessage: describeExecutorFailure("provider", failure),
                },
            }
            const waited = await this.retry.wait(delayMs, signal)
            if (waited === "cancelled" || signal.aborted) return undefined
            // The user took the failure back, so it ends the request as an exhausted budget would.
            if (waited === "handed_back") throw failure
        }
    }

    /**
     * Prepare the same turn again and send it from now on: for the handler that
     * replaced its own, or through `through` after a truncation. False only
     * when cancellation ended it.
     */
    private async *reprepare(
        turn: TurnRequest,
        signal: AbortSignal,
        budget: RetryBudget,
        through?: JournalWatermark,
    ): AsyncGenerator<ProductionProviderChunk, boolean> {
        if (!through) Logger.info("[provider] the task replaced its handler; preparing the turn for the new handler")
        const prepared = yield* this.prepareTurn(turn.draftThrough(through), signal, budget)
        if (!prepared) return false
        turn.adopt(prepared, through)
        return true
    }

    /**
     * Answer a refusal for length by removing settled history and preparing the
     * turn through what is left. Waiting cannot make the request fit, so this
     * spends no retry, and it repeats while each truncation removes more. False
     * when nothing more can be removed (a single item larger than the window),
     * or when cancellation ended it.
     */
    private async *truncateTurn(
        turn: TurnRequest,
        signal: AbortSignal,
        budget: RetryBudget,
    ): AsyncGenerator<ProductionProviderChunk, boolean> {
        const through = await this.options.contextRecovery?.truncate(signal)
        if (!through || signal.aborted || !turn.advancesTo(through)) return false
        Logger.warn("[provider] request exceeded the context window; resending with truncated history")
        return yield* this.reprepare(turn, signal, budget, through)
    }

    /**
     * Decide whether a stream that failed after its first chunk is sent again.
     *
     * A dropped stream is retried the same way however far it got, whether it
     * had streamed prose, reasoning, tool calls, hosted calls or a turn-ending
     * call: nothing in it is acted on before the reply completes, so the resent
     * request rebuilds the whole reply. Only a non-retryable error or a spent
     * budget makes the failure final. Returns the notice to show, or undefined
     * when the failure is final.
     */
    private async midStreamRetry(
        error: unknown,
        request: PreparedProviderRequest,
        budget: RetryBudget,
        quota: UsageLimitWaitState,
    ): Promise<ProviderRetryNoticeInput | undefined> {
        const provider: ProviderIdentity = { providerId: request.api.getProviderId?.(), modelId: request.api.getModel().id }
        const quotaOutcome = await this.usageLimitFailure(request, error, provider, quota)
        if (quotaOutcome.kind === "wait") return quotaOutcome.notice
        if (quotaOutcome.kind === "stop") return undefined
        // Retryability is decided before the grant is spent: a terminal failure must
        // not consume the retry a later one is entitled to.
        const retryable = quotaOutcome.kind === "past_reset" || isRetryableProviderError(error, provider)
        if (!retryable) return undefined
        const rearm = planQuotaResetRetry(quota, {
            attempts: budget.attempts,
            maxAttempts: this.retry.maxAttempts,
        })
        if (!rearm && budget.attempts >= this.retry.maxAttempts) return undefined
        if (rearm?.resetAttempts) {
            budget.attempts = 1
        } else if (rearm?.final) {
            budget.attempts = this.retry.maxAttempts
        } else {
            budget.attempts++
        }
        const delayMs = rearm ? rearm.delayMs : this.retry.delayMs(budget.attempts)
        Logger.warn(`[provider] stream failed after its first chunk; retry ${budget.attempts} in ${delayMs}ms`, error)
        return {
            attempt: budget.attempts,
            maxAttempts: this.retry.maxAttempts,
            delayMs,
            errorMessage: describeProviderError(request, error, provider),
        }
    }

    /**
     * Classify a recognized quota exhaustion for this turn.
     *
     * A holdable window before its reset returns `wait`; a window whose reset
     * time has arrived returns `past_reset` so post-reset retries can run; an
     * unholdable or check-exhausted quota returns `stop` instead of burning
     * ordinary retries against an exhausted multi-day window.
     */
    private async usageLimitFailure(
        request: PreparedProviderRequest,
        failure: unknown,
        provider: ProviderIdentity,
        quota: UsageLimitWaitState,
    ): Promise<
        | { readonly kind: "none" }
        | { readonly kind: "wait"; readonly notice: ProviderRetryNoticeInput }
        | { readonly kind: "past_reset" }
        | { readonly kind: "stop" }
    > {
        const limit = await request.api.recognizeUsageLimit?.(failure)
        if (!limit) return { kind: "none" }
        const now = Date.now()
        const hadPastReset = quota.pastReset
        const wait = advanceUsageLimitWait(limit, now, quota)
        if (!wait) {
            const resetAtMs = limit.resetAt ? Date.parse(limit.resetAt) : Number.NaN
            const reachedThisReset =
                Number.isFinite(resetAtMs) &&
                now >= resetAtMs &&
                (quota.pastReset || hadPastReset) &&
                quota.checks < MAX_USAGE_LIMIT_CHECKS
            return reachedThisReset ? { kind: "past_reset" } : { kind: "stop" }
        }
        const delayMs = Math.max(0, wait.nextCheckAtMs - now)
        Logger.warn(`[provider] quota ${limit.quotaType} is exhausted; recheck ${wait.check} in ${delayMs}ms`)
        return {
            kind: "wait",
            notice: {
                attempt: wait.check,
                maxAttempts: MAX_USAGE_LIMIT_CHECKS,
                delayMs,
                errorMessage: describeProviderError(request, failure, provider),
                usageLimit: {
                    quotaType: limit.quotaType,
                    label: limit.label,
                    ...(wait.resetAtMs !== undefined ? { resetAt: new Date(wait.resetAtMs).toISOString() } : {}),
                    ...(limit.windowSeconds !== undefined ? { windowSeconds: limit.windowSeconds } : {}),
                    nextCheckAt: new Date(wait.nextCheckAtMs).toISOString(),
                    check: wait.check,
                    maxChecks: MAX_USAGE_LIMIT_CHECKS,
                    failed: false,
                },
            },
        }
    }

    private async *sendUntilFirstChunk(
        turn: TurnRequest,
        signal: AbortSignal,
        budget: RetryBudget,
        clock: AttemptClock,
        quota: UsageLimitWaitState,
    ): AsyncGenerator<ProductionProviderChunk, AsyncIterable<ApiStreamChunk> | undefined> {
        let pairingRebuilt = false
        const messagesOf = (request: PreparedProviderRequest): ClineStorageMessage[] =>
            projectForEndpoint(request, pairingRebuilt ? repairProviderPairing(request.messages) : request.messages)
        let messages = messagesOf(turn.request)
        for (;;) {
            const request = turn.request
            const provider: ProviderIdentity = { providerId: request.api.getProviderId?.(), modelId: request.api.getModel().id }
            let iterator: AsyncIterator<ApiStreamChunk> | undefined
            let failure: unknown
            try {
                clock.providerRequestStartedAtMs = performance.now()
                clock.firstContentAtMs = undefined
                const apiStream = request.api.createMessage(request.systemPrompt, messages, request.tools, {
                    ...request.options,
                    telemetryRole: "task",
                    telemetryRequestId: request.turnId,
                    telemetryAttempt: budget.attempts,
                })
                const normalizer = createStreamNormalizer(this.identities, {
                    carriedServerToolTraceId: (functionId) => turn.carriedServerToolTraceIds.get(functionId),
                })
                // Detached on abort: a transport that cannot abort a pending read must not
                // hold Cancel until the provider decides to end the stream.
                iterator = detachOnAbort(normalizeApiStream(apiStream, normalizer), signal)[Symbol.asyncIterator]()
                const first = await iterator.next()
                if (!first.done) {
                    clock.firstChunkAtMs = performance.now()
                    return continueFrom(first.value, iterator)
                }
                failure = new Error("API stream ended without producing any content")
            } catch (error) {
                failure = error
            }
            await closeQuietly(iterator)
            if (signal.aborted) return undefined
            if (turn.stale) {
                if (!(yield* this.reprepare(turn, signal, budget))) return undefined
                messages = messagesOf(turn.request)
                continue
            }
            if (isDeterministicToolPairingError(failure)) {
                if (pairingRebuilt) throw failure
                pairingRebuilt = true
                messages = messagesOf(request)
                Logger.warn("[provider] request rejected for tool pairing; sending it once with canonical pairing")
                continue
            }
            if (checkContextWindowExceededError(failure) && this.options.contextRecovery) {
                if (yield* this.truncateTurn(turn, signal, budget)) {
                    messages = messagesOf(turn.request)
                    continue
                }
                if (signal.aborted) return undefined
                throw failure
            }
            const quotaOutcome = await this.usageLimitFailure(request, failure, provider, quota)
            if (quotaOutcome.kind === "wait") {
                yield { kind: "retry", notice: quotaOutcome.notice }
                const waited = await this.retry.wait(quotaOutcome.notice.delayMs, signal)
                if (waited === "cancelled" || signal.aborted) return undefined
                if (waited === "handed_back") throw failure
                if (turn.stale) {
                    if (!(yield* this.reprepare(turn, signal, budget))) return undefined
                    messages = messagesOf(turn.request)
                }
                continue
            }
            if (quotaOutcome.kind === "stop") throw failure
            // Retryability is decided before the grant is spent: a terminal failure must
            // not consume the retry a later one is entitled to.
            const retryable = quotaOutcome.kind === "past_reset" || isRetryableProviderError(failure, provider)
            if (!retryable) throw failure
            const rearm = planQuotaResetRetry(quota, {
                attempts: budget.attempts,
                maxAttempts: this.retry.maxAttempts,
            })
            if (!rearm && budget.attempts >= this.retry.maxAttempts) throw failure
            if (rearm?.resetAttempts) {
                budget.attempts = 1
            } else if (rearm?.final) {
                budget.attempts = this.retry.maxAttempts
            } else {
                budget.attempts++
            }
            const retries = budget.attempts
            const delayMs = rearm ? rearm.delayMs : this.retry.delayMs(retries)
            Logger.warn(`[provider] request failed before its first chunk; retry ${retries} in ${delayMs}ms`, failure)
            yield {
                kind: "retry",
                notice: {
                    attempt: retries,
                    maxAttempts: this.retry.maxAttempts,
                    delayMs,
                    errorMessage: describeProviderError(request, failure, provider),
                },
            }
            const waited = await this.retry.wait(delayMs, signal)
            if (waited === "cancelled" || signal.aborted) return undefined
            // The user took the failure back, so it ends the request as an
            // exhausted budget would, and the chat offers Retry for it.
            if (waited === "handed_back") throw failure
            if (turn.stale) {
                if (!(yield* this.reprepare(turn, signal, budget))) return undefined
                messages = messagesOf(turn.request)
            }
        }
    }

    private consumeNativeTool(tools: Map<string, PendingNativeTool>, chunk: ApiStreamToolCallsChunk): void {
        const existing = tools.get(chunk.dline_tid)
        const pending = existing ?? {
            functionId: chunk.function_id,
            dlineTid: chunk.dline_tid,
            presentationId: this.nextPresentationId(),
            name: "",
            arguments: "",
        }
        if (chunk.tool_call.function.name) pending.name = chunk.tool_call.function.name
        pending.arguments = mergeArguments(pending.arguments, chunk.tool_call.function.arguments, chunk.argumentsMode)
        if (chunk.signature) pending.signature = chunk.signature
        tools.set(chunk.dline_tid, pending)
    }

    /**
     * The card of a native call still streaming, or none while it has no name
     * or is a call only the tool gate may reveal once it settles.
     */
    private previewNativeTool(tool: PendingNativeTool | undefined): ToolUse | undefined {
        if (!tool?.name) return undefined
        const call = materializePartialNativeToolCall(tool.name, tool.arguments, this.options.resolveMcpTool)
        if (!mayPreviewToolCall(call.name)) return undefined
        return {
            type: "tool_use",
            ...call,
            partial: true,
            ts: tool.presentationId,
            isNativeToolCall: true,
            function_id: tool.functionId,
            dline_tid: tool.dlineTid,
        }
    }

    /**
     * Native tool calls arrive beside the assistant's prose, not instead of it.
     *
     * The streamed text is carried through rather than dropped: a provider that
     * answers in words and calls no tool produced a turn whose entire content was
     * discarded here, so the reply never reached the conversation or the chat.
     *
     * A model offered native tools can still write a call as markup in its prose.
     * That markup is materialized as a call like any other, so the tool gate
     * decides it: left as text it would bypass authorization entirely and show a
     * refused call to the user as if the model had said it.
     */
    private materializeNativeTools(
        tools: Map<string, PendingNativeTool>,
        text: string,
        preview: XmlToolPreview,
    ): { text: string; tools: ToolUse[] } {
        const written = this.materializeXmlTools(text, preview)
        // A gateway can return a call natively and leave the same call in the
        // text. Running both would execute it twice, so a text copy gives way to
        // the native call in the place the reply wrote it: dropping it and
        // appending the native one would reorder calls that depend on each other.
        const nativeByKey = new Map<string, PendingNativeTool[]>()
        for (const tool of tools.values()) {
            if (tool.name.length === 0) continue
            const key = duplicateCallKey(tool.name, tool.arguments)
            const queue = nativeByKey.get(key)
            if (queue) queue.push(tool)
            else nativeByKey.set(key, [tool])
        }
        const merged: ToolUse[] = []
        const placedNative = new Set<PendingNativeTool>()
        for (const tool of written.tools) {
            const key = duplicateCallKey(tool.name, tool.params)
            const native = nativeByKey.get(key)?.shift()
            if (!native) {
                merged.push(tool)
                continue
            }
            placedNative.add(native)
            merged.push(this.nativeToolUse(native))
        }
        for (const tool of tools.values()) {
            if (tool.name.length === 0 || placedNative.has(tool)) continue
            merged.push(this.nativeToolUse(tool))
        }
        return { text: written.text, tools: merged }
    }

    private nativeToolUse(tool: PendingNativeTool): ToolUse {
        return {
            type: "tool_use",
            ...materializeNativeToolCall(tool.name, tool.arguments, this.options.resolveMcpTool),
            partial: false,
            ts: tool.presentationId,
            isNativeToolCall: true,
            function_id: tool.functionId,
            dline_tid: tool.dlineTid,
            ...(tool.signature === undefined ? {} : { signature: tool.signature }),
        }
    }

    /**
     * The calls the reply wrote as markup, each on the row its preview drew.
     *
     * Only a call whose closing tag arrived is materialized; one the stream left
     * open never runs, and its card is withdrawn rather than shown as prose.
     */
    private materializeXmlTools(text: string, preview: XmlToolPreview): { text: string; tools: ToolUse[] } {
        const identities = new Map<string, { function_id: string; dline_tid: string }>()
        const blocks = parseAssistantMessage(
            text,
            preview.registry((key) => {
                const existing = identities.get(key)
                if (existing) return existing
                const created = { function_id: this.identities.nextFunctionId(), dline_tid: this.identities.nextTraceId() }
                identities.set(key, created)
                return created
            }),
        )
        return {
            text: proseOf(blocks),
            tools: blocks.filter((block): block is ToolUse => block.type === "tool_use" && !block.partial),
        }
    }

    private async createBlock(
        request: PreparedProviderRequest,
        tool: ToolUse,
        index: number,
        recorded: boolean,
    ): Promise<ProviderBlockOutput> {
        const planned = await request.planTool(tool)
        const invocation: ToolInvocationEnvelope = {
            kind: "tool_invocation",
            toolName: tool.name,
            input: tool.params,
            functionId: tool.function_id,
            dlineTid: tool.dline_tid,
            presentationId: tool.ts,
            isNativeToolCall: tool.isNativeToolCall === true,
            ...(tool.signature === undefined ? {} : { signature: tool.signature }),
            ...(recorded ? {} : { resultReplay: "text" as const }),
            ...(planned.disposition ? { disposition: planned.disposition } : {}),
            ...(planned.approval.kind === "manual" && planned.approval.externalCommand
                ? { awayCommandApproval: "manual" as const }
                : planned.approval.kind === "none" && planned.approval.awayCommand
                  ? { awayCommandApproval: "workspace" as const }
                  : {}),
        }
        return {
            blockId: tool.dline_tid,
            attempt: planned.attempt,
            index,
            lanes: planned.lanes,
            turnEnding: planned.turnEnding,
            ...(planned.disposition ? { disposition: planned.disposition } : {}),
            invocation,
            approval: planned.approval,
        }
    }

    private toAssistantToolUse(tool: ToolUse): ClineAssistantToolUseBlock {
        return {
            type: "tool_use",
            function_id: tool.function_id,
            dline_tid: tool.dline_tid,
            name: tool.name,
            input: tool.params,
            ...(tool.signature === undefined ? {} : { signature: tool.signature }),
        }
    }
}
