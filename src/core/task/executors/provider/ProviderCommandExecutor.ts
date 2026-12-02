import { withDiagnosticSite } from "@shared/errors/diagnostic-site"
import type { ClineMessageModelInfo } from "@shared/messages/metrics"
import { PROVIDER_USER_CANCEL_REASON } from "@shared/provider-attempt-observer"
import { Logger } from "@shared/services/Logger"
import { telemetryService } from "@/services/telemetry"
import { PLAIN_TEXT_WARNING_EVENT } from "@/services/telemetry/events/event-routes"
import type { Command, GenerationLoopChannel, ProviderStartCommand, ProviderTurnPlan } from "../../kernel"
import type { CommandExecutor } from "../../runtime"
import type { ConversationJournal, TaskViewPort } from "../../stores"
import {
    describeExecutorFailure,
    executorFailure,
    type HaltOrder,
    type HaltParticipant,
    isExecutionAbort,
    type TaskEventSink,
} from "../contracts"
import { GENERATION_LOOP_ERROR_TEXT } from "./GenerationLoopNotice"
import { presentationOf, recoveryOf } from "./ProviderFailure"
import type {
    ProviderAttemptTiming,
    ProviderReceivingEstimate,
    ProviderRequestOutcome,
    ProviderRequestRecord,
    ProviderRequestReportPort,
    ProviderRetryNotice,
} from "./service/ProviderRequestReport"
import { mergeProviderUsage, sumAttemptUsage } from "./service/ProviderRequestReport"

export interface ProviderReplyPresentationRows {
    readonly reasoning: number
    readonly text: number
}

export type ProviderExecutionChunk =
    | {
          readonly kind: "partial"
          readonly transientId: string
          /** The prose streamed so far, kept only in the transient presentation plane. */
          readonly text?: string
          /** The reasoning streamed so far, for presentation. */
          readonly reasoning?: string
          /** Reply rows reserved before a native tool card takes the next presentation id. */
          readonly replyRows?: ProviderReplyPresentationRows
          readonly projection?: Readonly<Record<string, unknown>>
      }
    | { readonly kind: "usage"; readonly usage: Readonly<Record<string, number>>; readonly currency?: string }
    /** How much the streaming response occupies so far; presentation only, never journaled. */
    | ({ readonly kind: "receiving" } & ProviderReceivingEstimate)
    /** The request failed before its first chunk and will be sent again; nothing reached the journal. */
    | { readonly kind: "retry"; readonly notice: ProviderRetryNotice }
    /** How long the attempt that produced the reply took; reported only, never journaled. */
    | { readonly kind: "timing"; readonly timing: ProviderAttemptTiming }
    /**
     * What a reply the user stopped had already said.
     *
     * The only chunk produced after the stop. It is journaled so the next request
     * continues from it, but it plans no turn: nothing it was calling runs.
     */
    | {
          readonly kind: "interrupted"
          readonly transientId: string
          readonly payloadRef: string
          readonly text?: string
          readonly reasoning?: string
      }
    /**
     * The request was aborted because it kept repeating one unit.
     *
     * The only chunk such a stream produces. It is journaled so a restart settles
     * the incident once, and it carries no user-facing prose: the chat words the
     * transient error while the model's correction belongs to the next request.
     */
    | {
          readonly kind: "generation_loop"
          readonly transientId: string
          readonly payloadRef: string
          readonly channel: GenerationLoopChannel
      }
    | {
          readonly kind: "final"
          readonly turnId: string
          readonly payloadRef: string
          readonly transientId?: string
          /** The assistant's settled prose; see ProviderTextPresentationPort. */
          readonly text?: string
          readonly reasoning?: string
          /** Chat rows of the calls the turn settled; see ProviderTextPresentationPort. */
          readonly toolRows?: readonly number[]
          readonly modelInfo?: ClineMessageModelInfo
          /** Whether the Profile marks the model custom; live-only, for content-free diagnostics. */
          readonly modelCustom?: boolean
          readonly turnPlan: ProviderTurnPlan
      }

/**
 * Shows the assistant's prose as its own chat row.
 *
 * The provider domain already owns what the outside sees while a turn streams,
 * and a reply that calls no tool has nothing else to show it: the journal entry
 * feeds the next request, not the conversation on screen. Without this the user
 * watched a turn run and end with no visible answer.
 *
 * Declared as a port because a headless assembly has no chat to write to.
 */
export interface ProviderTextPresentationPort {
    /**
     * Reveal the reasoning and prose streamed so far under the stream's own identity.
     *
     * An empty `reasoning` still opens the reasoning row: the model is thinking,
     * but only in an encrypted form that must never be shown.
     */
    showPartial(input: {
        readonly transientId: string
        readonly text: string
        readonly reasoning?: string
        readonly replyRows?: ProviderReplyPresentationRows
        readonly projection?: Readonly<Record<string, unknown>>
    }): void
    /**
     * Settle those rows once the turn is durable, or retract a row that received nothing.
     *
     * A provisional tool card, drawn for a call before it settled, stays only when
     * `toolRows` names its row: a call that never closed, never became a call, or
     * belongs to a stopped or failed stream has nothing left to show.
     *
     * `say` selects the row kind the settled text becomes. A reply settles as its
     * own prose; a transient error the user must see uses the chat's error row.
     */
    commit(input: {
        readonly transientId: string
        readonly text: string
        readonly reasoning?: string
        readonly toolRows?: readonly number[]
        readonly say?: "text" | "error"
    }): Promise<void>
}

/**
 * Settles the restore point owed before the conversation moves on.
 *
 * Every provider request starts a new round, so the round's restore point is
 * written right before the request's own row: it holds the workspace and the
 * conversation exactly as the model is about to see them. Declared as a port
 * because a headless assembly keeps no workspace history.
 */
export interface ProviderRoundCheckpointPort {
    /** Never rejects for a checkpoint failure; a missing restore point never costs the turn. */
    beforeRequest(turnId: string, signal: AbortSignal): Promise<void>
}

/** Work that may begin only after the request has reached the provider transport. */
export interface ProviderRequestLifecyclePort {
    afterProviderStarted?(): void
}

export interface ProviderExecutionInput {
    readonly draftRef: string
    readonly turnId?: string
    readonly signal: AbortSignal
}

export interface ProviderExecutionPort {
    start(input: ProviderExecutionInput): AsyncIterable<ProviderExecutionChunk>
    recoverFinal?(
        payloadRef: string,
    ): Promise<{ readonly turnPlan: ProviderTurnPlan; readonly modelInfo?: ClineMessageModelInfo }>
    /**
     * Read back a stop this command already journaled.
     *
     * The channel is what the kernel needs to word the next round's correction, so
     * a restart settles the stop without asking the provider that repeated itself.
     */
    recoverGenerationLoop?(payloadRef: string): Promise<{ readonly channel: GenerationLoopChannel }>
    recordUsage?(usage: Readonly<Record<string, number>>): void
}

interface ActiveProviderCommand {
    readonly controller: AbortController
    readonly completion: Promise<void>
}

/** A turn the journal accepted, together with where it landed. */
interface ProviderTurnOutcome {
    readonly chunk: Extract<ProviderExecutionChunk, { kind: "final" }>
    readonly journalWatermark: { readonly seq: number }
}

/** Carries the usage and timing seen so far into the settlement that happens after the stream. */
interface UsageAccumulator {
    /** Usage of the attempt still streaming, or of the attempt that produced the turn. */
    value?: Readonly<Record<string, number>>
    /** Usage of attempts a retry replaced; consumed, but never part of the conversation. */
    abandoned?: Readonly<Record<string, number>>
    currency?: string
    abandonedCurrency?: string
    /** Timing of the attempt whose stream completed. */
    attemptTiming?: ProviderAttemptTiming
}

/** Close the current attempt so the retried one starts from an empty usage bucket. */
function sealAbandonedAttempt(usage: UsageAccumulator): void {
    if (!usage.value) return
    if (usage.value.totalCost !== undefined) usage.abandonedCurrency = usage.currency
    usage.abandoned = sumAttemptUsage(usage.abandoned, usage.value)
    usage.value = undefined
    usage.currency = undefined
}

/** Everything the logical request consumed across its attempts. */
function consumedUsage(usage: UsageAccumulator): Readonly<Record<string, number>> | undefined {
    if (!usage.abandoned) return usage.value
    return usage.value ? sumAttemptUsage(usage.abandoned, usage.value) : usage.abandoned
}

export class ProviderCommandExecutor implements CommandExecutor, HaltParticipant {
    readonly domain = "provider" as const
    readonly id = "provider" as const
    private readonly active = new Map<string, ActiveProviderCommand>()
    private fencedHaltId: string | undefined

    constructor(
        private readonly taskId: string,
        private readonly port: ProviderExecutionPort,
        private readonly journal: ConversationJournal,
        private readonly taskView: TaskViewPort,
        private readonly events: TaskEventSink,
        private readonly presentation?: ProviderTextPresentationPort,
        private readonly report?: ProviderRequestReportPort,
        private readonly checkpoint?: ProviderRoundCheckpointPort,
        private readonly lifecycle?: ProviderRequestLifecyclePort,
    ) {}

    execute(command: Command): Promise<void> {
        if (command.type !== "provider.start") return Promise.reject(new Error(`Provider executor cannot run ${command.type}`))
        if (this.fencedHaltId) return Promise.resolve()
        if (this.active.size > 0) return Promise.reject(new Error("Provider execution is already active"))
        const controller = new AbortController()
        const completion = this.run(command, controller).finally(() => this.active.delete(command.commandId))
        this.active.set(command.commandId, { controller, completion })
        return completion
    }

    fence(order: HaltOrder): void {
        this.fencedHaltId = order.haltId
    }

    stop(order: HaltOrder): void {
        // Only a user stop is a cancelled send for Usage; terminate and close are owner aborts.
        this.cancelAll(order.reason === "cancel" ? PROVIDER_USER_CANCEL_REASON : `provider_${order.reason}`)
    }

    async drain(_order: HaltOrder): Promise<void> {
        await Promise.allSettled([...this.active.values()].map((active) => active.completion))
    }

    rearm(haltId: string): void {
        if (this.fencedHaltId === haltId) this.fencedHaltId = undefined
    }

    cancel(commandId: string, reason = "provider_cancelled"): boolean {
        const active = this.active.get(commandId)
        if (!active) return false
        active.controller.abort(reason)
        return true
    }

    cancelAll(reason = "provider_cancelled"): number {
        for (const active of this.active.values()) active.controller.abort(reason)
        return this.active.size
    }

    private async run(command: ProviderStartCommand, controller: AbortController): Promise<void> {
        let finalResult: ProviderTurnOutcome | undefined
        try {
            // A stop this command already wrote outranks sending its request again.
            if (await this.recoverGenerationLoop(command)) return
            finalResult = (await this.recoverFinal(command)) ?? (await this.consume(command, controller.signal))
        } catch (error) {
            if (isExecutionAbort(error, controller.signal)) return
            const recovery = recoveryOf(error)
            const message = executorFailure("provider", error)
            const presentation = presentationOf(error) ?? describeExecutorFailure("provider", error)
            // The failure is answered by its own error. A GitHub issue is only ever
            // offered from /reportbug, never because a request failed.
            await this.events.submit({
                type: "provider.failed",
                generation: command.generation,
                commandId: command.commandId,
                originRevision: command.originRevision,
                turnId: command.turnId,
                message,
                // The provider's own explanation when it gave one, else the failure itself.
                presentation,
                ...(recovery ? { recovery } : {}),
            })
            return
        }
        if (!finalResult) return
        await this.events.submit({
            type: "provider.turn_ready",
            generation: command.generation,
            commandId: command.commandId,
            originRevision: command.originRevision,
            turnId: finalResult.chunk.turnId,
            finalPayloadRef: finalResult.chunk.payloadRef,
            journalWatermark: finalResult.journalWatermark,
            turnPlan: finalResult.chunk.turnPlan,
        })
    }

    /**
     * Settle a stop this command already journaled instead of repeating its request.
     *
     * The stop is durable before anything else the command reports, so a process
     * that restarts with the command still pending finds the fact rather than a
     * turn. Reporting that same fact keeps it once: no request is sent again, no
     * second incident is journaled, and the kernel continues the original task
     * from the correction its next round carries.
     */
    private async recoverGenerationLoop(command: ProviderStartCommand): Promise<boolean> {
        const entry = await this.journal.findByOperation(`provider.generation_loop:${command.commandId}`)
        if (!entry) return false
        if (entry.kind !== "message" || entry.source !== "provider" || !entry.payloadRef)
            throw new Error("InvalidProviderGenerationLoopJournalEntry")
        if (!this.port.recoverGenerationLoop) throw new Error("ProviderGenerationLoopRecoveryUnavailable")
        const recovered = await this.port.recoverGenerationLoop(entry.payloadRef)
        await this.events.submit({
            type: "provider.generation_loop",
            generation: command.generation,
            commandId: command.commandId,
            originRevision: command.originRevision,
            turnId: entry.causation?.turnId ?? command.turnId ?? `generation_loop:${command.commandId}`,
            journalWatermark: entry.watermark,
            incidentId: `generation_loop:${command.commandId}`,
            channel: recovered.channel,
        })
        return true
    }

    private async recoverFinal(command: ProviderStartCommand): Promise<ProviderTurnOutcome | undefined> {
        const entry = await this.journal.findByOperation(`provider.final:${command.commandId}`)
        if (!entry) return undefined
        if (entry.kind !== "message" || entry.source !== "provider" || !entry.payloadRef)
            throw new Error("InvalidProviderFinalJournalEntry")
        if (!this.port.recoverFinal) throw new Error("ProviderFinalRecoveryUnavailable")
        const recovered = await this.port.recoverFinal(entry.payloadRef)
        const turnId = entry.causation?.turnId ?? command.turnId
        if (!turnId) throw new Error("MissingProviderFinalTurnIdentity")
        return {
            chunk: {
                kind: "final",
                turnId,
                payloadRef: entry.payloadRef,
                turnPlan: recovered.turnPlan,
                ...(recovered.modelInfo === undefined ? {} : { modelInfo: recovered.modelInfo }),
            },
            journalWatermark: entry.watermark,
        }
    }

    private async consume(command: ProviderStartCommand, signal: AbortSignal): Promise<ProviderTurnOutcome | undefined> {
        // Checkpoint persistence is a side feature of the turn. Shadow Git can take
        // tens of seconds on a cold workspace, so it must not gate provider admission.
        // The gate still serializes and observes its own work, and task teardown
        // drains it through CheckpointGate.close().
        void this.settleRoundCheckpoint(command.turnId ?? command.commandId, signal)
        const record = await this.openRequestRecord(command)
        const usage: UsageAccumulator = {}
        // A stream that neither yields a turn nor throws was abandoned, which only
        // happens when the signal fired, so an unset outcome means cancellation.
        // A stop settles as itself: it is neither the user's cancel nor a turn.
        let outcome: ProviderRequestOutcome = "cancelled"
        let failure: unknown
        const terminal: { kind?: "generation_loop" } = {}
        try {
            const turn = await this.streamTurn(command, signal, usage, record, terminal)
            if (turn) outcome = "completed"
            else if (terminal.kind) outcome = terminal.kind
            return turn
        } catch (error) {
            outcome = isExecutionAbort(error, signal) ? "cancelled" : "failed"
            if (outcome === "failed") failure = error
            throw error
        } finally {
            // Settles on every exit, cancellation and failure included, so a request
            // never stays open as a turn the user is still waiting on.
            await this.closeRequestRecord(record, usage, outcome, failure)
        }
    }

    /** A restore point runs independently and cannot delay or fail the provider turn. */
    private async settleRoundCheckpoint(turnId: string, signal: AbortSignal): Promise<void> {
        if (!this.checkpoint) return
        try {
            await this.checkpoint.beforeRequest(turnId, signal)
        } catch {
            // The port reports its own failures; the request proceeds either way.
        }
    }

    /** A record that cannot be opened only costs visibility, never the turn. */
    private async openRequestRecord(command: ProviderStartCommand): Promise<ProviderRequestRecord | undefined> {
        if (!this.report) return undefined
        try {
            return await this.report.begin({ turnId: command.turnId ?? command.commandId })
        } catch {
            return undefined
        }
    }

    private async closeRequestRecord(
        record: ProviderRequestRecord | undefined,
        usage: UsageAccumulator,
        outcome: ProviderRequestOutcome,
        failure: unknown,
    ): Promise<void> {
        if (!record) return
        try {
            const consumed = consumedUsage(usage)
            const currency = usage.value?.totalCost !== undefined ? usage.currency : usage.abandonedCurrency
            await record.settle({
                usage: consumed,
                contextUsage: usage.value,
                ...(currency ? { currency } : {}),
                outcome,
                ...(usage.attemptTiming ? { attemptTiming: usage.attemptTiming } : {}),
                ...(outcome === "failed" ? { failure } : {}),
            })
        } catch {
            // Reporting must not change provider execution semantics.
        }
    }

    /** Retry progress only costs visibility when it cannot be shown, never the turn. */
    private async noteRetry(record: ProviderRequestRecord | undefined, notice: ProviderRetryNotice): Promise<void> {
        try {
            await record?.retrying?.(notice)
        } catch {
            // Reporting must not change provider execution semantics.
        }
    }

    private async noteRecovered(record: ProviderRequestRecord | undefined): Promise<void> {
        try {
            await record?.recovered?.()
        } catch {
            // Reporting must not change provider execution semantics.
        }
    }

    private async noteReceiving(record: ProviderRequestRecord | undefined, estimate: ProviderReceivingEstimate): Promise<void> {
        try {
            await record?.receiving?.(estimate)
        } catch {
            // Reporting must not change provider execution semantics.
        }
    }

    private absorbUsage(accumulated: UsageAccumulator, usage: Readonly<Record<string, number>>, currency?: string): void {
        accumulated.value = mergeProviderUsage(accumulated.value, usage)
        if (usage.totalCost !== undefined) accumulated.currency = currency
        try {
            this.port.recordUsage?.(usage)
        } catch {
            // Metrics must not change provider execution semantics.
        }
    }

    private async streamTurn(
        command: ProviderStartCommand,
        signal: AbortSignal,
        usage: UsageAccumulator,
        record: ProviderRequestRecord | undefined,
        /** Set when the runtime, not the user, ended this request. */
        terminal: { kind?: "generation_loop" },
    ): Promise<ProviderTurnOutcome | undefined> {
        let finalChunk: Extract<ProviderExecutionChunk, { kind: "final" }> | undefined
        let interrupted: Extract<ProviderExecutionChunk, { kind: "interrupted" }> | undefined
        let generationLoop: Extract<ProviderExecutionChunk, { kind: "generation_loop" }> | undefined
        let transientId: string | undefined
        let retrying = false
        let durableTerminal = false
        let providerStartedObserved = false
        try {
            for await (const chunk of this.port.start({ draftRef: command.draftRef, turnId: command.turnId, signal })) {
                if (!providerStartedObserved) {
                    providerStartedObserved = true
                    this.lifecycle?.afterProviderStarted?.()
                }
                if (chunk.kind === "interrupted") {
                    interrupted = chunk
                    continue
                }
                if (chunk.kind === "generation_loop") {
                    generationLoop = chunk
                    continue
                }
                // After a stop the service ends the stream without waiting for the
                // provider; only its closing interrupted report still counts.
                if (signal.aborted) continue
                // Handled before anything else: it carries no content, so it is neither
                // a first chunk ending a retry nor a reply that could be the final one.
                if (chunk.kind === "receiving") {
                    await this.noteReceiving(record, {
                        receivingTokens: chunk.receivingTokens,
                        authoritativeContextTokens: chunk.authoritativeContextTokens,
                    })
                    continue
                }
                if (chunk.kind === "timing") {
                    usage.attemptTiming = chunk.timing
                    continue
                }
                if (finalChunk) {
                    if (chunk.kind === "usage") {
                        this.absorbUsage(usage, chunk.usage, chunk.currency)
                        continue
                    }
                    throw new Error("ChunkAfterFinal")
                }
                if (chunk.kind === "retry") {
                    // A dropped stream is sent again however far it got; the resent
                    // stream keeps its transient identity and rewrites those rows,
                    // so nothing it showed is journaled twice.
                    retrying = true
                    sealAbandonedAttempt(usage)
                    await this.noteRetry(record, chunk.notice)
                    continue
                }
                if (retrying) {
                    retrying = false
                    await this.noteRecovered(record)
                }
                if (chunk.kind === "partial") {
                    if (transientId && transientId !== chunk.transientId) throw new Error("MultipleTransientStreams")
                    transientId = chunk.transientId
                    this.journal.appendTransient(chunk.transientId)
                    this.taskView.notifyTransient(
                        this.taskId,
                        chunk.projection ?? { kind: "provider.partial", transientId: chunk.transientId },
                    )
                    this.presentation?.showPartial({
                        transientId: chunk.transientId,
                        text: chunk.text ?? "",
                        ...(chunk.reasoning === undefined ? {} : { reasoning: chunk.reasoning }),
                        ...(chunk.replyRows === undefined ? {} : { replyRows: chunk.replyRows }),
                        ...(chunk.projection === undefined ? {} : { projection: chunk.projection }),
                    })
                    continue
                }
                if (chunk.kind === "usage") {
                    this.absorbUsage(usage, chunk.usage, chunk.currency)
                    continue
                }
                if (transientId && chunk.transientId !== transientId) throw new Error("FinalTransientIdentityMismatch")
                if (command.turnId && chunk.turnId !== command.turnId) throw new Error("ProviderTurnIdentityMismatch")
                finalChunk = chunk
            }
            if (generationLoop && !signal.aborted) {
                // Cancellation and rewind outrank the abort: only a request nobody else
                // ended settles as a loop. The chat shows the transient error in the
                // error card this task already has, so no failure dialog is opened.
                const { payloadRef, transientId: loopTransientId, channel } = generationLoop
                // A request the detector aborted inside its very first chunk never
                // showed a partial, so nothing registered a transient entry: there is no
                // row to finalize and the abort is appended as its own fact. `transientId`
                // is the id of the row this stream actually opened, if it opened one.
                const appended = await this.persistGenerationLoop(command, payloadRef, transientId)
                durableTerminal = true
                terminal.kind = "generation_loop"
                await this.showGenerationLoopError(
                    { transientId: loopTransientId, text: GENERATION_LOOP_ERROR_TEXT, say: "error" },
                    `generation_loop:${command.commandId}`,
                )
                await this.events.submit({
                    type: "provider.generation_loop",
                    generation: command.generation,
                    commandId: command.commandId,
                    originRevision: command.originRevision,
                    turnId: command.turnId ?? `generation_loop:${command.commandId}`,
                    journalWatermark: appended.watermark,
                    incidentId: `generation_loop:${command.commandId}`,
                    channel,
                })
                return undefined
            }
            if (signal.aborted) {
                if (!interrupted) throw signal.reason
                await this.persistInterruption(command, interrupted, transientId)
                durableTerminal = true
                await this.presentation?.commit({
                    transientId: interrupted.transientId,
                    text: interrupted.text ?? "",
                    ...(interrupted.reasoning === undefined ? {} : { reasoning: interrupted.reasoning }),
                })
                return undefined
            }
            if (!finalChunk) throw new Error("MissingFinalChunk")
            const journalInput = {
                operationId: `provider.final:${command.commandId}`,
                payloadRef: finalChunk.payloadRef,
                source: "provider" as const,
                causation: {
                    commandId: command.commandId,
                    originRevision: command.originRevision,
                    generation: command.generation,
                    turnId: finalChunk.turnId,
                },
            }
            // Only a stream that showed something registered its transient entry. A
            // reply that showed nothing (reasoning the provider keeps opaque, with no
            // prose or call) is still a completed turn and is journaled like one.
            const appended = transientId
                ? await this.journal.finalizeTransient({ ...journalInput, transientId })
                : await this.journal.append(journalInput)
            durableTerminal = true
            // Settled only after the journal accepted the turn: a row shown as final
            // before its durable entry exists would survive a crash the turn did not.
            if (finalChunk.transientId) {
                await this.presentation?.commit({
                    transientId: finalChunk.transientId,
                    text: finalChunk.text ?? "",
                    ...(finalChunk.reasoning === undefined ? {} : { reasoning: finalChunk.reasoning }),
                    ...(finalChunk.toolRows === undefined ? {} : { toolRows: finalChunk.toolRows }),
                })
            }
            // Live finals only: a recovered final was reported when it was first journaled.
            if (finalChunk.turnPlan.plainTextWarning === "text_only") {
                telemetryService.captureRuntimeEvent(
                    PLAIN_TEXT_WARNING_EVENT,
                    {
                        provider: finalChunk.modelInfo?.providerId ?? "unknown",
                        model: finalChunk.modelInfo?.modelId ?? "unknown",
                        "model.custom": finalChunk.modelCustom === true,
                    },
                    "warn",
                )
            }
            return { chunk: finalChunk, journalWatermark: appended.watermark }
        } catch (error) {
            if (transientId && !durableTerminal) await this.withdrawTransient(transientId)
            throw error
        }
    }

    /**
     * Show the aborted request as the transient error it is, which a refused write must not cost.
     *
     * The incident is journaled before this runs, so the task is already continuing:
     * turning the chat's refusal into the request's failure would replace that
     * continuation with a provider error the user has to answer and restart. Only
     * this one write is forgiven — the error card is the turn's last presentation,
     * and every durability failure still propagates.
     */
    private async showGenerationLoopError(
        error: { readonly transientId: string; readonly text: string; readonly say: "error" },
        incidentId: string,
    ): Promise<void> {
        try {
            await this.presentation?.commit(error)
        } catch (failure) {
            Logger.warn(
                `Generation loop error could not be shown (${incidentId})`,
                withDiagnosticSite(failure, "provider.execute"),
            )
        }
    }

    /**
     * Journal the aborted reply so a restart settles the same incident once.
     *
     * The operation id names the command, which is what makes it idempotent: a
     * process that runs this command again finds the entry instead of appending a
     * second abort. It uses the reply's own transient row when the stream opened
     * one, so the error card lands where the reply was shown.
     */
    private async persistGenerationLoop(
        command: ProviderStartCommand,
        payloadRef: string,
        streamedTransientId: string | undefined,
    ): Promise<{ readonly watermark: { readonly seq: number } }> {
        const journalInput = {
            operationId: `provider.generation_loop:${command.commandId}`,
            payloadRef,
            source: "provider" as const,
            causation: {
                commandId: command.commandId,
                originRevision: command.originRevision,
                generation: command.generation,
                ...(command.turnId === undefined ? {} : { turnId: command.turnId }),
            },
        }
        return streamedTransientId
            ? this.journal.finalizeTransient({ ...journalInput, transientId: streamedTransientId })
            : this.journal.append(journalInput)
    }

    private async withdrawTransient(transientId: string): Promise<void> {
        this.journal.discardTransient(transientId)
        await this.presentation?.commit({ transientId, text: "" })
    }

    /**
     * Persist what a stopped reply had already said before its rows settle.
     *
     * The caller marks the terminal durable immediately after this resolves, so
     * later cancellation or presentation failure cannot retract the journal fact.
     */
    private async persistInterruption(
        command: ProviderStartCommand,
        interrupted: Extract<ProviderExecutionChunk, { kind: "interrupted" }>,
        streamedTransientId: string | undefined,
    ): Promise<void> {
        const journalInput = {
            operationId: `provider.interrupted:${command.commandId}`,
            payloadRef: interrupted.payloadRef,
            source: "provider" as const,
            causation: {
                commandId: command.commandId,
                originRevision: command.originRevision,
                generation: command.generation,
                ...(command.turnId === undefined ? {} : { turnId: command.turnId }),
            },
        }
        if (streamedTransientId) await this.journal.finalizeTransient({ ...journalInput, transientId: streamedTransientId })
        else await this.journal.append(journalInput)
    }
}
