import { formatResponse } from "@core/prompts/responses"
import { findLast } from "@shared/array"
import type { UiAsk, UiMessage } from "@shared/ExtensionMessage"
import { Logger } from "@shared/services/Logger"
import { commandApprovalBody, createCanonicalAskRow } from "../ask-row"
import type { RetainedInputPresentationPort } from "../executors/compose/RetainedInputPresentationPort"
import { type DraftAttachmentPort, resolveDraftForReceiver } from "../interaction/DraftAttachments"
import type { InteractionKind } from "../interaction/Interaction"
import { InteractionCancellationError } from "../interaction/InteractionCancellationError"
import type { CompleteInteractionRequest, InteractionOutcome, OpenInteractionRequest } from "../interaction/InteractionProtocol"
import { getInteraction } from "../interaction/InteractionRegistry"
import type { DialogActionRule, TaskEvent } from "../kernel"
import { resumesAutomaticResponse } from "../kernel/away"
import { retriesPreparedRound } from "../kernel/round-material"
import type { DialogAutomaticResponseCommand } from "../kernel/types"
import type { MessageStateHandler } from "../message-state"
import type { RuntimeDiagnosticSink } from "../runtime"
import type { TaskPayloadStore } from "../stores"
import { decodeTaskPayload, encodeTaskPayload } from "../stores/payload/TaskPayloadCodec"
import type { DialogDraftEnvelope, DialogPresentationEnvelope } from "../stores/payload/TaskPayloadEnvelopes"
import type { TaskInteractionPorts } from "../tools/types/TaskConfig"
import type { ActiveTaskSession } from "./ActiveTaskSession"
import type {
    CanonicalQueueTurnEndDelivery,
    CanonicalQueueTurnEndPort,
    CanonicalQueueTurnEndResult,
} from "./InputQueueApplicationPort"
import { RetainedInputPresenter } from "./RetainedInputPresenter"
import type { UnownedDialogContinuationPort, UnownedDialogOutcome, UnownedDialogResolution } from "./UnownedDialogContinuation"

interface PendingInteraction {
    /** Accepted retirement receipt retained only while this live receiver waits for durability. */
    retirement?: { readonly revision: number; readonly generation: number }
    resolve(outcome: InteractionOutcome): void
    reject(error: Error): void
}

interface InteractionRequest {
    readonly turnId: string
    readonly externalCommand?: true
    readonly interactionId: string
    readonly kind: OpenInteractionRequest["kind"]
    readonly presentation: string
    readonly existingTs?: number
    readonly completionId?: string
    readonly placement?: OpenInteractionRequest["placement"]
    readonly afterPresented?: () => Promise<void>
    readonly afterAdmitted?: () => Promise<void>
}

function actionRules(kind: OpenInteractionRequest["kind"]): readonly DialogActionRule[] {
    const definition = getInteraction(kind)
    const rules = definition.actions.map((item) => ({ actionId: item.type, payloadPolicy: item.payloadPolicy }))
    const enterAction = definition.input.enterAction
    if (!enterAction || rules.some((rule) => rule.actionId === enterAction)) return rules
    return [...rules, { actionId: enterAction, payloadPolicy: "draft" }]
}

/** How every Profile-validity failure is described (see ApiProfileRecovery); only these are resolved by a Profile switch. */
const INVALID_PROFILE_FAILURE_PREFIX = "Profile not valid:"

const QUEUE_TURN_END_INTERACTIONS: ReadonlySet<InteractionKind> = new Set([
    "followup",
    "make_plan",
    "qna_response",
    "generate_report",
    "status_acknowledgment",
    "completion",
])

/** Owns causal interaction receivers while the kernel remains the lifecycle authority. */
export class TaskInteractionOwner implements TaskInteractionPorts, CanonicalQueueTurnEndPort {
    private session?: ActiveTaskSession
    private retainedPresentation?: RetainedInputPresentationPort
    private readonly pending = new Map<string, PendingInteraction>()
    /** Serializes duplicate reveal callbacks, never owns response membership. */
    private readonly restoring = new Map<string, Promise<void>>()
    /** Set while a halt holds the dialog domain; see suspend. */
    private suspendedReason: string | undefined

    constructor(
        private readonly messages: MessageStateHandler,
        private readonly payloads: TaskPayloadStore,
        /** Carries on when an answered dialog has no receiver; see UnownedDialogContinuation. */
        private readonly unownedContinuation?: UnownedDialogContinuationPort,
        /** Reports answers that reached nothing, which are otherwise invisible. */
        private readonly diagnostics?: RuntimeDiagnosticSink,
        /** Pushes a committed row to the chat as it is written, as host asks are. */
        private readonly publishRow?: (row: UiMessage) => unknown,
    ) {}

    bind(session: ActiveTaskSession): void {
        if (this.session) throw new Error("Task interaction owner is already bound")
        this.session = session
        this.retainedPresentation = new RetainedInputPresenter(this.payloads, this.messages, () => this.nextRowTs())
    }

    /** Resolves a delivered draft's parts for receivers that read flat attachments. */
    private get draftAttachments(): DraftAttachmentPort | undefined {
        return this.session?.draftAttachments
    }

    /**
     * Id for a row this owner adds. Drawn from the session's sequence so it can
     * neither collide with nor sort before a row another producer wrote in the
     * same millisecond; a row that reused an id would replace the one holding it.
     */
    private nextRowTs(): number {
        const sequence = this.session?.owners?.nextPresentationId
        return sequence ? sequence() : Math.max(Date.now(), (this.messages.clineMessages.at(-1)?.ts ?? 0) + 1)
    }

    /** Publish a complete anchor without installing a manual receiver. */
    async present(request: OpenInteractionRequest): Promise<void> {
        if (this.suspendedReason) throw new InteractionCancellationError(this.suspendedReason)
        const session = this.requireSession()
        const generation = session.state().generation
        const anchor = createCanonicalAskRow(
            getInteraction(request.kind).taskAsk,
            request.presentation,
            request.existingTs ?? this.nextRowTs(),
            request.interactionId,
        )
        await this.presentAnchor(anchor, { keepRecordedFields: request.kind === "completion" })
        if (this.suspendedReason || session.state().generation !== generation) {
            throw new InteractionCancellationError(this.suspendedReason ?? "Interaction generation retired")
        }
        await request.afterPresented?.()
    }

    open(request: OpenInteractionRequest): Promise<InteractionOutcome> {
        return this.request(request)
    }

    /** Durably admit a task-owned dialog without parking a call-local receiver. */
    async admit(request: OpenInteractionRequest): Promise<void> {
        const { session, event } = await this.prepareAdmission(request)
        await this.submitAdmission(session, event, request)
        this.assertAdmissionCurrent(session, event.generation)
    }

    complete(request: CompleteInteractionRequest): Promise<InteractionOutcome> {
        return this.request({ ...request, kind: "completion" })
    }

    async stageCompletion(request: CompleteInteractionRequest): Promise<void> {
        const session = this.session
        if (!session || this.suspendedReason) return
        const state = session.state()
        // Handlers name their turn after the tool call (`interactionTurnId`), while the
        // kernel names it after the compose command that produced it. The block id is
        // the identity both share, so the block is found by it and the event carries
        // the kernel's own turn.
        const turnId = state.turn.turnId
        const block = turnId ? state.turn.blocks.find((candidate) => candidate.blockId === request.interactionId) : undefined
        if (!turnId || !block) {
            Logger.debug(`[TaskInteractionOwner] Completion ${request.interactionId} has no block in the active turn`)
            return
        }
        try {
            const presentationRef = await this.payloads.put(
                encodeTaskPayload<DialogPresentationEnvelope>({
                    kind: "dialog_presentation",
                    presentationKind: "completion",
                    body: request.presentation,
                    existingTs: request.existingTs,
                    completionId: request.completionId,
                }),
            )
            const result = await session.assembly.runtime.submit({
                type: "tool.completion_presented",
                generation: session.state().generation,
                turnId,
                blockId: block.blockId,
                attempt: block.attempt,
                presentationRef,
                actionRules: actionRules("completion"),
            })
            if (result.kind === "rejected")
                Logger.debug(`[TaskInteractionOwner] Completion ${block.blockId} was not staged: ${result.reason}`)
        } catch (error) {
            Logger.warn(
                `[TaskInteractionOwner] Failed to stage completion ${block.blockId}: ${error instanceof Error ? error.message : error}`,
            )
        }
    }

    /**
     * Give a completion that a terminate installed the anchor row its request would have written.
     *
     * The terminate stopped the completion before it asked for its dialog, so
     * the result is still a plain row and nothing would let the user answer it.
     * Called after the halt settles and before the stores close.
     */
    async anchorStagedCompletion(): Promise<void> {
        const primary = this.session?.state().dialog.primary
        if (primary?.kind !== "completion" || primary.status !== "planned") return
        if (this.messages.clineMessages.some((message) => message.interactionId === primary.interactionId)) return
        try {
            const envelope = decodeTaskPayload<DialogPresentationEnvelope>(await this.payloads.read(primary.presentationRef))
            const anchorTs = envelope.existingTs ?? this.nextRowTs()
            await this.presentAnchor(
                createCanonicalAskRow(getInteraction("completion").taskAsk, envelope.body, anchorTs, primary.interactionId),
                { keepRecordedFields: true },
            )
        } catch (error) {
            Logger.warn(
                `[TaskInteractionOwner] Failed to anchor staged completion ${primary.interactionId}: ${error instanceof Error ? error.message : error}`,
            )
        }
    }

    async say(request: Parameters<TaskInteractionPorts["say"]>[0]): Promise<void> {
        await this.messages.addToClineMessages({
            ts: request.existingTs ?? this.nextRowTs(),
            type: "say",
            say: request.taskSay,
            text: request.presentation,
            images: request.images,
            files: request.files,
        })
    }

    /**
     * Write the chat row a revealed dialog anchors to, unless exactly one
     * complete ask row already anchors it.
     *
     * A tool that opens its own dialog writes the row in `request`. An approval
     * comes from the turn plan and has no such moment, so the dialog executor
     * calls this at reveal. A row left partial or duplicated by a process that
     * stopped mid-reveal cannot anchor the dialog, so a re-reveal after restore
     * replaces those rows with one complete anchor, which is what the surface
     * requires before it will dispatch a response.
     *
     * `ask` overrides the kind's default when the body was built for another
     * row type: a command approval carries a plain command line, which a `tool`
     * row would try to parse as JSON.
     */
    async anchor(request: {
        readonly interactionId: string
        readonly kind: string
        readonly body: string
        readonly ask?: string
        readonly row?: number
        /** The directory a command approval runs in, stated as a field. */
        readonly workingDirectory?: string
    }): Promise<void> {
        const currentMessages = this.messages.clineMessages
        const asks = currentMessages.filter(
            (message) => message.type === "ask" && message.interactionId === request.interactionId,
        )
        if (asks.length === 1 && !asks[0].partial) return
        await this.messages.removeMessagesByTs(asks.map((message) => message.ts))
        const definition = getInteraction(request.kind as OpenInteractionRequest["kind"])
        const ask = (request.ask ?? definition.taskAsk) as UiAsk
        // Provider streaming draws a call's card before its approval is planned.
        // The approval takes that row over, so approval, denial and the result all
        // update one card in place; a second row left the preview behind beside it.
        const streamedRow =
            request.row === undefined
                ? undefined
                : currentMessages.find((message) => message.ts === request.row && message.type === "say")
        // A completed task restored from an older snapshot may retain its durable
        // completion row without the dialog's presentationRow. Reuse that row so
        // recovery does not append a second completion card with an internal ref.
        const recoveredCompletionRow =
            request.row === undefined && request.kind === "completion"
                ? [...currentMessages]
                      .reverse()
                      .find((message) => message.type === "say" && message.say === "completion_result" && Boolean(message.text))
                : undefined
        const sourceRow = streamedRow ?? recoveredCompletionRow
        const body = recoveredCompletionRow?.text ?? request.body
        // A call nothing drew yet sorts after everything already written. Wall-clock
        // time is not enough when several rows are revealed in the same millisecond.
        // A command approval states its directory as a field, so the row it takes
        // over reports the directory instead of a text suffix the preview lacked.
        const commandApproval =
            ask === "command" && request.workingDirectory !== undefined
                ? commandApprovalBody(body, request.workingDirectory)
                : undefined
        const anchor = createCanonicalAskRow(ask, body, sourceRow?.ts ?? this.nextRowTs(), request.interactionId, commandApproval)
        await this.presentAnchor(sourceRow ? { ...sourceRow, ...anchor } : anchor)
    }

    /**
     * Write the row a dialog is answered from, commit it, and push it to the chat.
     *
     * A completion becomes its dialog's anchor by replacing its own row in
     * place, a staged rewrite the store would otherwise commit only on its
     * timer, so the row is committed before the dialog opens over it. It is
     * then pushed like any host ask: the reply surface must not depend on a
     * later state publication reaching the webview.
     */
    private async presentAnchor(anchor: UiMessage, options?: { readonly keepRecordedFields?: boolean }): Promise<void> {
        if (this.messages.clineMessages.some((message) => message.ts === anchor.ts)) {
            if (options) await this.messages.finalizeClineMessage(anchor, options)
            else await this.messages.finalizeClineMessage(anchor)
        } else await this.messages.addToClineMessages(anchor)
        await this.messages.flushUiMessages()
        if (!this.publishRow) return
        const committed = this.messages.clineMessages.find((message) => message.ts === anchor.ts) ?? anchor
        try {
            await this.publishRow(committed)
        } catch (error) {
            Logger.warn(
                `[TaskInteractionOwner] Failed to push anchor ${anchor.ts}: ${error instanceof Error ? error.message : error}`,
            )
        }
    }

    /**
     * Hand one answer to whatever is responsible for acting on it.
     *
     * Two things can be responsible, and which one it is decides when the
     * interaction may retire. A receiver parked on `open` or `complete` owns the
     * answer the moment it is delivered. A dialog the kernel synthesized —
     * recovery, arrival wakeup, round-failure retry, or any dialog restored into
     * a process whose original receiver is gone — has no receiver at all, so the
     * task itself has to carry on from it.
     *
     * Retiring is what tells the kernel the answer was consumed, and it clears
     * the dialog. Doing that before knowing whether anything acted on the answer
     * is what left a reopened task paused with no dialog and a dead composer, so
     * an unowned answer retires only once the continuation accepts it.
     */
    async resolve(interactionId: string, outcome: InteractionOutcome): Promise<boolean> {
        const state = this.session?.state()
        if (state && (resumesAutomaticResponse(state, interactionId) || retriesPreparedRound(state, interactionId)))
            return this.retire(interactionId)
        const pending = this.pending.get(interactionId)
        if (pending) {
            // Queued and automatic tool answers stay recoverable until the runner
            // journals its result. Terminal tool feedback retires this owner.
            if (
                state?.dialog.primary?.acceptedResponse?.queuedInput ||
                (outcome.origin === "timeout" && state?.turn.blocks.some((block) => block.blockId === interactionId))
            ) {
                this.pending.delete(interactionId)
                pending.resolve(outcome)
                return true
            }
            // A normal turn-ending handler may launch the next provider round as
            // soon as its await resolves. Keep it parked until the old dialog is
            // durably retired, otherwise the next dialog races the still-primary one
            // and is rejected with phase_invalid.
            if (!(await this.retire(interactionId, undefined, pending)) || this.pending.get(interactionId) !== pending)
                return false
            this.pending.delete(interactionId)
            pending.resolve(outcome)
            return true
        }
        // Read the kind while the resolving interaction still exists: a failed
        // continuation must reopen that same owner rather than recreate it after
        // dialog.resolved has removed it from the kernel.
        return this.settleUnowned(interactionId, this.dialogKind(interactionId) ?? "", outcome)
    }

    /** Deliver only the typed response already committed by the deadline transition. */
    async deliverAutomatic(command: DialogAutomaticResponseCommand): Promise<void> {
        const session = this.requireSession()
        if (
            !session.writable ||
            this.suspendedReason ||
            session.state().generation !== command.generation ||
            session.state().halt.status !== "idle" ||
            !["running", "waiting"].includes(session.state().flow.phase)
        )
            return
        const interaction = [session.state().dialog.primary, ...Object.values(session.state().dialog.approvalsByBlock)].find(
            (candidate) => candidate?.interactionId === command.interactionId,
        )
        if (!interaction || interaction.turnId !== command.turnId || interaction.acceptedResponse?.origin !== "timeout") return
        const commandApproval = command.deadlineKind !== "ask"
        if (commandApproval && interaction.blockId) {
            const feedbackRef = await this.payloads.put(
                encodeTaskPayload<DialogDraftEnvelope>({
                    kind: "dialog_draft",
                    text: formatResponse.awayCommandTimeout(),
                    images: [],
                    files: [],
                }),
            )
            if (!session.writable || session.state().generation !== command.generation || this.suspendedReason) return
            const result = await session.assembly.runtime.submit({
                type: "approval.responded",
                generation: command.generation,
                turnId: command.turnId,
                blockId: interaction.blockId,
                interactionId: interaction.interactionId,
                approved: false,
                origin: "timeout",
                feedbackRef,
            })
            if (result.kind === "rejected") throw new Error(`Automatic rejection refused: ${result.diagnostic.code}`)
            await result.receipt.durable
            return
        }
        const delivered = await this.resolve(command.interactionId, {
            actionId: commandApproval ? "reject" : "reply",
            origin: "timeout",
            draft: {
                text: commandApproval ? formatResponse.awayCommandTimeout() : formatResponse.awayAskTimeout(),
                images: [],
                files: [],
            },
        })
        if (!delivered) throw new Error("Automatic response did not reach a receiver or continuation")
    }

    /**
     * Fail everyone waiting for an answer, and refuse new waiters until resumed.
     *
     * A halt fences the dialog domain, so the response these receivers await can
     * never arrive. They have to be told, because the tool domain drains by
     * waiting for its in-flight effects and a turn-ending tool parked on `open`
     * or `complete` is exactly such an effect. Leaving them waiting made the stop
     * wait for an answer that the same stop had just made impossible, which
     * wedged every later lifecycle operation behind an unfinished teardown.
     *
     * Refusal lasts for the whole halt rather than this instant. A tool that was
     * busy elsewhere when the stop arrived asks for its dialog slightly later,
     * and admitting it then would recreate the same unanswerable wait.
     */
    suspend(reason: string): void {
        this.suspendedReason = reason
        // A fenced request may never claim its Retry; the next request does not inherit it.
        this.session?.owners?.providerRetry?.releaseTakeover()
        for (const pending of this.pending.values()) pending.reject(new InteractionCancellationError(reason))
        this.pending.clear()
    }

    /** Accept receivers again: a cancelled task may resume and ask anew. */
    resume(): void {
        this.suspendedReason = undefined
    }

    /** Forward one durably revealed turn-ending interaction to retained-input settling. */
    async awaiting(boundary: { readonly turnId: string; readonly interactionId: string; readonly kind: string }): Promise<void> {
        if (!QUEUE_TURN_END_INTERACTIONS.has(boundary.kind as InteractionKind)) return
        const session = this.session
        const interaction = session?.state().dialog.primary
        if (
            !session ||
            this.suspendedReason ||
            session.state().halt.status !== "idle" ||
            interaction?.interactionId !== boundary.interactionId ||
            interaction.turnId !== boundary.turnId
        )
            return
        if (this.pending.has(boundary.interactionId)) {
            session.inputQueue.onTurnEndAwaiting({ ...boundary, kind: boundary.kind as InteractionKind })
            return
        }
        if (!interaction.acceptedResponse?.queuedInput) return
        const existing = this.restoring.get(boundary.interactionId)
        if (existing) return existing
        const recovery = this.restoreQueuedResponse(boundary.interactionId).finally(() =>
            this.restoring.delete(boundary.interactionId),
        )
        this.restoring.set(boundary.interactionId, recovery)
        return recovery
    }

    private async restoreQueuedResponse(interactionId: string): Promise<void> {
        const session = this.requireSession()
        const interaction = session.state().dialog.primary
        const response = interaction?.acceptedResponse
        if (interaction?.interactionId !== interactionId || !response?.queuedInput || !response.draftRef) return
        const generation = session.state().generation
        const current = () =>
            !this.suspendedReason &&
            session.state().halt.status === "idle" &&
            session.state().generation === generation &&
            session.state().dialog.primary?.acceptedResponse === response
        try {
            const draft = decodeTaskPayload<DialogDraftEnvelope>(await this.payloads.read(response.draftRef))
            if (draft.kind !== "dialog_draft") throw new Error(`InvalidQueuedDialogDraft:${interactionId}`)
            const presentation = await this.retainedPresentation?.prepare(response.queuedInput)
            if (!current()) return
            await presentation?.commit()
            if (!current()) return
            await this.settleUnowned(interactionId, interaction.kind, {
                actionId: response.actionId as InteractionOutcome["actionId"],
                ...(response.roundFeedbackRef ? { roundMaterialOwned: true as const } : {}),
                feedbackPresented: true,
                draft: {
                    text: draft.text,
                    images: [...draft.images],
                    files: [...draft.files],
                    ...(draft.semanticInput === undefined ? {} : { semanticInput: draft.semanticInput }),
                    ...(draft.admittedParts === undefined ? {} : { admittedParts: draft.admittedParts }),
                },
            })
        } catch (error) {
            // The accepted response remains the owner; never enqueue or respond again.
            Logger.error(`[inputQueue] Could not restore accepted response ${interactionId}`, error)
        }
    }

    /** Submit a retained batch as the response owned by its turn-ending tool. */
    async deliverTurnEnd(delivery: CanonicalQueueTurnEndDelivery): Promise<CanonicalQueueTurnEndResult> {
        const session = this.session
        const interaction = session?.state().dialog.primary
        if (
            !session ||
            !this.pending.has(delivery.interaction.interactionId) ||
            interaction?.interactionId !== delivery.interaction.interactionId ||
            interaction.turnId !== delivery.interaction.turnId ||
            interaction.status !== "awaiting" ||
            interaction.receiverGeneration === undefined ||
            session.state().generation !== delivery.generation ||
            session.state().halt.status === "stopping"
        )
            return "stale"

        const draftRef = await this.payloads.put(
            encodeTaskPayload<DialogDraftEnvelope>({
                kind: "dialog_draft",
                roundMaterialOwned: true,
                text: delivery.modelDraft.text,
                images: [...delivery.modelDraft.images],
                files: [...delivery.modelDraft.files],
                ...(delivery.modelDraft.semanticInput === undefined ? {} : { semanticInput: delivery.modelDraft.semanticInput }),
                ...(delivery.modelDraft.admittedParts === undefined ? {} : { admittedParts: delivery.modelDraft.admittedParts }),
            }),
        )
        const actionId = getInteraction(delivery.interaction.kind).input.enterAction ?? "reply"
        const presentation = await this.retainedPresentation?.prepare({
            deliveryId: delivery.deliveryId,
            mode: delivery.mode,
            entries: delivery.entries,
        })
        const submitted = await session.task.respond({
            type: "dialog.respond",
            taskId: session.taskId,
            turnId: interaction.turnId,
            interactionId: interaction.interactionId,
            stateRevision: session.state().revision,
            receiverGeneration: interaction.receiverGeneration,
            actionId,
            draftRef,
            roundFeedbackRef: draftRef,
            queueDeliveryId: delivery.deliveryId,
            queueDeliveryEntries: delivery.entries,
            queueDeliveryMode: delivery.mode,
            generation: delivery.generation,
        })
        if (submitted.kind === "rejected") {
            const current = session.state()
            return this.pending.has(interaction.interactionId) &&
                current.generation === delivery.generation &&
                current.halt.status === "idle" &&
                current.dialog.primary?.interactionId === interaction.interactionId &&
                current.dialog.primary.status === "awaiting"
                ? "changed"
                : "stale"
        }
        try {
            await submitted.receipt.durable
        } catch (error) {
            Logger.error(`[inputQueue] Dialog response ${delivery.deliveryId} was not durable`, error)
            return "uncertain"
        }
        try {
            await presentation?.commit()
        } catch (error) {
            // The model-facing response is already durable. Presentation failure must
            // not release it back to the queue and send it a second time.
            Logger.error(`[inputQueue] Could not present delivered input ${delivery.deliveryId}`, error)
        }
        if (!this.pending.has(interaction.interactionId) || session.state().generation !== delivery.generation) return "accepted"
        this.resolve(interaction.interactionId, {
            actionId,
            roundMaterialOwned: true,
            feedbackPresented: true,
            draft: {
                text: delivery.modelDraft.text,
                images: [...delivery.modelDraft.images],
                files: [...delivery.modelDraft.files],
                ...(delivery.modelDraft.semanticInput === undefined ? {} : { semanticInput: delivery.modelDraft.semanticInput }),
                ...(delivery.modelDraft.admittedParts === undefined ? {} : { admittedParts: delivery.modelDraft.admittedParts }),
            },
        })
        return "accepted"
    }

    /**
     * Clear the provider-failure dialog a Profile change made obsolete.
     *
     * Only a failure that reported the Profile itself invalid is resolved by
     * switching or editing it. Other provider failures, including rejected
     * credentials and rate limits, keep their dialog so the user can still retry
     * them through the newly bound Profile.
     */
    async dismissProviderFailure(): Promise<void> {
        const session = this.session
        const interaction = session?.state().dialog.primary
        if (!session || interaction?.kind !== "error_retry") return
        if (!this.reportsInvalidProfile(interaction)) return
        try {
            const result = await session.assembly.runtime.submit({
                type: "dialog.dismissed",
                generation: session.state().generation,
                interactionId: interaction.interactionId,
            })
            if (result.kind === "rejected") {
                Logger.warn(`Failed to dismiss provider failure ${interaction.interactionId}: ${result.reason}`)
                return
            }
            const retryCard = [...this.messages.clineMessages].reverse().find((message) => message.say === "error_retry")
            const timestamps = this.messages.clineMessages
                .filter((message) => message.interactionId === interaction.interactionId || message.ts === retryCard?.ts)
                .map((message) => message.ts)
            await this.messages.removeMessagesByTs(timestamps)
        } catch (error) {
            Logger.warn(
                `Failed to dismiss provider failure ${interaction.interactionId}: ${error instanceof Error ? error.message : error}`,
            )
        }
    }

    /** The failure text the dialog shows: its anchored ask row, else the description it was raised with. */
    private reportsInvalidProfile(interaction: { readonly interactionId: string; readonly presentationRef?: string }): boolean {
        const anchor = findLast(
            this.messages.clineMessages,
            (message) =>
                message.type === "ask" && message.ask === "api_req_failed" && message.interactionId === interaction.interactionId,
        )
        return (anchor?.text ?? interaction.presentationRef ?? "").includes(INVALID_PROFILE_FAILURE_PREFIX)
    }

    dispose(reason = "task_disposed"): void {
        this.suspend(reason)
    }

    /**
     * The kernel's kind for a dialog that is still in state.
     *
     * A synthesized dialog lives in `primary` or, when an interrupted task parks
     * its recovery question, in `interrupted`.
     */
    private dialogKind(interactionId: string): string | undefined {
        const dialog = this.session?.state().dialog
        return [dialog?.primary, dialog?.interrupted].find((candidate) => candidate?.interactionId === interactionId)?.kind
    }

    /**
     * Put the task back to work after an answer nobody was waiting for, and
     * retire the interaction only if that succeeded.
     *
     * A declined or failed continuation leaves the dialog in place deliberately.
     * The user's answer did not reach anything, so the question is still open;
     * retiring it anyway would record a consumed answer the task never acted on
     * and remove the only control the user has left.
     */
    private async settleUnowned(interactionId: string, kind: string, answered: InteractionOutcome): Promise<boolean> {
        const session = this.session
        const generation = session?.state().generation
        const isCurrent = () =>
            session !== undefined &&
            !this.suspendedReason &&
            session.state().generation === generation &&
            session.state().halt.status === "idle"
        const queuedInput = session?.state().dialog.primary?.acceptedResponse?.queuedInput
        const currentBeforeResolve = isCurrent()
        let outcome: InteractionOutcome
        try {
            outcome = await this.forReceiver(answered)
        } catch (error) {
            Logger.error(
                `Failed to resolve unowned interaction ${interactionId}: ${error instanceof Error ? error.message : error}`,
            )
            if (answered.origin !== "timeout" && currentBeforeResolve && isCurrent()) await this.reopen(interactionId, generation)
            return false
        }
        // Resolving the reply's resources reads files; a task that moved on
        // meanwhile must not be continued with an answer meant for its past.
        if (currentBeforeResolve && !isCurrent()) return false
        const resolution: UnownedDialogResolution = {
            interactionId,
            kind,
            outcome,
            isCurrent,
            ...(queuedInput ? { queuedInput } : {}),
        }
        const accepted = this.unownedContinuation?.accepts(resolution) ?? false
        let continuation: UnownedDialogOutcome = "declined"
        if (accepted) {
            try {
                // A restored tool stages its paired result while the interaction is
                // still resolving. If preparation fails, dialog.reopened remains a
                // legal recovery event because the interaction has not been retired.
                const prepared = (await this.unownedContinuation?.prepare?.(resolution)) ?? true
                if (!isCurrent()) return false
                if (prepared) continuation = await this.carryOn(resolution)
                else continuation = "failed"
            } catch (error) {
                Logger.error(
                    `Failed to prepare unowned interaction ${interactionId}: ${error instanceof Error ? error.message : error}`,
                )
                continuation = "failed"
            }
        }

        if (continuation === "continued") {
            // user.submit is already accepted and its compose round is queued. Retire
            // the old dialog now, before that asynchronous round can reveal another.
            const retired = await this.retire(interactionId, generation)
            if (!retired) {
                Logger.warn(`Continued interaction ${interactionId} could not be retired`)
            }
        } else if (answered.origin !== "timeout" && isCurrent()) {
            // The interaction is still resolving, so this is a valid state-machine
            // transition. Reopening after dialog.resolved can never work because the
            // resolved event removes the interaction entirely.
            await this.reopen(interactionId, generation)
        }

        // Recorded for every unowned answer, not only the ones that went nowhere.
        // Whether a restored dialog resumed the task or was left answerable is
        // the difference between a task that continues and one that appears to
        // ignore the user, and nothing else in the log distinguishes them.
        this.diagnostics?.record({
            source: "dialog",
            code: "unowned_dialog_settled",
            message: `Interaction ${interactionId} (${kind}) answered with ${outcome.actionId} was ${continuation}`,
            severity: continuation === "failed" ? "failure" : "observation",
        })
        return continuation === "continued"
    }

    /** Put a still-resolving interaction back in play after its continuation failed. */
    private async reopen(interactionId: string, generation = this.session?.state().generation): Promise<boolean> {
        const session = this.session
        if (!session || generation === undefined) return false
        try {
            const result = await session.assembly.runtime.submit({
                type: "dialog.reopened",
                generation,
                interactionId,
            })
            if (result.kind === "rejected") {
                Logger.warn(`Failed to reopen interaction ${interactionId}: ${result.reason}`)
                return false
            }
            await result.receipt?.durable
            return true
        } catch (error) {
            Logger.warn(`Failed to reopen interaction ${interactionId}: ${error instanceof Error ? error.message : error}`)
            return false
        }
    }

    /** Ask the host how an unowned answer carries the task on. */
    private async carryOn(resolution: UnownedDialogResolution): Promise<UnownedDialogOutcome> {
        if (!this.unownedContinuation) return "declined"
        try {
            return await this.unownedContinuation.continue(resolution)
        } catch (error) {
            // The user already answered, so the failure belongs in diagnostics: it
            // says the task accepted a resume it could not act on.
            Logger.error(
                `Failed to continue unowned interaction ${resolution.interactionId}: ${
                    error instanceof Error ? error.message : error
                }`,
            )
            return "failed"
        }
    }

    /** Tell the kernel this receiver has consumed the response. */
    private async retire(
        interactionId: string,
        generation = this.session?.state().generation,
        pending?: PendingInteraction,
    ): Promise<boolean> {
        const session = this.session
        if (!session?.writable || generation === undefined) return false
        const state = session.state()
        const retry =
            retriesPreparedRound(state, interactionId) &&
            state.dialog.primary?.kind === "error_retry" &&
            state.dialog.primary.acceptedResponse?.actionId === "retry"
                ? session.owners?.providerRetry
                : undefined
        let accepted = false
        try {
            if (pending?.retirement) {
                if (pending.retirement.generation !== generation) return false
                await session.assembly.runtime.waitForDurable(pending.retirement.revision)
                return true
            }
            // Retiring dispatches the frozen request without an unowned continuation.
            retry?.takeOver()
            const result = await session.assembly.runtime.submit({
                type: "dialog.resolved",
                generation,
                interactionId,
            })
            if (result.kind === "rejected") {
                retry?.releaseTakeover()
                return false
            }
            accepted = true
            if (pending && result.receipt) pending.retirement = { revision: result.receipt.revision, generation }
            await result.receipt?.durable
            return true
        } catch (error) {
            // An accepted outbox survives a failed commit and must keep its manual budget.
            if (!accepted) retry?.releaseTakeover()
            // A retired interaction only affects later dialogs, so a failure here
            // must be visible without failing the answer the user already gave.
            Logger.warn(`Failed to retire interaction ${interactionId}: ${error instanceof Error ? error.message : error}`)
            return false
        }
    }

    private assertAdmissionCurrent(session: ActiveTaskSession, generation: number): void {
        if (session.writable === false) throw new Error("Task interaction admission requires write ownership")
        if (this.suspendedReason || session.state().generation !== generation || session.state().halt.status !== "idle") {
            throw new InteractionCancellationError(this.suspendedReason ?? "Interaction generation retired")
        }
    }

    private async prepareAdmission(request: InteractionRequest): Promise<{ session: ActiveTaskSession; event: TaskEvent }> {
        const session = this.requireSession()
        const generation = session.state().generation
        this.assertAdmissionCurrent(session, generation)
        if (this.pending.has(request.interactionId)) throw new Error(`Interaction ${request.interactionId} is already pending`)
        // Turn-end placement is a presentation rule, never a reason to replace the streamed row's identity.
        const anchorTs = request.existingTs ?? this.nextRowTs()
        const presentationRef = await this.payloads.put(
            encodeTaskPayload<DialogPresentationEnvelope>({
                kind: "dialog_presentation",
                presentationKind: request.kind,
                body: request.presentation,
                existingTs: anchorTs,
                completionId: request.completionId,
            }),
        )
        // The complete anchor and its call-local effects settle before queued or
        // immediate feedback is admitted. Restored dialogs never replay this hook.
        this.assertAdmissionCurrent(session, generation)
        await this.present({ ...request, existingTs: anchorTs })
        this.assertAdmissionCurrent(session, generation)
        const state = session.state()
        // An interrupt only differs from a request when a dialog holds the slot;
        // with the slot free it is an ordinary dialog the kernel can admit.
        const interrupts = request.placement === "interrupt" && state.dialog.primary !== undefined
        const event: TaskEvent = {
            type: interrupts ? "dialog.interrupt_requested" : "dialog.requested",
            generation,
            interactionId: request.interactionId,
            turnId: request.turnId,
            kind: request.kind,
            ...(request.externalCommand ? { externalCommand: true as const } : {}),
            presentationRef,
            actionRules: actionRules(request.kind),
        }
        return { session, event }
    }

    private async submitAdmission(session: ActiveTaskSession, event: TaskEvent, request: InteractionRequest): Promise<void> {
        const result = await session.assembly.runtime.submit(event)
        if (result.kind === "rejected") {
            const active = session.state().dialog.primary
            const rejectionMessage = "message" in result ? result.message : result.diagnostic.message
            Logger.error(
                `[TaskInteractionOwner] Rejected ${request.kind} interaction ${request.interactionId}: ${result.reason} (${rejectionMessage}); active=${active?.interactionId ?? "none"}/${active?.kind ?? "none"}/${active?.status ?? "none"}; requestedTurn=${request.turnId}; activeTurn=${active?.turnId ?? "none"}; revision=${session.state().revision}`,
            )
            throw new Error(`${result.reason}: ${rejectionMessage}`)
        }
        await result.receipt?.durable
        if (request.afterAdmitted) {
            this.assertAdmissionCurrent(session, event.generation)
            await request.afterAdmitted()
        }
    }

    private async request(request: InteractionRequest): Promise<InteractionOutcome> {
        const { session, event } = await this.prepareAdmission(request)
        const outcome = new Promise<InteractionOutcome>((resolve, reject) => {
            this.pending.set(request.interactionId, { resolve, reject })
        })
        // Suspension may reject the receiver while admission is still committing.
        void outcome.catch(() => undefined)
        try {
            await this.submitAdmission(session, event, request)
        } catch (error) {
            this.pending.delete(request.interactionId)
            throw error
        }
        return outcome.then((answered) => this.forReceiver(answered))
    }

    /**
     * The outcome as every receiver reads it: a draft's admitted resource parts
     * resolved into the flat attachments handlers consume.
     *
     * This is the one place a receiver's draft is resolved, so neither a live
     * handler nor a restored continuation can be handed parts it ignores, and a
     * persisted draft never holds the resolved bytes or paths.
     */
    private async forReceiver(outcome: InteractionOutcome): Promise<InteractionOutcome> {
        if (!outcome.draft) return outcome
        return { ...outcome, draft: await resolveDraftForReceiver(outcome.draft, this.draftAttachments) }
    }

    private requireSession(): ActiveTaskSession {
        if (!this.session) throw new Error("Task interaction owner is not bound")
        return this.session
    }
}
