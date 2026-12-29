import * as path from "node:path"
import type { ApiHandler, buildApiHandler } from "@core/api"
import { recordProviderAdapterInput, recordProviderAdapterOutput } from "@core/api/debug/api-conversation-log"
import {
    disableWebFetchRoute,
    disableWebSearchRoute,
    localizeHostedWebRoutes,
    type WebSearchRoutingPlan,
} from "@core/api/server-tools"
import {
    createGenerationLoopDetector,
    type GenerationLoopChannel,
    type GenerationLoopDetector,
    type GenerationLoopVerdict,
    readableReasoning,
} from "@core/api/stream/generation-loop-detector"
import { StreamBudget } from "@core/api/stream/StreamBudget"
import { createIdentityFactory } from "@core/api/transform/block-identity"
import type { ApiStopReason } from "@core/api/transform/stream"
import { createStreamNormalizer, normalizeApiStream } from "@core/api/transform/stream-identity-normalizer"
import { ApiUsageAccumulator } from "@core/api/transform/usage-accumulator"
import { declaredAnthropicHostedToolNames } from "@core/api/utils/messages_api_support"
import { ToolUse } from "@core/assistant-message"
import { createImageProfileResolverForProfile } from "@core/image-generation/runtime"
import { PromptProfile } from "@core/prompts/profiles/types"
import { formatResponse } from "@core/prompts/responses"
import { getSystemPrompt, type SystemPromptContext } from "@core/prompts/system-prompt"
import { LITE_TOOL_IDS, STANDARD_TOOL_IDS } from "@core/prompts/tools/tool-ids"
import {
    buildTurnFailureFeedback,
    ConsecutiveTurnFailures,
    classifyToollessTurn,
    describeTurnFailure,
    type TurnFailure,
    type TurnFailureKind,
} from "@core/prompts/turn-diagnosis"
import { isRetryableProviderError } from "@core/task/auto-retry"
import { getRetryDelay, MAX_AUTO_RETRY_ATTEMPTS } from "@core/task/auto-retry-schedule"
import { deepSeekMarkup, isDeepSeekModel } from "@core/task/executors/provider/service/DeepSeekMarkup"
import { resolveRequestWebSearchRoutingPlan } from "@core/task/RequestApiScope"
import { StreamResponseHandler } from "@core/task/StreamResponseHandler"
import { DEFAULT_API_PROVIDER } from "@shared/api"
import {
    ClineAssistantContent,
    ClineStorageMessage,
    ClineTextContentBlock,
    ClineUserContent,
    projectInternalMessagesForProvider,
} from "@shared/messages"
import { splitResumedHostedResults } from "@shared/messages/hosted-tool-deferral"
import type { ProviderTelemetryRole } from "@shared/provider-attempt-observer"
import { resolvePromptProfile } from "@shared/resolve-prompt-profile"
import { Logger } from "@shared/services/Logger"
import { ClineTool, DlineDefaultTool } from "@shared/tools"
import { ContextManager } from "@/core/context/context-management/ContextManager"
import { ContextBudgetLedger } from "@/core/context/context-management/context-budget-ledger"
import { checkContextWindowExceededError } from "@/core/context/context-management/context-error-handling"
import { DEFAULT_TOKEN_PER_BYTE } from "@/core/context/context-management/context-window-projection"
import {
    computeCompactTrigger,
    computeSummarizeBudget,
    getContextWindowInfo,
    resolveConfiguredContextWindow,
    shouldCompactProjectedUsage,
} from "@/core/context/context-management/context-window-utils"
import { HostRegistryInfo } from "@/registry"
import { resolveLocalWebToolCapabilities } from "@/services/web-tools/LocalWebToolCapabilities"
import { boundToolText, MAX_TOOL_RESULT_TEXT_BYTES } from "@/shared/content-limits"
import { ApiFormat, ServerTool } from "@/shared/proto/dline/models/metadata"
import { isNativeToolCallingConfig } from "@/utils/model-utils"
import type { UsageToolCall } from "../../telemetry/UsageToolCalls"
import { canonicalizeAttemptCompletionParams } from "../attempt-completion-params"
import { partitionDeferredHostedCalls } from "../deferred-hosted-rows"
import { type DeferredServerToolCall, ServerToolLifecycle } from "../ServerToolLifecycle"
import { DefaultToolHandlerState, type ToolHandlerState } from "../state/ToolHandlerState"
import { ToolExecutorCoordinator } from "../ToolExecutorCoordinator"
import { ToolValidator } from "../ToolValidator"
import type { TaskConfig } from "../types/TaskConfig"
import { resolveToolResultBudget } from "../utils/tool-result-budget"
import type { AgentBaseConfig } from "./AgentConfigLoader"
import { forwardProviderAttempt } from "./SubagentAttemptForwarding"
import { SUBAGENT_COMPLETION_CONTRACT, SubagentBuilder, type SubagentCapabilityConfig } from "./SubagentBuilder"
import { resolveSubagentCapabilitySelection, type SubagentCapabilitySelection } from "./SubagentCapabilitySelection"
import { buildContextBudgetSection, resolveFinalResultTokens } from "./SubagentContextBudget"
import {
    compactSubagentConversation,
    estimateSubagentContext,
    subagentCompactTriggerOptions,
    truncateSubagentConversation,
} from "./SubagentContextCompaction"
import { buildContextUsageSection, buildFinishReminder, exceedsContextConvergenceThreshold } from "./SubagentConvergenceGate"
import type { SubagentFinishReason, SubagentProgressUpdate, SubagentRunStats } from "./SubagentExecutor"
import { appendHostedServerToolFailureNotice, type HostedServerToolFailure } from "./SubagentHostedFailureNotice"
import { appendLoopStopRecovery, appendUserFeedback, describeLoopStop, loopStopBackoffMs } from "./SubagentLoopRecovery"
import {
    buildSubagentOutputBudgetPrompt,
    resolveSubagentOutputBudget,
    truncateTextToSubagentOutputBudget,
} from "./SubagentOutputBudget"
import type { SubagentSelection } from "./SubagentProfile"
import { SubagentProseStream } from "./SubagentProseStream"
import { type FrozenSubagentRoundContext, SubagentRoundContextProjection } from "./SubagentRoundContextProjection"
import { SubagentRoundUsageSettlement } from "./SubagentRoundUsageSettlement"
import {
    formatToolCallPreview,
    normalizeToolCallArguments,
    parseNonNativeToolCalls,
    pushSubagentToolResultBlock,
    type SubagentToolCall,
    serializeToolResult,
    toAssistantToolUseBlock,
    toToolUseParams,
} from "./SubagentToolCallMessages"
import { observeSubagentToolExecution, reportSubagentPlainTextWarning } from "./SubagentTurnHealth"

/**
 * Effective mistakes after which a run stops. Plain text is weighted 5:1;
 * other unusable responses count immediately, and a successful tool clears all.
 */
const MAX_CONSECUTIVE_TURN_FAILURES = 5
/**
 * Every subagent run reports Usage under one role, whatever the subagent is named.
 *
 * Subagent names are free-form user configuration; deriving a role from them
 * would let a name such as `reviewer-opus` relabel ordinary subagent spend.
 */
const SUBAGENT_TELEMETRY_ROLE = "subagent" satisfies ProviderTelemetryRole
/**
 * How many times one run may hand a hosted-tool stream failure back to the model.
 *
 * Recovery returns control to the subagent instead of ending the run, so it needs
 * a ceiling: a provider failing on every attempt would otherwise loop until the
 * turn budget ran out.
 */
const MAX_HOSTED_SERVER_TOOL_RECOVERIES = 2
/**
 * Reasons a hosted call is force-closed. They stay tool-neutral because one
 * lifecycle carries both web search and code execution, and a single
 * `finalizeOpen` may close several calls of different tools at once.
 */
const HOSTED_SERVER_TOOL_STREAM_FAILED_REASON = "Provider stream failed before this hosted tool call returned a result."
/**
 * A hosted call force-closed because the reply repeated itself.
 *
 * It is not a stream failure and not a cancellation: the provider may well have
 * completed the call, so the reason must not tell the model the connection died.
 */
const HOSTED_SERVER_TOOL_LOOP_STOPPED_REASON = "Subagent reply repeated itself before this hosted tool call returned a result."
const HOSTED_SERVER_TOOL_STREAM_ENDED_REASON = "Provider stream ended before this hosted tool call returned a result."
const HOSTED_SERVER_TOOL_CANCELLED_REASON = "Subagent run cancelled before this hosted tool call returned a result."
const HOSTED_SERVER_TOOL_DEFERRED_ABANDONED_REASON =
    "The provider never ran this deferred hosted call: no later request of the subagent could resume it."
const MAX_STREAM_ATTEMPTS = MAX_AUTO_RETRY_ATTEMPTS + 1

export interface SubagentRunnerOptions {
    /** Keep ordinary subagents coupled to parent Task cancellation unless an explicit Activity owns their lifecycle. */
    inheritTaskAbort?: boolean
    /** Original child task only; omission supplies no rule-condition path evidence. */
    taskText?: string
    /** Read current YAML capability intent once per new run, including explicit Retry. */
    reloadCapabilityConfig?: () => Promise<SubagentCapabilityConfig>
}

function formatApiFormat(apiFormat: ApiFormat | undefined): string | undefined {
    if (apiFormat === undefined) return undefined
    return ApiFormat[apiFormat]?.toLowerCase()
}

/**
 * Explain why a run stopped after repeated failed responses.
 *
 * The main task decides what to do with a failed subagent, so it gets every
 * diagnosis in order rather than a generic protocol error, plus whatever the run
 * had already reasoned out so that work is not silently discarded.
 */
function buildConsecutiveFailureError(
    failures: readonly TurnFailure[],
    usesNativeToolCalls: boolean,
    partialFindings: string,
): string {
    const lines = [
        "Subagent stopped after repeated responses without a usable tool call:",
        ...failures.map((failure) => `- ${describeTurnFailure(failure, usesNativeToolCalls)}`),
    ]
    const findings = partialFindings.trim()
    if (findings) lines.push("", "Partial findings recovered from the run (incomplete and unverified):", findings)
    return lines.join("\n")
}

export type SubagentRunStatus = "completed" | "failed" | "cancelled"

export interface SubagentRunResult {
    status: SubagentRunStatus
    result?: string
    error?: string
    retryable?: boolean
    stats: SubagentRunStats
}

interface SubagentRequestUsageState {
    inputTokens: number
    outputTokens: number
    cacheWriteTokens: number
    cacheReadTokens: number
    totalTokens: number
    totalCost?: number
    currency?: string
}

interface SubagentUsageState {
    currentRequest: SubagentRequestUsageState
    lastRequest?: SubagentRequestUsageState
}

interface SubagentContextState {
    conversationHistoryDeletedRange?: [number, number]
    roundContexts: SubagentRoundContextProjection
}

function createEmptyRequestUsageState(): SubagentRequestUsageState {
    return {
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        totalTokens: 0,
    }
}

/**
 * Decide whether a Provider chunk already produced output that a retry cannot replay.
 *
 * Providers emit scaffolding before any answer: Anthropic adaptive thinking opens a
 * thinking block and streams `signature_delta` with empty reasoning text, and both
 * Anthropic and Codex emit standalone separators for subsequent text blocks. None of
 * that commits a Provider turn. Reasoning remains retryable, but its accumulator must
 * be reset whenever the attempt is discarded so failed content is never replayed.
 *
 * Treating every non-usage chunk as observable disabled the whole backoff sequence for
 * adaptive-thinking models, because the scaffolding always precedes the failure.
 */
function waitForSubagentRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
        return Promise.reject(signal.reason ?? new Error("Subagent retry wait was aborted."))
    }

    return new Promise((resolve, reject) => {
        let timer: NodeJS.Timeout | undefined
        const onAbort = () => {
            if (timer) clearTimeout(timer)
            signal?.removeEventListener("abort", onAbort)
            reject(signal?.reason ?? new Error("Subagent retry wait was aborted."))
        }

        timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort)
            resolve()
        }, delayMs)
        signal?.addEventListener("abort", onAbort, { once: true })
    })
}

/**
 * How long a caller waits for an abandoned tool before reclaiming its slot.
 *
 * Long enough for a normal host request or terminal write to unwind, short
 * enough that one wedged tool cannot stall an entire batch.
 */
const ABANDONED_TOOL_SETTLE_TIMEOUT_MS = 30_000

/** Raised when a tool wait is abandoned because the run was interrupted. */
class SubagentToolInterruptedError extends Error {
    constructor() {
        super("Subagent tool execution was interrupted.")
        this.name = "SubagentToolInterruptedError"
    }
}

export class SubagentRunner {
    private readonly agent: SubagentBuilder
    private readonly apiHandler: ApiHandler
    private readonly allowedTools: DlineDefaultTool[]
    private readonly identityFactory = createIdentityFactory()
    private activeApiAbort: (() => void) | undefined
    private activeRetryAbortController: AbortController | undefined
    private abortRequested = false
    private finishRequested: SubagentFinishReason | undefined
    private completionOnly = false
    private running = false
    /** The run that has not unwound yet; a retry waits for it instead of racing it. */
    private activeRun: Promise<SubagentRunResult> | undefined
    /** This run's share of the main task's context budget; absent when the call carried none. */
    private activeBudget: TaskConfig["contextBudget"]
    private activeCommandExecutions = 0
    private abortingCommands = false
    private apiLogRequestIndex = 0
    /** The instrumented Usage request of the turn in flight; each turn runs its own tools. */
    private readonly roundUsage: SubagentRoundUsageSettlement
    private interruptionController: AbortController | undefined
    private activeToolState: DefaultToolHandlerState | undefined
    /** Capture the parent's operation scope once; a later rearm cannot revive this run. */
    private inheritedOperationSignal: AbortSignal | undefined
    /**
     * Tool executions the run stopped waiting for but that are still running.
     *
     * An interrupted run reports `cancelled` immediately while the abandoned
     * tool keeps holding a terminal, a file handle or a host request. Treating
     * the run as finished at that moment would free a concurrency slot the
     * machine has not actually reclaimed, so the abandoned work is tracked and
     * the owner of the slot can wait for it.
     */
    private readonly abandonedToolExecutions = new Set<Promise<unknown>>()
    /**
     * Abandoned work whose capacity cost has already been handed to a budget.
     *
     * A runner outlives its attempts, so a tool wedged during attempt 1 is
     * still in `abandonedToolExecutions` when a retry finishes. Without this
     * record the retry would charge the same wedged tool a second time and
     * shrink the allowance below the work that is genuinely outstanding.
     */
    private readonly claimedAbandonedWork = new Set<Promise<unknown>>()
    /**
     * Per-run detection of an attempt that stopped adding information.
     *
     * Each attempt feeds the readable output it produced, and only the attempt
     * that tripped it is dropped. The state is request-local because a run's
     * earlier turns are already part of its transcript: re-reading them would
     * report a repetition that has already been answered.
     */
    private readonly loopDetector: GenerationLoopDetector = createGenerationLoopDetector()
    /**
     * Abort for the Provider send currently in flight, captured per send.
     *
     * A loop stop must end one stream without touching the run: the run-level
     * controller would also cancel the parent's scope and the interruption
     * signal, which loop recovery deliberately keeps alive.
     */
    private activeAttemptAbort: (() => void) | undefined
    /** Consecutive loop-stopped attempts; reset by any turn that produced a usable result. */
    private consecutiveLoopStops = 0
    /** What the detector reported for the attempt in flight, handed to the stop branch after the stream closes. */
    private pendingLoopVerdict: GenerationLoopVerdict | undefined

    constructor(
        private baseConfig: TaskConfig,
        subagentName = "subagent",
        agentConfig?: AgentBaseConfig,
        private readonly options: SubagentRunnerOptions = {},
        selection?: SubagentSelection,
    ) {
        this.agent = new SubagentBuilder(baseConfig, subagentName, agentConfig, selection)
        this.apiHandler = this.agent.getApiHandler()
        this.allowedTools = this.agent.getAllowedTools()
        // Built here, not in a field initializer: `baseConfig` is a constructor
        // parameter property, so it does not exist while initializers run.
        this.roundUsage = new SubagentRoundUsageSettlement(baseConfig.taskId, SUBAGENT_TELEMETRY_ROLE)
    }

    /**
     * Settle the turn that just ran its tools.
     *
     * The Provider stream reported its usage; the tools it asked for are only
     * known now, so this is where the request's logical execution closes with
     * real tool outcomes instead of a zero-tool Provider-only claim.
     */
    private settleRoundToolExecution(toolCalls: readonly UsageToolCall[]): void {
        this.roundUsage.settleTools(toolCalls)
    }

    /** End the turn's deferred settlement when its Provider stream asked for no tool. */
    private releaseRoundToolDeferral(): void {
        this.roundUsage.release()
    }

    async abort(): Promise<void> {
        this.abortRequested = true
        this.activeToolState?.cancelOperations("subagent_run_cancelled")
        await this.interruptActiveWork("abort")
    }

    async requestFinish(reason: SubagentFinishReason): Promise<boolean> {
        if (!this.canAcceptFinishRequest()) return false
        this.finishRequested = reason
        await this.interruptActiveWork("finish")
        return true
    }

    /**
     * Ask the run to converge without disturbing the turn already in flight.
     *
     * Context pressure is observed from the run's own usage accounting, at a
     * point where the current response has already been paid for. Interrupting
     * it would discard work that is complete, so the order is recorded and takes
     * effect when the next turn is composed.
     */
    private requestFinishAfterCurrentTurn(reason: SubagentFinishReason): boolean {
        if (!this.canAcceptFinishRequest()) return false
        this.finishRequested = reason
        return true
    }

    private canAcceptFinishRequest(): boolean {
        return Boolean(this.running) && !this.finishRequested && !this.completionOnly && !this.shouldAbort()
    }

    /**
     * Wait for a tool call, but stop waiting once the run is interrupted.
     *
     * Cooperative handlers receive the run's operation signal. A handler that
     * ignores it can still be wedged on a parser lock or host request, so racing
     * the interruption signal releases the runner's wait while retaining the
     * abandoned work for resource and capacity accounting.
     */
    private async executeToolWithInterruption<T>(execute: () => Promise<T>): Promise<T> {
        const signal = this.interruptionController?.signal
        const toolExecution = execute()
        if (!signal) return toolExecution
        // An abort that already happened is still an abandonment: the tool has
        // started and holds resources. Bailing out before the tracking below
        // would free the slot while that work continues, so the same path is
        // taken whether the signal fires before or during the wait.
        if (signal.aborted) {
            this.trackAbandonedTool(toolExecution)
            throw new SubagentToolInterruptedError()
        }
        let onAbort: (() => void) | undefined
        try {
            return await Promise.race([
                toolExecution,
                new Promise<never>((_, reject) => {
                    onAbort = () => reject(new SubagentToolInterruptedError())
                    signal.addEventListener("abort", onAbort, { once: true })
                }),
            ])
        } finally {
            if (onAbort) signal.removeEventListener("abort", onAbort)
            if (signal.aborted) this.trackAbandonedTool(toolExecution)
        }
    }

    /**
     * Keep an abandoned tool observable after the run has moved on.
     *
     * The rejection is swallowed here because nothing is waiting on the result
     * any more; the purpose of holding the promise is only to know when the
     * work stops.
     *
     * @param toolExecution The still-running tool call.
     */
    private trackAbandonedTool(toolExecution: Promise<unknown>): void {
        const settled = Promise.resolve(toolExecution).catch(() => undefined)
        this.abandonedToolExecutions.add(settled)
        void settled.finally(() => {
            this.abandonedToolExecutions.delete(settled)
            this.claimedAbandonedWork.delete(settled)
        })
    }

    /**
     * Wait until every tool this run abandoned has stopped.
     *
     * Resolves immediately when nothing was abandoned, which is the normal
     * path. A caller that releases a concurrency permit on the run's behalf
     * awaits this first so the reported capacity matches the real one.
     *
     * The wait is bounded: a tool that never settles is exactly the failure
     * this mechanism exists for, and blocking forever would stop the remaining
     * batch items from ever running. On timeout the caller proceeds and the
     * capacity estimate is knowingly optimistic rather than deadlocked.
     *
     * @param timeoutMs Maximum time to wait before giving up.
     * @returns Whether all abandoned work stopped within the deadline.
     */
    /**
     * Take ownership of the abandoned work nobody is accounting for yet.
     *
     * A caller that gave up waiting uses this to keep accounting honest: the
     * permit can go back while the allowance stays reduced until the returned
     * promise settles. The claim is one-shot, because the same wedged tool
     * survives into later attempts on this runner and must be charged once,
     * not once per attempt.
     *
     * @returns A promise settling when every newly claimed tool stops, or
     *   undefined when nothing is outstanding beyond what was already claimed.
     */
    claimOutstandingAbandonedWork(): Promise<unknown> | undefined {
        const unclaimed = [...this.abandonedToolExecutions].filter((work) => !this.claimedAbandonedWork.has(work))
        if (unclaimed.length === 0) return undefined
        for (const work of unclaimed) {
            this.claimedAbandonedWork.add(work)
        }
        return Promise.all(unclaimed)
    }

    async whenAbandonedWorkSettled(timeoutMs = ABANDONED_TOOL_SETTLE_TIMEOUT_MS): Promise<boolean> {
        const deadline = Date.now() + timeoutMs
        while (this.abandonedToolExecutions.size > 0) {
            const remaining = deadline - Date.now()
            if (remaining <= 0) return false
            let timer: NodeJS.Timeout | undefined
            const expired = new Promise<"expired">((resolve) => {
                timer = setTimeout(() => resolve("expired"), remaining)
            })
            try {
                const outcome = await Promise.race([Promise.all([...this.abandonedToolExecutions]), expired])
                if (outcome === "expired") return false
            } finally {
                if (timer) clearTimeout(timer)
            }
        }
        return true
    }

    /**
     * End the Provider send that is in flight, and nothing else.
     *
     * A stop is scoped to one send: the run keeps its controllers, its
     * interruption signal and its parent's scope, because the next request of
     * the same run still needs all three.
     */
    private interruptCurrentAttempt(): void {
        try {
            this.activeAttemptAbort?.()
        } catch (error) {
            Logger.error("[SubagentRunner] failed to stop the attempt that repeated itself", error)
        }
    }

    /**
     * Feed one attempt's readable output to the detector.
     *
     * Only the newest delta is offered, and only the readable part: a fenced
     * block in the reply is data, and a redacted reasoning payload carries no
     * words the model chose. The first verdict ends the attempt immediately —
     * waiting for the stream to finish would pay for the rest of the repetition.
     */
    private observeLoopChunk(channel: GenerationLoopChannel, delta: string): void {
        if (this.pendingLoopVerdict !== undefined) return
        const verdict = this.loopDetector.observe(channel, delta)
        if (verdict === undefined) return
        this.pendingLoopVerdict = verdict
        Logger.warn(
            `[SubagentRunner] Stopping a repeating ${verdict.channel} (unit=${verdict.unitLength} chars, repeated=${verdict.repetitions}).`,
        )
        this.interruptCurrentAttempt()
    }

    /** Claim the verdict the stop branch acts on, clearing it in the same step. */
    private takePendingLoopVerdict(): GenerationLoopVerdict | undefined {
        const verdict = this.pendingLoopVerdict
        this.pendingLoopVerdict = undefined
        return verdict
    }

    private async interruptActiveWork(action: "abort" | "finish"): Promise<void> {
        this.activeRetryAbortController?.abort()
        // Only an abort abandons an in-flight tool. `finish` is a cooperative
        // wind-down that still wants the current tool's result before steering the
        // next turn to attempt_completion.
        if (action === "abort") this.interruptionController?.abort()
        try {
            this.activeApiAbort?.()
        } catch (error) {
            Logger.error(`[SubagentRunner] failed to ${action} active API stream`, error)
        }

        if (this.activeCommandExecutions > 0 && !this.abortingCommands && this.baseConfig.callbacks.cancelRunningCommandTool) {
            this.abortingCommands = true
            try {
                await this.baseConfig.callbacks.cancelRunningCommandTool()
            } catch (error) {
                Logger.error(`[SubagentRunner] failed to ${action} running command execution`, error)
            } finally {
                this.abortingCommands = false
            }
        }
    }

    private shouldAbort(): boolean {
        return this.abortRequested || this.inheritedOperationSignal?.aborted === true
    }

    private async getWorkspaceMetadataJson(): Promise<string | null> {
        try {
            return (
                (await this.baseConfig.workspaceManager?.buildWorkspacesJson()) ??
                JSON.stringify(
                    {
                        workspaces: {
                            [this.baseConfig.cwd]: {
                                hint: path.basename(this.baseConfig.cwd) || this.baseConfig.cwd,
                            },
                        },
                    },
                    null,
                    2,
                )
            )
        } catch (error) {
            Logger.warn("[SubagentRunner] Failed to build workspace metadata block", error)
            return null
        }
    }

    /**
     * Build the static environment block carried by the initial user message.
     *
     * Context usage is deliberately excluded: it changes every turn and is
     * attached to the outgoing request instead, so the stored transcript keeps a
     * single stable copy of the workspace facts.
     */
    private buildEnvironmentBlock(workspacesJson: string | null): string | null {
        if (!workspacesJson) return null
        return `<environment_details>\n# Workspace Configuration\n${workspacesJson}\n</environment_details>`
    }

    /**
     * Run the subagent, serializing against a run that has not unwound yet.
     *
     * A retry can be requested while the previous run is still settling: an
     * aborted stream, a hosted tool lifecycle, and a running command all unwind
     * asynchronously. Both runs share this instance, so starting the second one
     * eagerly let it reset `abortRequested` and replace the abort controllers the
     * first one was still using. The two runs then cancelled each other's
     * requests and overwrote each other's results. Waiting for the previous run
     * keeps one live run per runner without silently refusing the retry.
     */
    async run(prompt: string, onProgress: (update: SubagentProgressUpdate) => void): Promise<SubagentRunResult> {
        while (this.activeRun) {
            await this.activeRun.catch(() => undefined)
        }
        // One consumer of the main task's budget per run: it draws a share while
        // working and counts its result the moment it returns.
        const budget = this.baseConfig.contextBudget?.child()
        this.activeBudget = budget
        const execution = this.execute(prompt, onProgress)
        this.activeRun = execution
        let settled: SubagentRunResult | undefined
        try {
            settled = await execution
            return settled
        } finally {
            budget?.end(settled?.result ? Buffer.byteLength(settled.result, "utf8") : 0)
            if (this.activeBudget === budget) this.activeBudget = undefined
            if (this.activeRun === execution) this.activeRun = undefined
        }
    }

    private async execute(prompt: string, onProgress: (update: SubagentProgressUpdate) => void): Promise<SubagentRunResult> {
        this.abortRequested = false
        this.finishRequested = undefined
        this.completionOnly = false
        this.running = true
        this.activeRetryAbortController = new AbortController()
        this.interruptionController = new AbortController()
        const state = new DefaultToolHandlerState()
        this.activeToolState = state
        const parentSignal = this.options.inheritTaskAbort === false ? undefined : this.baseConfig.taskState.operationSignal
        this.inheritedOperationSignal = parentSignal
        const onParentAbort = () => {
            if (this.activeToolState !== state) return
            void this.abort().catch((error) => Logger.error("[SubagentRunner] Failed to cancel inherited operation scope", error))
        }
        this.loopDetector.reset()
        this.consecutiveLoopStops = 0
        this.pendingLoopVerdict = undefined
        const turnFailures = new ConsecutiveTurnFailures(MAX_CONSECUTIVE_TURN_FAILURES)
        // Latest narrative text produced by the run, used to salvage findings if
        // the model never converts them into an attempt_completion result.
        let latestAssistantNarrative = ""
        const contextState: SubagentContextState = {
            roundContexts: new SubagentRoundContextProjection(),
        }
        let contextManager = new ContextManager()
        const usageState: SubagentUsageState = {
            currentRequest: createEmptyRequestUsageState(),
        }
        const stats: SubagentRunStats = {
            toolCalls: 0,
            inputTokens: 0,
            outputTokens: 0,
            cacheWriteTokens: 0,
            cacheReadTokens: 0,
            totalCost: 0,
            currency: "",
            contextTokens: 0,
            contextWindow: 0,
            contextUsagePercentage: 0,
        }
        let activeHostedServerToolLifecycle: ServerToolLifecycle | undefined
        // Hosted calls a response deferred behind its client tools; the next request of this run may resume them.
        let deferredHostedCalls: DeferredServerToolCall[] = []

        try {
            const mode = "act" as const
            const api = this.apiHandler
            const imageGenerationService = this.baseConfig.services.imageGenerationService.withProfileResolver(
                createImageProfileResolverForProfile({
                    profileId: this.agent.getProfileId(),
                    profileName: this.agent.getProfileName(),
                }),
            )
            const outputBudget = resolveSubagentOutputBudget(this.baseConfig, this.agent.getConfiguredMaxOutputTokens())
            const promptWithBudget = buildSubagentOutputBudgetPrompt(prompt)
            // The subagent's own tool results fill its own context, so they share
            // what is left of its window the way the main task's results share the task's.
            // The same W its compaction trigger uses: the user's Maximum context bounds both.
            const toolBudget = new ContextBudgetLedger({
                contextWindow: () =>
                    resolveConfiguredContextWindow(
                        stats.contextWindow > 0 ? stats.contextWindow : getContextWindowInfo(api).contextWindow,
                        {
                            maxContextTokens:
                                this.baseConfig.services.stateManager.getGlobalSettingsKey("autoCondenseMaxContextTokens"),
                        },
                    ),
                occupiedTokens: () => stats.contextTokens,
                tokenPerByte: () => DEFAULT_TOKEN_PER_BYTE,
            })
            this.activeApiAbort = api.abort?.bind(api)
            parentSignal?.addEventListener("abort", onParentAbort, { once: true })
            if (parentSignal?.aborted) onParentAbort()

            // Use handler's provider ID to avoid cross-task interference from global StateManager
            const providerId = api.getProviderId?.() ?? DEFAULT_API_PROVIDER
            const model = api.getModel()
            const apiFormat = api.getSelectedApiFormat?.() ?? model.info.apiFormats?.[0]
            const providerInfo = {
                providerId,
                selectedApiFormat: apiFormat,
                model,
                mode,
                customPrompt: this.baseConfig.services.stateManager.getGlobalSettingsKey("customPrompt"),
            }
            const promptProfile = resolvePromptProfile({
                modelId: providerInfo.model.id,
                contextWindow: providerInfo.model.info.capabilities?.contextWindow,
            })
            const profileTools: readonly DlineDefaultTool[] =
                promptProfile === PromptProfile.Lite ? LITE_TOOL_IDS : STANDARD_TOOL_IDS
            const allowedTools = new Set(this.allowedTools.filter((tool) => profileTools.includes(tool)))
            const webToolsEnabled =
                this.baseConfig.webToolsEnabled ??
                this.baseConfig.services.stateManager.getGlobalSettingsKey("clineWebToolsEnabled") === true
            stats.contextWindow = providerInfo.model.info.capabilities?.contextWindow || 0
            const useNativeToolCalls = isNativeToolCallingConfig(providerInfo)
            const deepSeekXml = !useNativeToolCalls && isDeepSeekModel(model.id)
            const webSearchRoutingPlan = this.resolveAllowedWebRoutingPlan(api, webToolsEnabled, useNativeToolCalls)
            const turnFailureFeedback = (failure: TurnFailure): string => {
                const feedback = buildTurnFailureFeedback(failure, {
                    usesNativeToolCalls: useNativeToolCalls,
                    availableTools: this.completionOnly ? [DlineDefaultTool.ATTEMPT] : [...allowedTools],
                    finishing: this.completionOnly,
                })
                // A subagent that answered in prose believes it is done; restate how a run ends.
                const completionMisunderstood = failure.kind === "text_only" || failure.kind === "missing_completion_result"
                return completionMisunderstood ? `${feedback}\n\n${SUBAGENT_COMPLETION_CONTRACT}` : feedback
            }
            const failAfterConsecutiveTurnFailures = (): SubagentRunResult => {
                const partialFindings = truncateTextToSubagentOutputBudget(
                    latestAssistantNarrative,
                    resolveFinalResultTokens(outputBudget.outputTokens, this.activeBudget),
                )
                const error = buildConsecutiveFailureError(turnFailures.list(), useNativeToolCalls, partialFindings)
                onProgress({ status: "failed", error, stats: { ...stats } })
                return { status: "failed", error, stats }
            }
            const reasoning = this.agent.getReasoningConfig()
            onProgress({
                status: "running",
                runtime: {
                    profileName: this.agent.getProfileName(),
                    providerId,
                    modelId: providerInfo.model.id,
                    apiFormat: formatApiFormat(apiFormat),
                    thinkingEnabled: reasoning?.enableThinking,
                    reasoningEffort: reasoning?.effort,
                    thinkingBudgetTokens: reasoning?.thinkingBudget,
                },
                stats: { ...stats },
            })

            const host = HostRegistryInfo.get()
            const selection = await resolveSubagentCapabilitySelection(
                this.baseConfig,
                (await this.options.reloadCapabilityConfig?.()) ?? this.agent.getCapabilityConfig(),
                this.options.taskText ?? "",
                [...allowedTools],
                promptProfile,
            )
            const context: SystemPromptContext = {
                providerInfo,
                promptProfile,
                cwd: this.baseConfig.cwd,
                ide: host?.platform || "Unknown",
                skills: selection.skills,
                capabilities: {
                    ...selection.capabilities,
                    mcpResources: selection.mcpServers
                        .filter((server) => server.disabled !== true && server.status === "connected")
                        .flatMap((server) =>
                            (server.resources ?? []).map((resource) => ({
                                server: server.name,
                                uri: resource.uri,
                                name: resource.name,
                                description: resource.description ?? "",
                            })),
                        ),
                },
                ...selection.ruleInstructions,
                taskCapabilityToggles: selection.capabilityToggles,
                mcpHub: { getServers: () => selection.mcpServers },
                mcpToolsOnDemand: true,
                // A subagent keeps no TODO list, so its tools must not offer task_progress.
                focusChainSettings: { ...this.baseConfig.focusChainSettings, enabled: false },
                browserSettings: this.baseConfig.browserSettings,
                yoloModeToggled: false,
                selectedApiFormat: apiFormat,
                enableNativeToolCalls: useNativeToolCalls,
                isSubagentRun: true,
                disableTools: Object.values(DlineDefaultTool).filter((tool) => !allowedTools.has(tool)),
                clineWebToolsEnabled: webToolsEnabled,
                webSearchRoutingPlan,
                localWebToolCapabilities: resolveLocalWebToolCapabilities(
                    this.baseConfig.services.stateManager.getGlobalSettingsKey("localWebSearchEngine"),
                ),
                imageGenerationAvailable: imageGenerationService.hasAvailableProfile(),
            }

            const generated = await getSystemPrompt(context)
            // A finish request keeps this prompt and tool list unchanged and only
            // appends a reminder: swapping either would invalidate the provider's
            // prompt cache exactly when the run is out of time. The runner itself
            // refuses every tool except attempt_completion once finishing.
            const systemPrompt = this.agent.buildSystemPrompt(generated.systemPrompt)
            const nativeTools = generated.tools?.filter((tool) => {
                if ("function" in tool) {
                    return allowedTools.has(tool.function.name as DlineDefaultTool)
                }
                if ("name" in tool && typeof tool.name === "string") {
                    return allowedTools.has(tool.name as DlineDefaultTool)
                }
                return false
            })
            const workspacesJson = await this.getWorkspaceMetadataJson()
            const workspaceMetadataEnvironmentBlock = this.buildEnvironmentBlock(workspacesJson)

            if (useNativeToolCalls && (!nativeTools || nativeTools.length === 0)) {
                const error = "Subagent tool requires native tool calling support."
                onProgress({ status: "failed", error, stats })
                return { status: "failed", error, stats }
            }

            if (this.shouldAbort()) {
                await this.abort()
                const error = "Subagent run cancelled."
                onProgress({ status: "cancelled", error, stats: { ...stats } })
                return { status: "cancelled", error, retryable: true, stats }
            }

            const conversation: ClineStorageMessage[] = [
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: promptWithBudget,
                        } as ClineTextContentBlock,
                        // Server-side task loop checks require workspace metadata to be present in the
                        // initial user message of subagent runs.
                        ...(workspaceMetadataEnvironmentBlock
                            ? [
                                  {
                                      type: "text",
                                      text: workspaceMetadataEnvironmentBlock,
                                  } as ClineTextContentBlock,
                              ]
                            : []),
                    ],
                },
            ]

            const contextInput = (pending?: FrozenSubagentRoundContext) => ({
                api,
                systemPrompt,
                tools: nativeTools,
                webSearchRoutingPlan,
                messages: contextState.roundContexts.project(
                    contextManager.getTruncatedMessages(conversation, contextState.conversationHistoryDeletedRange),
                    contextState.conversationHistoryDeletedRange,
                    pending,
                ),
            })
            let hostedServerToolRecoveries = 0

            while (true) {
                if (this.shouldAbort()) {
                    await this.abort()
                    const error = "Subagent run cancelled."
                    onProgress({ status: "cancelled", error, stats: { ...stats } })
                    return { status: "cancelled", error, retryable: true, stats }
                }
                if (this.finishRequested && !this.completionOnly) {
                    this.completionOnly = true
                    this.activeRetryAbortController = new AbortController()
                    conversation.push({
                        role: "user",
                        content: [{ type: "text", text: buildFinishReminder(this.finishRequested, useNativeToolCalls) }],
                    })
                }

                const autoCompactEnabled = this.baseConfig.services.stateManager.getGlobalSettingsKey("useAutoCondense") === true
                if (autoCompactEnabled && !this.finishRequested) {
                    const compactionInput = {
                        ...contextInput(),
                        config: this.baseConfig,
                        profile: generated.profile,
                        environment: workspaceMetadataEnvironmentBlock ?? undefined,
                        signal: this.activeRetryAbortController.signal,
                    }
                    const pressure = Math.max(usageState.lastRequest?.totalTokens ?? 0, estimateSubagentContext(compactionInput))
                    if (this.shouldCompactBeforeNextRequest(pressure, api)) {
                        let compacted: ClineStorageMessage[]
                        try {
                            compacted = await compactSubagentConversation(compactionInput)
                        } catch (error) {
                            // A finish request cancels hidden work but still needs its ordinary final turn.
                            if (this.finishRequested && !this.shouldAbort()) continue
                            throw error
                        }
                        conversation.splice(0, conversation.length, ...compacted)
                        // Materialized overlays belong to the old message indexes, never to the new summary/tail.
                        contextManager = new ContextManager()
                        contextState.conversationHistoryDeletedRange = undefined
                        contextState.roundContexts = new SubagentRoundContextProjection()
                        usageState.lastRequest = undefined
                        stats.contextTokens = estimateSubagentContext({ ...compactionInput, messages: compacted })
                        stats.contextUsagePercentage =
                            stats.contextWindow > 0 ? (stats.contextTokens / stats.contextWindow) * 100 : 0
                        onProgress({ stats: { ...stats } })
                    }
                } else if (
                    !autoCompactEnabled &&
                    usageState.lastRequest &&
                    this.shouldCompactBeforeNextRequest(usageState.lastRequest.totalTokens, api)
                ) {
                    const compactResult = truncateSubagentConversation(
                        contextManager,
                        conversation,
                        contextState.conversationHistoryDeletedRange,
                    )
                    contextState.conversationHistoryDeletedRange = compactResult.conversationHistoryDeletedRange
                    usageState.lastRequest = undefined
                }

                // Ephemeral ts factory for subagent internal parsing.
                // Uses Date.now() monotonic counter — subagent UI is not
                // rendered via main task presentation, so these ts values
                // only need to satisfy the ToolUse type contract.
                let ephemeralTs = Date.now()
                const streamHandler = new StreamResponseHandler(() => ++ephemeralTs)
                const { reasonsHandler, toolUseHandler } = streamHandler.getHandlers()
                usageState.currentRequest = createEmptyRequestUsageState()
                const requestUsage = usageState.currentRequest
                // Every exit from the stream has to settle, including a recovered
                // hosted-tool failure. Skipping it would drop this request's cost and
                // leave the next turn's compaction check reading a stale token sample.
                const settleRequestUsage = (): void => {
                    usageState.lastRequest = { ...requestUsage }
                }
                let recoveredFromHostedServerToolFailure = false
                /** This attempt ended because it repeated itself, not because the transport failed. */
                let stoppedForLoop = false
                // Each turn judges only its own output: earlier turns are already
                // answered, so re-reading them would report a repetition that is gone.
                this.loopDetector.reset()
                this.pendingLoopVerdict = undefined

                let assistantText = ""
                let assistantTextSignature: string | undefined
                let proseStream = new SubagentProseStream(deepSeekXml)
                let requestId: string | undefined
                // Completed provider-hosted calls (web search/fetch results) the endpoint needs back
                // verbatim on later requests; without them the subagent loses what it just looked up.
                const hostedToolBlocks: ClineAssistantContent[] = []
                const countedHostedServerToolIds = new Set<string>()
                // Both a provider-sent `failed` phase and a force-close from
                // `finalizeOpen` emit through this same callback, so collecting here
                // catches every failure without inspecting lifecycle internals.
                const failedHostedServerTools: HostedServerToolFailure[] = []
                const requestWebSearchRoutingPlan = webSearchRoutingPlan
                activeHostedServerToolLifecycle = new ServerToolLifecycle(requestWebSearchRoutingPlan, true, (update) => {
                    if (!countedHostedServerToolIds.has(update.dlineTid)) {
                        countedHostedServerToolIds.add(update.dlineTid)
                        stats.toolCalls += 1
                    }
                    if (update.status === "failed") {
                        failedHostedServerTools.push({
                            tool: update.tool,
                            query: update.query,
                            error: update.error ?? "The provider reported no error detail.",
                        })
                    }
                    // Report the tool that actually ran: a hardcoded name would attribute
                    // sandbox work to web search in progress output.
                    const toolName =
                        update.tool === ServerTool.CODE_EXECUTION
                            ? "code_execution"
                            : update.tool === ServerTool.WEB_FETCH
                              ? "web_fetch"
                              : "web_search"
                    onProgress({
                        stats: { ...stats },
                        latestToolCall: toolName,
                        event:
                            update.status === "completed" || update.status === "failed"
                                ? {
                                      kind: "tool_result",
                                      phase: "final",
                                      toolCallId: update.dlineTid,
                                      toolName,
                                      toolStatus: update.status,
                                      error: update.error,
                                  }
                                : {
                                      kind: "tool_call",
                                      phase: "delta",
                                      toolCallId: update.dlineTid,
                                      toolName,
                                      toolStatus: "started",
                                  },
                    })
                })

                const deferral = partitionDeferredHostedCalls(deferredHostedCalls, conversation, {
                    protocol: api.getHostedToolReplayProtocol?.(),
                    replayHostedTools: declaredAnthropicHostedToolNames(requestWebSearchRoutingPlan?.serverTools),
                })
                deferredHostedCalls = []
                activeHostedServerToolLifecycle.adopt(deferral.abandoned)
                await activeHostedServerToolLifecycle.failDeferred(HOSTED_SERVER_TOOL_DEFERRED_ABANDONED_REASON)
                activeHostedServerToolLifecycle.adopt(deferral.carried)
                for (const call of deferral.carried) countedHostedServerToolIds.add(call.dlineTid)
                const carriedTraceIds = new Map(deferral.carried.map((call) => [call.functionId, call.dlineTid]))

                const roundUsageAccumulator = new ApiUsageAccumulator()
                let roundStopReason: ApiStopReason | undefined
                // This request carries every tool result produced so far.
                toolBudget.clearStaged()
                const roundContext = contextState.roundContexts.freeze(
                    conversation,
                    [
                        buildContextUsageSection(
                            {
                                contextTokens: stats.contextTokens,
                                contextWindow: stats.contextWindow,
                            },
                            autoCompactEnabled,
                        ),
                        buildContextBudgetSection(this.activeBudget, outputBudget.outputTokens),
                    ]
                        .filter((section): section is string => Boolean(section))
                        .join("\n\n") || undefined,
                )
                const providerStream = this.streamWithRetry(
                    api,
                    systemPrompt,
                    conversation,
                    nativeTools,
                    providerInfo.providerId,
                    providerInfo.model.id,
                    contextManager,
                    contextState,
                    roundContext,
                    requestWebSearchRoutingPlan,
                    () => {
                        reasonsHandler.reset()
                        assistantText = ""
                        assistantTextSignature = undefined
                        proseStream = new SubagentProseStream(deepSeekXml)
                        requestId = undefined
                        hostedToolBlocks.length = 0
                        // A discarded attempt's repetition says nothing about the retry.
                        this.loopDetector.reset()
                        this.pendingLoopVerdict = undefined
                    },
                    onProgress,
                )
                const stream = normalizeApiStream(
                    providerStream,
                    createStreamNormalizer(this.identityFactory, {
                        carriedServerToolTraceId: (functionId) => carriedTraceIds.get(functionId),
                    }),
                )

                const streamBudget = new StreamBudget()
                const hostedLifecycle = activeHostedServerToolLifecycle
                const cancelStream = async () => {
                    await hostedLifecycle.finalizeOpen(HOSTED_SERVER_TOOL_CANCELLED_REASON)
                    await this.abort()
                    const error = "Subagent run cancelled."
                    onProgress({ status: "cancelled", error, stats: { ...stats } })
                    return { status: "cancelled" as const, error, retryable: true, stats }
                }
                try {
                    for await (const chunk of stream) {
                        const pause = streamBudget.pause()
                        if (pause) await pause
                        if (this.shouldAbort()) return await cancelStream()
                        switch (chunk.type) {
                            case "usage": {
                                requestId = requestId ?? chunk.provider_metadata?.response_id
                                // Take this send's resolved total, not the sum of its deltas.
                                // A Provider may publish an estimate and replace it with the
                                // final total; `getUsage()` is that total and is what the
                                // mandatory transport wrapper reports for the same send.
                                // Accumulating deltas kept the estimate and disagreed with it.
                                const settled = roundUsageAccumulator.apply(chunk).usage
                                if (chunk.stopReason) roundStopReason = chunk.stopReason
                                // The send's total replaces what this request contributed
                                // before, so the run total moves by exactly the difference.
                                // Adding the total itself would count it again on every chunk.
                                stats.inputTokens += settled.inputTokens - requestUsage.inputTokens
                                stats.outputTokens += settled.outputTokens - requestUsage.outputTokens
                                stats.cacheWriteTokens += settled.cacheWriteTokens - requestUsage.cacheWriteTokens
                                stats.cacheReadTokens += settled.cacheReadTokens - requestUsage.cacheReadTokens
                                requestUsage.inputTokens = settled.inputTokens
                                requestUsage.outputTokens = settled.outputTokens
                                requestUsage.cacheWriteTokens = settled.cacheWriteTokens
                                requestUsage.cacheReadTokens = settled.cacheReadTokens
                                if (chunk.windowTokens === null) {
                                    const input = contextInput(roundContext)
                                    input.messages.push({ role: "assistant", content: assistantText })
                                    requestUsage.totalTokens = estimateSubagentContext(input)
                                } else {
                                    requestUsage.totalTokens = roundUsageAccumulator.getWindowUsage().contextTokens
                                }
                                if (chunk.totalCost !== undefined) {
                                    const previousCost = requestUsage.totalCost ?? 0
                                    requestUsage.totalCost =
                                        chunk.usageMode === "delta" ? previousCost + chunk.totalCost : chunk.totalCost
                                    requestUsage.currency = chunk.currency
                                    stats.totalCost += requestUsage.totalCost - previousCost
                                    stats.currency = chunk.currency ?? ""
                                }
                                stats.contextTokens = requestUsage.totalTokens
                                stats.contextUsagePercentage =
                                    stats.contextWindow > 0 ? (stats.contextTokens / stats.contextWindow) * 100 : 0
                                onProgress({ stats: { ...stats } })

                                // Past this point the remaining window has to carry the
                                // final result, so the run converges from the next turn on.
                                if (!autoCompactEnabled && exceedsContextConvergenceThreshold(stats)) {
                                    if (this.requestFinishAfterCurrentTurn("context_pressure")) {
                                        Logger.warn(
                                            "[SubagentRunner] Context usage crossed the convergence threshold; steering the next turn to attempt_completion.",
                                        )
                                    }
                                }
                                break
                            }
                            case "text":
                                requestId = requestId ?? chunk.provider_metadata?.response_id
                                assistantText += chunk.text || ""
                                assistantTextSignature = chunk.signature || assistantTextSignature
                                const proseDelta = proseStream.append(chunk.text || "")
                                if (proseDelta) {
                                    onProgress({ event: { kind: "assistant_message", phase: "delta", text: proseDelta } })
                                    // Judge the prose the run would have shown, never the tool markup.
                                    this.observeLoopChunk("text", proseDelta)
                                }
                                break
                            case "tool_calls":
                                requestId = requestId ?? chunk.provider_metadata?.response_id
                                toolUseHandler.processToolUseDelta(
                                    {
                                        type: "tool_use",
                                        name: chunk.tool_call.function?.name,
                                        input: normalizeToolCallArguments(chunk.tool_call.function?.arguments),
                                        signature: chunk.signature,
                                    },
                                    {
                                        function_id: chunk.function_id,
                                        dline_tid: chunk.dline_tid,
                                        provider_metadata: chunk.provider_metadata,
                                    },
                                )
                                break
                            case "server_tool": {
                                requestId = requestId ?? chunk.provider_metadata?.response_id
                                if (chunk.replay) hostedToolBlocks.push(chunk.replay)
                                await activeHostedServerToolLifecycle.consume(chunk)
                                break
                            }
                            case "reasoning": {
                                requestId = requestId ?? chunk.provider_metadata?.response_id
                                const details = chunk.details
                                    ? Array.isArray(chunk.details)
                                        ? chunk.details
                                        : [chunk.details]
                                    : []
                                reasonsHandler.processReasoningDelta({
                                    provider_metadata: chunk.provider_metadata,
                                    reasoning: chunk.reasoning,
                                    signature: chunk.signature,
                                    details,
                                    redacted_data: chunk.redacted_data,
                                    redacted_phase: chunk.redacted_phase,
                                })
                                if (chunk.reasoning) {
                                    onProgress({ event: { kind: "thinking", phase: "delta", text: chunk.reasoning } })
                                }
                                // Encrypted and signature-only payloads are not words the model wrote.
                                const readable = readableReasoning(chunk.reasoning)
                                if (readable) this.observeLoopChunk("reasoning", readable)
                                break
                            }
                        }

                        // A parent cancel outranks the stop: the run is over, not pausing.
                        if (this.shouldAbort()) return await cancelStream()
                        if (this.pendingLoopVerdict !== undefined) {
                            stoppedForLoop = true
                            break
                        }
                    }
                } catch (streamError) {
                    // The abort this runner issued itself is the stop, not a fault: an
                    // interrupted send surfaces here as an abort error of the transport.
                    if (this.pendingLoopVerdict !== undefined) {
                        stoppedForLoop = true
                    } else {
                        // A hosted call is unreplayable, so a stream dying after one started
                        // used to end the entire run. Hand the failure back to the model
                        // instead, but only when a hosted call actually failed: every other
                        // error is an internal fault that must keep propagating rather than
                        // be absorbed by this narrow recovery.
                        if (this.shouldAbort()) throw streamError

                        // Close first, then decide. A call that was merely open has not
                        // reported a failure yet, so testing the collected failures before
                        // this would miss the very case this recovery exists for. Closing
                        // routes it through the same callback a provider-sent failure uses.
                        await activeHostedServerToolLifecycle.finalizeOpen(HOSTED_SERVER_TOOL_STREAM_FAILED_REASON)

                        if (failedHostedServerTools.length === 0) throw streamError
                        if (hostedServerToolRecoveries >= MAX_HOSTED_SERVER_TOOL_RECOVERIES) throw streamError
                        // The assistant message is only pushed after the stream drains, so a
                        // mid-stream failure leaves a trailing user message to fold into.
                        if (!appendHostedServerToolFailureNotice(conversation, failedHostedServerTools)) throw streamError

                        hostedServerToolRecoveries += 1
                        recoveredFromHostedServerToolFailure = true
                        Logger.warn(
                            `[SubagentRunner] Provider stream failed after ${failedHostedServerTools.length} hosted tool failure(s); returning control to the subagent model.`,
                        )
                    }
                }
                contextState.roundContexts.commit(roundContext)
                // Settle before looping so the recovered turn is billed and sampled
                // exactly like a turn that drained normally.
                if (recoveredFromHostedServerToolFailure) {
                    settleRequestUsage()
                    continue
                }
                if (stoppedForLoop) {
                    const loopVerdict = this.takePendingLoopVerdict()
                    this.loopDetector.reset()
                    // A parent cancel happened while the stop was unwinding: it owns the outcome.
                    if (this.shouldAbort()) return await cancelStream()
                    // Close what the Provider already ran, then bill it. A hosted call
                    // cannot be asked for again, so its result survives the dropped reply.
                    await activeHostedServerToolLifecycle.finalizeOpen(HOSTED_SERVER_TOOL_LOOP_STOPPED_REASON)
                    deferredHostedCalls = activeHostedServerToolLifecycle.deferredCalls()
                    settleRequestUsage()
                    // The request asked for no tool of this run: nothing was admitted, so
                    // its deferred settlement ends now instead of waiting for outcomes.
                    this.releaseRoundToolDeferral()
                    if (loopVerdict !== undefined) {
                        this.consecutiveLoopStops += 1
                        const channel = loopVerdict.channel
                        const stopMessage = describeLoopStop(channel)
                        // Non-terminal: the run is still working, so the notice is progress
                        // and the entry keeps moving rather than reading as a failed run.
                        onProgress({ error: stopMessage, stats: { ...stats } })
                        // No stop count ends the run here: the existing turn-failure,
                        // output-budget and parent-cancel owners keep that authority.
                        if (failedHostedServerTools.length > 0) {
                            appendHostedServerToolFailureNotice(conversation, failedHostedServerTools)
                        }
                        appendLoopStopRecovery(conversation, hostedToolBlocks, channel)
                        const delayMs = loopStopBackoffMs(this.consecutiveLoopStops)
                        if (delayMs > 0) {
                            try {
                                await waitForSubagentRetry(delayMs, this.activeRetryAbortController?.signal)
                            } catch (waitError) {
                                if (this.shouldAbort()) throw waitError
                            }
                        }
                    }
                    await Promise.resolve()
                    continue
                }

                await activeHostedServerToolLifecycle.finalizeOpen(HOSTED_SERVER_TOOL_STREAM_ENDED_REASON)
                deferredHostedCalls = activeHostedServerToolLifecycle.deferredCalls()

                // A clean end needs no notice: the provider already surfaced the failed
                // call inside the response the model just produced, so the model has
                // seen it and answered with that knowledge.
                settleRequestUsage()

                // Keep the most recent narrative so a run that never converges can
                // still hand back what it had reasoned out.
                const markup = deepSeekXml ? deepSeekMarkup(assistantText) : assistantText
                const assistantProse = markup === undefined ? assistantText : SubagentProseStream.final(markup)
                if (assistantProse) latestAssistantNarrative = assistantProse

                const nativeFinalizedToolCalls: SubagentToolCall[] = toolUseHandler.getAllFinalizedToolUses().map((toolCall) => {
                    if (!toolCall.function_id || !toolCall.dline_tid) {
                        throw new Error(`Canonical subagent tool call is missing identity: tool=${toolCall.name}`)
                    }
                    return {
                        function_id: toolCall.function_id,
                        dline_tid: toolCall.dline_tid,
                        provider_metadata: toolCall.provider_metadata,
                        signature: toolCall.signature,
                        name: toolCall.name,
                        input: toolCall.input,
                        isNativeToolCall: true,
                    }
                })
                const parsedNonNativeToolCalls =
                    useNativeToolCalls || markup === undefined ? [] : parseNonNativeToolCalls(markup, this.identityFactory)
                const fallbackNonNativeToolCalls = nativeFinalizedToolCalls.map((toolCall) => ({
                    ...toolCall,
                    isNativeToolCall: false,
                }))

                let finalizedToolCalls: SubagentToolCall[] = []
                let usedStructuredNonNativeFallback = false
                if (useNativeToolCalls) {
                    finalizedToolCalls = nativeFinalizedToolCalls
                } else if (parsedNonNativeToolCalls.length > 0) {
                    finalizedToolCalls = parsedNonNativeToolCalls
                } else if (fallbackNonNativeToolCalls.length > 0) {
                    // Defensive fallback: if non-native mode receives structured tool call chunks,
                    // execute them but serialize results as plain text to avoid tool_result pairing mismatches.
                    Logger.warn(
                        "[SubagentRunner] Received structured tool_calls while native tool calling is disabled; falling back to non-native result serialization.",
                    )
                    usedStructuredNonNativeFallback = true
                    finalizedToolCalls = fallbackNonNativeToolCalls
                }
                if (this.finishRequested && !this.completionOnly) {
                    const validCompletion = finalizedToolCalls.some((call) => {
                        if (call.name !== DlineDefaultTool.ATTEMPT) return false
                        return Boolean(toToolUseParams(call.input).result?.trim())
                    })
                    if (!validCompletion) {
                        this.completionOnly = true
                        this.activeRetryAbortController = new AbortController()
                        conversation.push({
                            role: "user",
                            content: [{ type: "text", text: buildFinishReminder(this.finishRequested, useNativeToolCalls) }],
                        })
                        await Promise.resolve()
                        continue
                    }
                }

                const assistantContent: ClineAssistantContent[] = [...reasonsHandler.getRedactedThinking()]
                const thinkingBlock = reasonsHandler.getCurrentReasoning()
                if (thinkingBlock) {
                    assistantContent.push({ ...thinkingBlock })
                }
                // Hosted calls ran before the visible answer, so they precede it in the stored turn.
                const hostedTurn = splitResumedHostedResults(hostedToolBlocks)
                assistantContent.unshift(...hostedTurn.resumed)
                assistantContent.push(...hostedTurn.others)
                if (assistantText.trim().length > 0) {
                    if (assistantProse) {
                        onProgress({ event: { kind: "assistant_message", phase: "final", text: assistantProse } })
                    }
                    assistantContent.push({
                        type: "text",
                        text: assistantText,
                        signature: assistantTextSignature,
                    })
                }
                if (usedStructuredNonNativeFallback && assistantText.trim().length === 0) {
                    assistantContent.push({
                        type: "text",
                        text: `Tool calls: ${finalizedToolCalls.map((call) => call.name).join(", ")}`,
                    })
                }
                if (useNativeToolCalls) {
                    assistantContent.push(...finalizedToolCalls.map(toAssistantToolUseBlock))
                }
                // Preserve every provider-issued assistant block before adding runtime feedback.
                // In particular, signed or redacted reasoning carries multi-turn continuity even
                // when the response contains no visible text or tool call.
                if (assistantContent.length > 0) {
                    conversation.push({
                        role: "assistant",
                        content: assistantContent,
                        provider_metadata: requestId && !usedStructuredNonNativeFallback ? { response_id: requestId } : undefined,
                    })
                }

                if (finalizedToolCalls.length === 0) {
                    const failure = classifyToollessTurn(
                        {
                            visibleText: assistantText,
                            reasoningPresent: assistantContent.some(
                                (block) => block.type === "thinking" || block.type === "redacted_thinking",
                            ),
                            outputTokens: requestUsage.outputTokens,
                            stopReason: roundStopReason,
                        },
                        [...allowedTools],
                    )
                    turnFailures.record(failure)
                    // This send asked for no tool, so its deferred settlement is over.
                    this.releaseRoundToolDeferral()
                    if (failure.kind === "text_only")
                        reportSubagentPlainTextWarning(
                            providerInfo.providerId,
                            providerInfo.model.id,
                            this.apiHandler.isCustomModel?.() === true,
                        )
                    // Shape only, never content: enough to tell a truncated, reasoning-only,
                    // or malformed response apart when a run misbehaves in the field.
                    Logger.warn(
                        `[SubagentRunner] Response without a tool call: kind=${failure.kind} stopReason=${roundStopReason ?? "unreported"} textChars=${assistantText.trim().length} reasoning=${assistantContent.some((block) => block.type === "thinking" || block.type === "redacted_thinking")} outputTokens=${requestUsage.outputTokens} nativeTools=${useNativeToolCalls} consecutive=${turnFailures.count}/${turnFailures.limit} warnings=${turnFailures.warningCount}`,
                    )
                    if (turnFailures.exhausted) return failAfterConsecutiveTurnFailures()
                    appendUserFeedback(conversation, turnFailureFeedback(failure))
                    await Promise.resolve()
                    continue
                }

                // One response is one failed attempt, however many of its calls were rejected.
                let responseFailureRecorded = false
                const recordResponseFailure = (kind: TurnFailureKind): string | undefined => {
                    if (responseFailureRecorded) return undefined
                    responseFailureRecorded = true
                    const failure: TurnFailure =
                        kind === "convergence_violation"
                            ? {
                                  kind,
                                  rejectedTools: finalizedToolCalls
                                      .map((call) => call.name)
                                      .filter((name) => name !== DlineDefaultTool.ATTEMPT),
                              }
                            : { kind }
                    turnFailures.record(failure)
                    return turnFailureFeedback(failure)
                }

                const toolResultBlocks = [] as ClineUserContent[]
                const toolOutcomes: UsageToolCall[] = []
                for (const call of finalizedToolCalls) {
                    const toolName = call.name as DlineDefaultTool
                    const toolCallParams = toToolUseParams(call.input)
                    const toolCallBlock: ToolUse = {
                        type: "tool_use",
                        name: toolName,
                        params: toolCallParams,
                        partial: false,
                        ts: Date.now(),
                        isNativeToolCall: call.isNativeToolCall,
                        function_id: call.function_id,
                        dline_tid: call.dline_tid,
                        signature: call.signature,
                    }
                    canonicalizeAttemptCompletionParams(toolCallBlock)

                    if (this.completionOnly && toolName !== DlineDefaultTool.ATTEMPT) {
                        const feedback = recordResponseFailure("convergence_violation")
                        if (turnFailures.exhausted) return failAfterConsecutiveTurnFailures()
                        pushSubagentToolResultBlock(
                            toolResultBlocks,
                            call,
                            toolName,
                            feedback ?? "Rejected: only attempt_completion is accepted now.",
                        )
                        continue
                    }

                    if (toolName === DlineDefaultTool.ATTEMPT) {
                        const completionResult = toolCallParams.result?.trim()
                        if (!completionResult) {
                            const feedback = recordResponseFailure("missing_completion_result")
                            if (turnFailures.exhausted) return failAfterConsecutiveTurnFailures()
                            pushSubagentToolResultBlock(
                                toolResultBlocks,
                                call,
                                toolName,
                                feedback ?? "Rejected: attempt_completion needs a non-empty result.",
                            )
                            continue
                        }

                        const boundedCompletionResult = truncateTextToSubagentOutputBudget(
                            completionResult,
                            resolveFinalResultTokens(outputBudget.outputTokens, this.activeBudget),
                        )
                        const latestToolCall = formatToolCallPreview(toolName, toolCallParams)
                        onProgress({
                            latestToolCall,
                            event: {
                                kind: "tool_call",
                                toolCallId: call.dline_tid,
                                toolName,
                                toolStatus: "completed",
                                summary: latestToolCall,
                            },
                        })
                        stats.toolCalls += 1
                        toolOutcomes.push({ outcome: "completed", toolName })
                        onProgress({ stats: { ...stats } })
                        onProgress({ status: "completed", result: boundedCompletionResult, stats: { ...stats } })
                        this.settleRoundToolExecution(toolOutcomes)
                        return { status: "completed", result: boundedCompletionResult, stats }
                    }

                    if (!allowedTools.has(toolName)) {
                        const deniedResult = formatResponse.toolError(`Tool '${toolName}' is not available inside subagent runs.`)
                        pushSubagentToolResultBlock(toolResultBlocks, call, toolName, deniedResult)
                        continue
                    }

                    const latestToolCall = formatToolCallPreview(toolName, toolCallParams)
                    const toolStartedAt = Date.now()
                    onProgress({
                        latestToolCall,
                        event: {
                            kind: "tool_call",
                            toolCallId: call.dline_tid,
                            toolName,
                            toolStatus: "started",
                            summary: latestToolCall,
                        },
                    })

                    const toolLease = toolBudget.begin()
                    const subagentConfig = this.createSubagentTaskConfig(
                        state,
                        webToolsEnabled,
                        webSearchRoutingPlan,
                        imageGenerationService,
                        toolLease,
                        selection,
                        allowedTools,
                    )
                    const handler = subagentConfig.coordinator.getHandler(toolName)
                    let toolResult: unknown
                    let toolError: string | undefined

                    if (!handler) {
                        toolError = `No handler registered for tool '${toolName}'.`
                        toolResult = formatResponse.toolError(toolError)
                    } else {
                        try {
                            let admission = subagentConfig.coordinator.prepareAdmission(
                                toolCallBlock,
                                {
                                    taskId: subagentConfig.taskId,
                                    cwd: subagentConfig.cwd,
                                    workspaceRoots: subagentConfig.workspaceManager?.getRoots().map((root) => root.path) ?? [
                                        subagentConfig.cwd,
                                    ],
                                    workspaceRootEntries: subagentConfig.workspaceManager
                                        ?.getRoots()
                                        .map((root) => ({ name: root.name || path.basename(root.path), path: root.path })),
                                    primaryWorkspaceRoot: subagentConfig.workspaceManager?.getPrimaryRoot()?.path,
                                    isMultiRootEnabled: subagentConfig.isMultiRootEnabled,
                                    settings: subagentConfig.autoApprovalSettings,
                                    blanket: {
                                        yoloMode: subagentConfig.yoloModeToggled,
                                        approveAll:
                                            subagentConfig.services.stateManager.getGlobalSettingsKey("autoApproveAllToggled") ===
                                            true,
                                    },
                                    inheritsApproval: true,
                                },
                                (filesystem) =>
                                    observeSubagentToolExecution({ taskId: subagentConfig.taskId, requestId, call }, () =>
                                        filesystem
                                            ? subagentConfig.coordinator.execute(
                                                  { ...subagentConfig, approvedFilesystemCall: filesystem },
                                                  toolCallBlock,
                                              )
                                            : handler.execute(subagentConfig, toolCallBlock),
                                    ),
                            )
                            if (admission.outcome === "admitted" && admission.confirm) admission = await admission.confirm()
                            if (admission.outcome === "rejected") {
                                throw new Error(admission.rejection.message)
                            }
                            if (admission.decision.kind !== "none" && admission.decision.kind !== "automatic") {
                                throw new Error(
                                    `Tool '${toolName}' requires ${admission.decision.kind} approval for ${admission.decision.scope}, which is unavailable inside a subagent run.`,
                                )
                            }
                            const run = admission.run
                            const observedResult = await this.executeToolWithInterruption(run)
                            toolResult = observedResult.response
                            if (observedResult.failure) toolError = serializeToolResult(observedResult.response)
                        } catch (error) {
                            // An interrupted wait is not a tool failure: fall through to the
                            // abort check below so the run reports `cancelled`.
                            if (error instanceof SubagentToolInterruptedError) {
                                const cancelError = "Subagent run cancelled."
                                onProgress({ status: "cancelled", error: cancelError, stats: { ...stats } })
                                return { status: "cancelled", error: cancelError, retryable: true, stats }
                            }
                            toolError = error instanceof Error ? error.message : String(error)
                            toolResult = formatResponse.toolError(toolError)
                        }
                    }

                    stats.toolCalls += 1
                    toolOutcomes.push({ outcome: toolError ? "failed" : "completed", toolName })
                    onProgress({ stats: { ...stats } })

                    if (!toolError) {
                        turnFailures.reset()
                        // A usable tool call proves the run has moved on from the
                        // repetition, so the next stop is a first stop again.
                        this.consecutiveLoopStops = 0
                    }
                    const serializedToolResult = serializeToolResult(toolResult)
                    const boundedToolResult = boundToolText(
                        { body: serializedToolResult },
                        { strategy: "headTail", ...resolveToolResultBudget(toolLease, MAX_TOOL_RESULT_TEXT_BYTES) },
                    )
                    toolLease.end(Buffer.byteLength(boundedToolResult, "utf8"))
                    onProgress({
                        event: {
                            kind: "tool_call",
                            toolCallId: call.dline_tid,
                            toolName,
                            toolStatus: toolError ? "failed" : "completed",
                            summary: latestToolCall,
                            durationMs: Date.now() - toolStartedAt,
                            error: toolError,
                        },
                    })
                    onProgress({
                        event: {
                            kind: "tool_result",
                            toolCallId: call.dline_tid,
                            toolName,
                            text: toolError ? undefined : serializedToolResult,
                            error: toolError,
                        },
                    })
                    const toolDescription = handler?.getDescription(toolCallBlock) || `[${toolName}]`
                    pushSubagentToolResultBlock(toolResultBlocks, call, toolDescription, boundedToolResult)

                    // Check for abort after each tool execution to exit early
                    if (this.shouldAbort()) {
                        await this.abort()
                        const error = "Subagent run cancelled."
                        onProgress({ status: "cancelled", error, stats: { ...stats } })
                        return { status: "cancelled", error, retryable: true, stats }
                    }
                }

                conversation.push({
                    role: "user",
                    content: toolResultBlocks,
                })
                this.settleRoundToolExecution(toolOutcomes)

                await Promise.resolve()
            }
        } catch (error) {
            await activeHostedServerToolLifecycle?.finalizeOpen(
                this.shouldAbort() ? HOSTED_SERVER_TOOL_CANCELLED_REASON : HOSTED_SERVER_TOOL_STREAM_FAILED_REASON,
            )
            if (this.shouldAbort()) {
                const cancelledError = "Subagent run cancelled."
                onProgress({ status: "cancelled", error: cancelledError, stats: { ...stats } })
                return { status: "cancelled", error: cancelledError, retryable: true, stats }
            }

            const errorText = (error as Error).message || "Subagent execution failed."
            const retryable = this.shouldRetryStreamError(
                error,
                this.apiHandler.getProviderId?.() ?? DEFAULT_API_PROVIDER,
                this.apiHandler.getModel().id,
            )
            Logger.error("[SubagentRunner] run failed", error)
            onProgress({ status: "failed", error: errorText, stats: { ...stats } })
            return { status: "failed", error: errorText, retryable, stats }
        } finally {
            parentSignal?.removeEventListener("abort", onParentAbort)
            try {
                await activeHostedServerToolLifecycle?.finalizeOpen(HOSTED_SERVER_TOOL_STREAM_ENDED_REASON)
                // The run makes no further request, so nothing can resume what is still deferred.
                await activeHostedServerToolLifecycle?.failDeferred(HOSTED_SERVER_TOOL_DEFERRED_ABANDONED_REASON)
            } finally {
                this.activeApiAbort = undefined
                this.activeRetryAbortController = undefined
                this.interruptionController = undefined
                this.activeToolState = undefined
                this.inheritedOperationSignal = undefined
                this.running = false
            }
        }
    }

    /**
     * Resolve the web tool routes this subagent may use.
     *
     * Hosted tools are declared to the provider directly, bypassing the local tool
     * filter and tool admission, so each web tool the allowlist omits is withdrawn
     * from the plan here. Either allowed tool keeps the plan live, so a fetch-only
     * subagent still fetches.
     *
     * With XML tools the hosted routes are moved to the local executor first: an
     * XML-prompted model cannot call a native hosted tool, and the hosted route
     * would also withhold the local XML tool it can call. Localizing before the
     * allowlist withdrawals keeps the local fallback the withdrawals clear.
     */
    private resolveAllowedWebRoutingPlan(
        api: ApiHandler,
        webToolsEnabled: boolean,
        useNativeToolCalls: boolean,
    ): WebSearchRoutingPlan {
        const searchAllowed = this.allowedTools.includes(DlineDefaultTool.WEB_SEARCH)
        const fetchAllowed = this.allowedTools.includes(DlineDefaultTool.WEB_FETCH)
        const requested = resolveRequestWebSearchRoutingPlan(api, webToolsEnabled && (searchAllowed || fetchAllowed))
        const resolved = useNativeToolCalls ? requested : localizeHostedWebRoutes(requested)
        const withSearch = searchAllowed ? resolved : disableWebSearchRoute(resolved)
        return fetchAllowed ? withSearch : disableWebFetchRoute(withSearch)
    }

    private createSubagentTaskConfig(
        state: ToolHandlerState,
        webToolsEnabled: boolean,
        webSearchRoutingPlan: WebSearchRoutingPlan,
        imageGenerationService: TaskConfig["services"]["imageGenerationService"],
        contextBudget: TaskConfig["contextBudget"],
        selection: SubagentCapabilitySelection,
        allowedTools: ReadonlySet<DlineDefaultTool>,
    ): TaskConfig {
        const baseCallbacks = this.baseConfig.callbacks
        const coordinator = new ToolExecutorCoordinator()
        const validator = new ToolValidator(this.baseConfig.services.ignoreController)

        for (const tool of allowedTools) {
            coordinator.registerByName(tool, validator)
        }

        return {
            ...this.baseConfig,
            subagentCapabilitySelection: selection,
            capabilityToggles: structuredClone(selection.capabilityToggles),
            api: this.apiHandler,
            coordinator,
            services: { ...this.baseConfig.services, imageGenerationService },
            taskState: state,
            isSubagentExecution: true,
            webToolsEnabled,
            webSearchRoutingPlan,
            vscodeTerminalExecutionMode: "backgroundExec",
            // The subagent's own budget, never the main task call's lease the
            // base configuration carries: these results fill the subagent's context.
            contextBudget,
            callbacks: {
                ...baseCallbacks,
                say: async () => undefined,
                sayUserReply: async () => undefined,
                sayAndCreateMissingParamError: async (_toolName, paramName) =>
                    formatResponse.toolError(formatResponse.missingToolParameterError(paramName)),
                executeCommandTool: async (command: string, timeoutSeconds: number | undefined, options) => {
                    this.activeCommandExecutions += 1
                    try {
                        return await baseCallbacks.executeCommandTool(command, timeoutSeconds, {
                            ...options,
                            useBackgroundExecution: true,
                            suppressUserInteraction: true,
                        })
                    } finally {
                        this.activeCommandExecutions = Math.max(0, this.activeCommandExecutions - 1)
                    }
                },
            },
        }
    }

    /** Use the same deny-list classifier as the main Task retry owner. */
    private shouldRetryStreamError(error: unknown, providerId: string, modelId: string): boolean {
        return isRetryableProviderError(error, { providerId, modelId })
    }

    private shouldCompactBeforeNextRequest(requestTotalTokens: number, api: ApiHandler): boolean {
        const { contextWindow, maxAllowedSize } = getContextWindowInfo(api)
        const useAutoCondense = this.baseConfig.services.stateManager.getGlobalSettingsKey("useAutoCondense")
        if (useAutoCondense) {
            const thresholdTokens = computeCompactTrigger(
                contextWindow,
                computeSummarizeBudget(),
                subagentCompactTriggerOptions(this.baseConfig),
            )
            return shouldCompactProjectedUsage(requestTotalTokens, thresholdTokens)
        }

        return requestTotalTokens >= maxAllowedSize
    }

    private async *streamWithRetry(
        api: ReturnType<typeof buildApiHandler>,
        systemPrompt: string,
        fullConversation: ClineStorageMessage[],
        nativeTools: ClineTool[] | undefined,
        providerId: string,
        modelId: string,
        contextManager: ContextManager,
        contextState: SubagentContextState,
        roundContext: FrozenSubagentRoundContext | undefined,
        webSearchRoutingPlan: WebSearchRoutingPlan,
        onReplayableAttemptDiscarded: () => void,
        onProgress: (update: SubagentProgressUpdate) => void,
    ) {
        let cumulativeRetryDelayMs = 0
        // One logical request per turn: its Provider send and the tools that send
        // asked for settle together under this identity.
        const telemetryRequestId = `${SUBAGENT_TELEMETRY_ROLE}:${crypto.randomUUID()}`
        this.roundUsage.begin(telemetryRequestId)
        for (let attempt = 1; attempt <= MAX_STREAM_ATTEMPTS; attempt += 1) {
            this.roundUsage.attemptChanged(attempt - 1)
            // Only a pre-finish abort is expected; a later attempt is the finish turn and reports its real failure.
            const startedBeforeFinish = this.finishRequested === undefined
            const truncatedConversation = contextState.roundContexts.project(
                contextManager
                    .getTruncatedMessages(fullConversation, contextState.conversationHistoryDeletedRange)
                    .map((message) => message as ClineStorageMessage),
                contextState.conversationHistoryDeletedRange,
                roundContext,
            )
            const adapterRoundContext = {
                taskId: this.baseConfig.taskId,
                requestIndex: ++this.apiLogRequestIndex,
                provider: providerId,
                model: modelId,
                // Adapter logs stay coarse; semantic role is carried by the ApiHandler metadata below.
                source: "subagent" as const,
            }
            // Match the parent endpoint projection for hosted replay and native document input.
            const providerConversation = projectInternalMessagesForProvider(truncatedConversation, {
                hostedToolReplayProtocol: api.getHostedToolReplayProtocol?.(),
                documentInput: api.getDocumentInputLimits?.(),
            })
            await recordProviderAdapterInput(adapterRoundContext, {
                systemPrompt,
                messages: providerConversation,
                tools: nativeTools,
            })
            // Capture the request-level abort before sending, so a stop ends this
            // send and only this send. The run keeps its own controllers.
            const attemptAbort = api.abort?.bind(api)
            this.activeAttemptAbort = attemptAbort
            let didYieldHostedTool = false
            let didYieldProse = false
            try {
                const stream = recordProviderAdapterOutput(
                    adapterRoundContext,
                    api.createMessage(systemPrompt, providerConversation, nativeTools, {
                        serverTools: webSearchRoutingPlan.serverTools,
                        taskNamespace: this.baseConfig.taskId,
                        retryOwner: "subagent",
                        telemetryRole: SUBAGENT_TELEMETRY_ROLE,
                        telemetryRequestId,
                        telemetryAttempt: attempt - 1,
                    }),
                )
                for await (const chunk of forwardProviderAttempt(stream[Symbol.asyncIterator]())) {
                    if (chunk.type === "server_tool") didYieldHostedTool = true
                    if (chunk.type === "text" && chunk.text.trim()) didYieldProse = true
                    yield chunk
                }
                return
            } catch (error) {
                if (startedBeforeFinish && this.finishRequested && !this.shouldAbort()) {
                    if (!didYieldHostedTool && !didYieldProse) onReplayableAttemptDiscarded()
                    return
                }

                // The stop is the reason this attempt ended, so it must surface as that
                // reason rather than as a transport fault the run would report as failed.
                // The discarded attempt is not replayed: `onReplayableAttemptDiscarded`
                // is deliberately skipped because it also clears the pending verdict.
                if (this.pendingLoopVerdict !== undefined) throw error

                // Text and native tool drafts have not been committed to the conversation.
                // Hosted calls can already have side effects and must not be sent again.
                if (didYieldHostedTool) {
                    throw error
                }

                if (checkContextWindowExceededError(error)) {
                    const compactResult = truncateSubagentConversation(
                        contextManager,
                        fullConversation,
                        contextState.conversationHistoryDeletedRange,
                    )
                    contextState.conversationHistoryDeletedRange = compactResult.conversationHistoryDeletedRange
                    if (!compactResult.didCompact || this.shouldAbort() || attempt >= MAX_STREAM_ATTEMPTS) {
                        throw error
                    }
                    Logger.warn(
                        `[SubagentRunner] Context window exceeded on stream attempt ${attempt}; compacted conversation and retrying.`,
                    )
                    onReplayableAttemptDiscarded()
                    continue
                }

                const shouldRetry =
                    !this.shouldAbort() &&
                    attempt < MAX_STREAM_ATTEMPTS &&
                    this.shouldRetryStreamError(error, providerId, modelId)
                if (!shouldRetry) {
                    throw error
                }

                const delayMs = getRetryDelay(attempt)
                onReplayableAttemptDiscarded()
                cumulativeRetryDelayMs += delayMs
                onProgress({
                    event: {
                        kind: "retry",
                        retryAttempt: attempt,
                        maxRetries: MAX_AUTO_RETRY_ATTEMPTS,
                        delayMs,
                        cumulativeDelayMs: cumulativeRetryDelayMs,
                    },
                })
                Logger.warn(`[SubagentRunner] Stream failed. Retrying attempt ${attempt + 1} after ${delayMs}ms.`, error)
                try {
                    await waitForSubagentRetry(delayMs, this.activeRetryAbortController?.signal)
                } catch (waitError) {
                    if (startedBeforeFinish && this.finishRequested && !this.shouldAbort()) return
                    throw waitError
                }
            } finally {
                // The send is over, so its abort must not be able to end a later one.
                if (this.activeAttemptAbort === attemptAbort) this.activeAttemptAbort = undefined
            }
        }
    }
}
