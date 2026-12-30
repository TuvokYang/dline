import { acceptAwayDeadline, dueAwayInteraction, isAway, reduceAway, resumesAutomaticResponse } from "./away"
import { reduceDialog, withoutAbandonedReview } from "./machines/dialog"
import { composeRoundCommand, expireAbandonedCompaction, isPlainTextWarningTurn, reduceFlow } from "./machines/flow"
import { ALL_HALT_PARTICIPANTS, reduceHalt, validateHaltEvent } from "./machines/halt"
import {
    intakeHasCapacity,
    pendingIntakeEntryIds,
    reduceIntake,
    reserveIntakeEntries,
    reserveRetainedQueueEntries,
    retainedQueueDeliveryEntries,
    selectRetainedQueueEntryIds,
} from "./machines/intake"
import { settleTerminatedTurn } from "./machines/terminate"
import { reduceTransitionDraft, validateTransitionDraftEvent } from "./machines/transition-draft"
import { reduceTurn, toolTerminalManifestPayload } from "./machines/turn"
import { mistakeLimitPresentation } from "./mistake-limit-presentation"
import { reduceRoundMaterial, retriesPreparedRound, roundMaterialReceipt } from "./round-material"
import {
    activePrimary,
    allBlocksTerminal,
    canOpenNextRound,
    hasActiveRound,
    hasRunningBlocks,
    refusalContinuesTurn,
    TERMINAL_BLOCK_PHASES,
} from "./turn/turn-progress"
import type {
    Command,
    ComposeRoundCommand,
    Diagnostic,
    DialogInteraction,
    JournalWatermark,
    KernelBlock,
    MistakeLimitReason,
    RejectReason,
    TaskEvent,
    TaskState,
    ToolRunBlock,
    TransitionResult,
} from "./types"

function reject(state: TaskState, reason: RejectReason, message: string): TransitionResult {
    return { kind: "rejected", state, reason, diagnostic: { code: reason, message } }
}

/** Initial and post-approval releases must carry identical scheduling facts. */
function runnableBlock({
    blockId,
    attempt,
    index,
    pool,
    lanes,
    turnEnding,
    invocationRef,
    approvalSelectionRef,
}: KernelBlock): ToolRunBlock {
    return {
        blockId,
        attempt,
        index,
        pool,
        lanes,
        turnEnding,
        invocationRef,
        ...(approvalSelectionRef ? { approvalSelectionRef } : {}),
    }
}

function commandBase(state: TaskState, sequence: number) {
    return {
        commandId:
            state.generation === 0
                ? `${state.taskId}:${state.revision}:${sequence}`
                : `${state.taskId}:g${state.generation}:${state.revision}:${sequence}`,
        originRevision: state.revision,
        generation: state.generation,
    }
}

type ValidationFailure = { readonly reason: RejectReason; readonly message: string }

function findInteraction(state: TaskState, interactionId: string) {
    if (state.dialog.primary?.interactionId === interactionId) return state.dialog.primary
    if (state.dialog.interrupted?.interactionId === interactionId) return state.dialog.interrupted
    return Object.values(state.dialog.approvalsByBlock).find((interaction) => interaction.interactionId === interactionId)
}

function updateInteraction(
    state: TaskState,
    interactionId: string,
    update: (interaction: DialogInteraction) => DialogInteraction,
): TaskState {
    const primary = state.dialog.primary?.interactionId === interactionId ? update(state.dialog.primary) : state.dialog.primary
    const interrupted =
        state.dialog.interrupted?.interactionId === interactionId ? update(state.dialog.interrupted) : state.dialog.interrupted
    const approvalsByBlock = Object.fromEntries(
        Object.entries(state.dialog.approvalsByBlock).map(([blockId, interaction]) => [
            blockId,
            interaction.interactionId === interactionId ? update(interaction) : interaction,
        ]),
    )
    return { ...state, dialog: { primary, interrupted, approvalsByBlock } }
}

function dialogCommandInput(interaction: DialogInteraction) {
    return {
        interactionId: interaction.interactionId,
        turnId: interaction.turnId,
        kind: interaction.kind,
        presentationRef: interaction.presentationRef,
        ...(interaction.presentationAsk === undefined ? {} : { presentationAsk: interaction.presentationAsk }),
        ...(interaction.presentationRow === undefined ? {} : { presentationRow: interaction.presentationRow }),
        ...(interaction.presentationWorkingDirectory === undefined
            ? {}
            : { presentationWorkingDirectory: interaction.presentationWorkingDirectory }),
        actionRules: interaction.actionRules,
        blockId: interaction.blockId,
        prepareKey: interaction.prepareKey ?? `dialog.prepare:${interaction.interactionId}`,
    }
}

function maxWatermark(current: JournalWatermark | undefined, incoming: JournalWatermark): JournalWatermark {
    if (!current) return incoming
    return current.seq >= incoming.seq ? current : incoming
}

function hasRequiredPayload(
    policy: "none" | "draft" | "selection" | "draft_and_selection",
    event: Extract<TaskEvent, { type: "dialog.responded" }>,
): boolean {
    if (policy === "none") return true
    if (policy === "draft") return event.draftRef !== undefined
    if (policy === "selection") return event.selectionRef !== undefined
    return event.draftRef !== undefined && event.selectionRef !== undefined
}

function validateEvent(state: TaskState, event: TaskEvent): ValidationFailure | undefined {
    if (
        event.type === "user.submit" ||
        event.type === "background.ready" ||
        event.type === "cotask.received" ||
        event.type === "input_queue.enqueued"
    ) {
        const entries =
            event.type === "user.submit" || event.type === "input_queue.enqueued"
                ? state.intake.queued
                : event.type === "background.ready"
                  ? state.intake.background
                  : state.intake.coTask
        if (entries.some((entry) => entry.entryId === event.entryId))
            return { reason: "duplicate", message: `Entry ${event.entryId} already exists` }
        if (!intakeHasCapacity(entries)) return { reason: "capacity_exceeded", message: "Intake box capacity exceeded" }
    }
    if (
        event.type === "input_queue.mode_toggled" ||
        event.type === "input_queue.pause_set" ||
        event.type === "input_queue.reordered" ||
        event.type === "input_queue.edit_started" ||
        event.type === "input_queue.edit_committed" ||
        event.type === "input_queue.edit_cancelled" ||
        event.type === "input_queue.removed"
    ) {
        const entry = state.intake.queued.find((candidate) => candidate.entryId === event.entryId)
        if (!entry || entry.source !== "user" || entry.queue === undefined)
            return { reason: "identity_mismatch", message: `Retained input ${event.entryId} does not exist` }
        if (event.type !== "input_queue.removed" && entry.state !== "accepted" && entry.state !== "released")
            return { reason: "phase_invalid", message: `Retained input ${event.entryId} is not mutable from ${entry.state}` }
    }
    if (event.type === "input_queue.delivery_accepted") {
        const compose = state.flow.compose
        const delivery = retainedQueueDeliveryEntries(state.intake, event.deliveryId)
        if (state.halt.status !== "idle" || state.flow.phase !== "running" || compose?.status !== "running")
            return { reason: "phase_invalid", message: "Queue acceptance requires an active compose round" }
        if (
            compose.commandId !== event.commandId ||
            compose.originRevision !== event.originRevision ||
            delivery.length === 0 ||
            delivery.some(
                (entry) =>
                    entry.state !== "reserved" ||
                    entry.queue?.delivery?.point !== "tool_round" ||
                    entry.queue.delivery.ownerId !== event.commandId ||
                    entry.queue.delivery.generation !== event.generation ||
                    !compose.admittedEntryIds.includes(entry.entryId),
            )
        )
            return { reason: "identity_mismatch", message: "Queue delivery does not belong to this compose round" }
    }
    if (event.type === "input_queue.delivery_reconciled") {
        const delivery = retainedQueueDeliveryEntries(state.intake, event.deliveryId)
        if (delivery.length === 0)
            return { reason: "identity_mismatch", message: `Queue delivery ${event.deliveryId} cannot be reconciled` }
        if (event.outcome === "consumed" && !event.journalWatermark)
            return { reason: "phase_invalid", message: "Consumed queue settlement requires a journal watermark" }
    }
    if (event.type === "input_queue.delivery_reserved") {
        if (state.halt.status === "stopping" || state.flow.phase === "paused")
            return { reason: "phase_invalid", message: "Retained input cannot be reserved while halted" }
        if (
            event.point === "turn_end" &&
            (state.dialog.primary?.interactionId !== event.ownerId || state.dialog.primary.status !== "awaiting")
        )
            return { reason: "identity_mismatch", message: "Retained delivery has no awaiting owner" }
        if (retainedQueueDeliveryEntries(state.intake, event.deliveryId).length > 0)
            return { reason: "duplicate", message: `Queue delivery ${event.deliveryId} is already reserved` }
        if (selectRetainedQueueEntryIds(state.intake, event.point).length === 0)
            return { reason: "phase_invalid", message: `No retained input is deliverable at ${event.point}` }
    }
    if (
        event.type === "input_queue.delivery_released" &&
        retainedQueueDeliveryEntries(state.intake, event.deliveryId).length === 0
    )
        return { reason: "identity_mismatch", message: `Queue delivery ${event.deliveryId} is not reserved` }
    const invalidHalt = validateHaltEvent(state.halt, event)
    if (invalidHalt) return invalidHalt
    if (event.type.startsWith("tool.")) {
        const toolEvent = event as Extract<
            TaskEvent,
            { type: "tool.started" | "tool.completed" | "tool.failed" | "tool.cancelled" | "tool.completion_presented" }
        >
        if (state.turn.turnId !== toolEvent.turnId)
            return { reason: "identity_mismatch", message: `Turn ${toolEvent.turnId} is not active` }
        const block = state.turn.blocks.find((candidate) => candidate.blockId === toolEvent.blockId)
        if (!block) return { reason: "identity_mismatch", message: `Block ${toolEvent.blockId} is not active` }
        if (block.attempt !== toolEvent.attempt)
            return { reason: "stale_attempt", message: `Attempt ${toolEvent.attempt ?? "missing"} is stale` }
        if (toolEvent.type === "tool.started" && block.phase !== "ready")
            return {
                reason: block.phase === "executing" ? "duplicate" : "phase_invalid",
                message: `Block ${block.blockId} cannot start from ${block.phase}`,
            }
        if (toolEvent.type !== "tool.started" && block.phase !== "executing")
            return {
                reason: TERMINAL_BLOCK_PHASES.has(block.phase) ? "duplicate" : "phase_invalid",
                message: `Block ${block.blockId} cannot finish from ${block.phase}`,
            }
        if (toolEvent.type === "tool.completion_presented") {
            if (state.halt.status !== "idle")
                return { reason: "phase_invalid", message: "A stopping task cannot present a completion" }
            if (!block.turnEnding) return { reason: "phase_invalid", message: `Block ${block.blockId} does not end the turn` }
            if (block.presentedCompletion)
                return { reason: "duplicate", message: `Block ${block.blockId} already presented its completion` }
        }
    }
    if (event.type === "approval.requested") {
        if (state.turn.turnId !== event.turnId || !state.turn.blocks.some((block) => block.blockId === event.blockId))
            return { reason: "identity_mismatch", message: `Approval block ${event.blockId} is not active` }
        if (state.turn.blocks.find((block) => block.blockId === event.blockId)?.phase !== "pending")
            return { reason: "phase_invalid", message: `Block ${event.blockId} is not pending` }
    }
    if (event.type === "approval.responded") {
        const block = state.turn.blocks.find((candidate) => candidate.blockId === event.blockId)
        const interaction = state.dialog.approvalsByBlock[event.blockId]
        if (state.turn.turnId !== event.turnId || !block || interaction?.interactionId !== event.interactionId)
            return { reason: "identity_mismatch", message: `Approval block ${event.blockId} is not active` }
        if (
            !state.turn.manualApprovalBlockIds.includes(event.blockId) ||
            block.phase !== "awaiting_approval" ||
            interaction.status !== "resolving"
        )
            return { reason: "phase_invalid", message: `Block ${event.blockId} is not awaiting a resolved approval` }
        const decision =
            interaction.acceptedResponse?.actionId === "approve"
                ? true
                : interaction.acceptedResponse?.actionId === "reject"
                  ? false
                  : undefined
        if (decision !== undefined && decision !== event.approved)
            return { reason: "identity_mismatch", message: "Approval result does not match the accepted dialog action" }
    }
    if (event.type === "approval.evaluation_requested") {
        const block = state.turn.blocks.find((candidate) => candidate.blockId === event.blockId)
        if (state.turn.turnId !== event.turnId || !block)
            return { reason: "identity_mismatch", message: `Policy block ${event.blockId} is not active` }
        if (block.attempt !== event.attempt)
            return { reason: "stale_attempt", message: `Policy attempt ${event.attempt} is stale` }
        if (block.policy?.status === "running")
            return { reason: "duplicate", message: `Policy evaluation for ${event.blockId} is already active` }
        if (block.phase !== "pending")
            return { reason: "phase_invalid", message: `Block ${event.blockId} cannot request policy from ${block.phase}` }
    }
    if (event.type === "approval.evaluated" || event.type === "approval.failed") {
        const block = state.turn.blocks.find((candidate) => candidate.blockId === event.blockId)
        const owner = block?.policy
        if (
            !block ||
            block.attempt !== event.attempt ||
            !owner ||
            owner.commandId !== event.commandId ||
            owner.originRevision !== event.originRevision ||
            owner.interactionId !== event.interactionId ||
            owner.policyRevision !== event.policyRevision
        )
            return { reason: "identity_mismatch", message: `Policy feedback ${event.commandId} is not active` }
        if (owner.status !== "running")
            return { reason: "duplicate", message: `Policy command ${event.commandId} already settled` }
        if (block.phase !== "pending" && block.phase !== "awaiting_approval")
            return {
                reason: "phase_invalid",
                message: `Block ${event.blockId} cannot accept policy feedback from ${block.phase}`,
            }
    }
    if (event.type === "compose.prepared_restored" || event.type === "compose.prepared_retired") {
        if (
            state.flow.compose?.commandId !== event.commandId ||
            state.flow.compose.originRevision !== event.originRevision ||
            (event.type === "compose.prepared_restored" && state.flow.compose.materialPlan?.id !== event.plan.id)
        )
            return { reason: "identity_mismatch", message: "Prepared round does not match the restored compose owner" }
    }
    if (
        event.type === "compose.freeze_requested" ||
        event.type === "compose.completed" ||
        event.type === "compose.failed" ||
        event.type === "compose.withdrawn"
    ) {
        const owner = state.flow.compose
        if (!owner || owner.commandId !== event.commandId || owner.originRevision !== event.originRevision)
            return { reason: "identity_mismatch", message: `Compose feedback ${event.commandId} is not active` }
        if (owner.status !== "running")
            return { reason: "duplicate", message: `Compose command ${event.commandId} already settled` }
        if (state.halt.status === "stopping" || state.flow.phase === "paused" || state.flow.phase === "terminated")
            return { reason: "phase_invalid", message: "Compose feedback arrived after task halt" }
        if (event.type === "compose.completed") {
            if (
                owner.materialPlan &&
                JSON.stringify(event.materialReceipt) !== JSON.stringify(roundMaterialReceipt(owner.materialPlan))
            )
                return { reason: "identity_mismatch", message: "Compose receipt does not settle its frozen material plan" }
            if (event.draftRef.length === 0)
                return { reason: "identity_mismatch", message: "Compose completion has no draft reference" }
            const retained = state.intake.queued
                .filter(
                    (entry) => owner.admittedEntryIds.includes(entry.entryId) && entry.queue?.delivery?.point === "tool_round",
                )
                .sort(
                    (left, right) => owner.admittedEntryIds.indexOf(left.entryId) - owner.admittedEntryIds.indexOf(right.entryId),
                )
            const receipt = event.queueJournalReceipt
            if (retained.length > 0 && !receipt)
                return { reason: "identity_mismatch", message: "Retained compose completion has no journal receipt" }
            if (receipt) {
                if (
                    receipt.deliveryId.length === 0 ||
                    receipt.journalWatermark.seq <= 0 ||
                    receipt.entries.length !== retained.length
                )
                    return { reason: "identity_mismatch", message: "Retained compose receipt is malformed" }
                if (
                    retained.some(
                        (entry, index) =>
                            entry.state !== "reserved" ||
                            entry.queue?.delivery?.deliveryId !== receipt.deliveryId ||
                            entry.queue.delivery.ownerId !== event.commandId ||
                            entry.queue.delivery.generation !== event.generation ||
                            entry.entryId !== receipt.entries[index]?.entryId ||
                            entry.payloadRef !== receipt.entries[index]?.payloadRef,
                    )
                )
                    return { reason: "identity_mismatch", message: "Retained compose receipt does not match its live batch" }
            }
        }
    }
    if (event.type === "provider.turn_ready" || event.type === "provider.failed") {
        const owner = state.flow.provider
        if (!owner || owner.commandId !== event.commandId || owner.originRevision !== event.originRevision)
            return { reason: "identity_mismatch", message: `Provider feedback ${event.commandId} is not active` }
        if (owner.status !== "running")
            return { reason: "duplicate", message: `Provider command ${event.commandId} already settled` }
        if (state.halt.status === "stopping" || state.flow.phase === "paused" || state.flow.phase === "terminated")
            return { reason: "phase_invalid", message: "Provider feedback arrived after task halt" }
    }
    if (event.type === "compaction.requested") {
        const current = state.flow.compaction
        if (current && (current.status === "scheduled" || current.status === "running"))
            return { reason: "duplicate", message: `Compaction ${current.compactionId} is already active` }
        if (current?.compactionId === event.compactionId && current.attempt === event.attempt)
            return { reason: "stale_attempt", message: `Compaction attempt ${event.attempt} was already consumed` }
    }
    if (
        event.type === "compaction.started" ||
        event.type === "compaction.completed" ||
        event.type === "compaction.failed" ||
        event.type === "compaction.expired"
    ) {
        const current = state.flow.compaction
        if (!current || current.compactionId !== event.compactionId)
            return { reason: "identity_mismatch", message: `Compaction ${event.compactionId} is not active` }
        if (current.attempt !== event.attempt)
            return { reason: "stale_attempt", message: `Compaction attempt ${event.attempt} is stale` }
        const expected = event.type === "compaction.started" ? "scheduled" : "running"
        if (current.status !== expected)
            return {
                reason: ["completed", "failed", "expired"].includes(current.status) ? "duplicate" : "phase_invalid",
                message: `Compaction ${event.compactionId} cannot accept ${event.type} from ${current.status}`,
            }
    }
    if (event.type === "dialog.requested" || event.type === "dialog.interrupt_requested") {
        if (findInteraction(state, event.interactionId))
            return { reason: "duplicate", message: `Interaction ${event.interactionId} already exists` }
        const occupied = activePrimary(state)
        if (event.type === "dialog.requested" && occupied)
            return { reason: "phase_invalid", message: `Primary interaction ${occupied.interactionId} is active` }
        const resumingAutomatic =
            event.kind === "cancelled_resume" &&
            state.flow.phase === "paused" &&
            state.dialog.primary?.acceptedResponse?.origin === "timeout"
        if (
            event.type === "dialog.interrupt_requested" &&
            ((!resumingAutomatic && state.dialog.primary?.status !== "awaiting") || state.dialog.interrupted)
        )
            return { reason: "phase_invalid", message: "Only one awaiting primary interaction can be interrupted" }
    }
    if (event.type === "approval.requested" && findInteraction(state, event.interactionId))
        return { reason: "duplicate", message: `Interaction ${event.interactionId} already exists` }
    if (
        event.type === "dialog.prepared" ||
        event.type === "dialog.presented" ||
        event.type === "dialog.failed" ||
        event.type === "dialog.responded" ||
        event.type === "dialog.reopened" ||
        event.type === "dialog.resolved" ||
        event.type === "dialog.dismissed"
    ) {
        const interaction = findInteraction(state, event.interactionId)
        if (!interaction) return { reason: "identity_mismatch", message: `Interaction ${event.interactionId} is not active` }
        if (state.dialog.interrupted?.interactionId === event.interactionId)
            return { reason: "phase_invalid", message: `Interaction ${event.interactionId} is interrupted` }
        if (event.type === "dialog.prepared" || event.type === "dialog.presented" || event.type === "dialog.failed") {
            const stage =
                event.type === "dialog.prepared" ? "prepare" : event.type === "dialog.presented" ? "reveal" : event.stage
            const owner = stage === "prepare" ? interaction.prepare : interaction.reveal
            if (!owner || owner.commandId !== event.commandId || owner.originRevision !== event.originRevision)
                return { reason: "identity_mismatch", message: `Dialog feedback ${event.commandId} is not active` }
            if (owner.status !== "running")
                return { reason: "duplicate", message: `Dialog command ${event.commandId} already settled` }
        }
        if (event.type === "dialog.prepared" && interaction.status !== "planned")
            return {
                reason: interaction.status === "prepared" ? "duplicate" : "phase_invalid",
                message: "Interaction is not planned",
            }
        if (event.type === "dialog.presented" && interaction.status !== "prepared")
            return {
                reason: interaction.status === "awaiting" ? "duplicate" : "phase_invalid",
                message: "Interaction is not prepared",
            }
        if (event.type === "dialog.reopened" && interaction.status !== "resolving")
            return { reason: "phase_invalid", message: "Only a resolving interaction can be reopened" }
        if (
            event.type === "dialog.dismissed" &&
            (state.dialog.primary?.interactionId !== event.interactionId || interaction.kind !== "error_retry")
        )
            return { reason: "phase_invalid", message: "Only the active provider failure dialog can be dismissed" }
        if (
            event.type === "dialog.resolved" &&
            interaction.status !== "resolving" &&
            !(interaction.status === "awaiting" && interaction.acceptedResponse)
        )
            return { reason: "phase_invalid", message: "Interaction has no committed response to resolve" }
        if (event.type === "dialog.responded") {
            if (
                event.taskId !== state.taskId ||
                event.turnId !== interaction.turnId ||
                event.stateRevision < interaction.createdRevision ||
                event.stateRevision > state.revision ||
                event.receiverGeneration !== interaction.receiverGeneration
            )
                return { reason: "identity_mismatch", message: "Interaction response is outside its causal window" }
            if (interaction.acceptedResponse?.queuedInput)
                return { reason: "duplicate", message: "Retained response is already committed" }
            if (interaction.status !== "awaiting")
                return {
                    reason: interaction.status === "resolving" ? "duplicate" : "phase_invalid",
                    message: "Interaction is not awaiting response",
                }
            const rule = interaction.actionRules.find((candidate) => candidate.actionId === event.actionId)
            if (!rule) return { reason: "identity_mismatch", message: `Action ${event.actionId} is not valid` }
            if (!hasRequiredPayload(rule.payloadPolicy, event))
                return { reason: "phase_invalid", message: `Action ${event.actionId} is missing required payload` }
            if (event.queueDeliveryId) {
                if (state.halt.status === "stopping" || state.flow.phase === "paused")
                    return { reason: "phase_invalid", message: "Retained delivery cannot respond after halt" }
                const delivery = retainedQueueDeliveryEntries(state.intake, event.queueDeliveryId)
                if (
                    delivery.length === 0 ||
                    delivery.some(
                        (entry) =>
                            entry.state !== "reserved" ||
                            entry.queue?.delivery?.point !== "turn_end" ||
                            entry.queue.delivery.generation !== event.generation ||
                            entry.queue.delivery.ownerId !== event.interactionId,
                    )
                )
                    return {
                        reason: "identity_mismatch",
                        message: `Queue delivery ${event.queueDeliveryId} does not own this response`,
                    }
                const expected = event.queueDeliveryEntries
                if (
                    !expected ||
                    expected.length !== delivery.length ||
                    delivery.some(
                        (entry, index) =>
                            entry.entryId !== expected[index]?.entryId || entry.payloadRef !== expected[index]?.payloadRef,
                    )
                )
                    return { reason: "identity_mismatch", message: "Retained delivery content changed before response" }
                if (!event.queueDeliveryMode || delivery.some((entry) => entry.mode !== event.queueDeliveryMode))
                    return { reason: "identity_mismatch", message: "Retained delivery mode does not match its response" }
            }
        }
    }
    if (event.type === "lifecycle.open" && state.flow.phase !== "idle")
        return { reason: "phase_invalid", message: `Task cannot open from ${state.flow.phase}` }
    if (event.type === "lifecycle.consumed") {
        // Only the block that is running may hand the task over; anything else is a
        // stale or forged handoff that must not end a task still in use.
        if (!event.consumedRef) return { reason: "identity_mismatch", message: "Consumed task has no consumed identity" }
        const block = state.turn.blocks.find((candidate) => candidate.blockId === event.blockId)
        if (state.turn.turnId !== event.turnId || !block)
            return { reason: "identity_mismatch", message: `Consuming block ${event.blockId} is not active` }
        if (block.phase !== "executing" && !handsOffRestoredDialog(state, event, block.phase))
            return { reason: "phase_invalid", message: `Block ${event.blockId} cannot hand off from ${block.phase}` }
        if (state.halt.status === "stopping")
            return { reason: "phase_invalid", message: "Task cannot hand off while it is stopping" }
    }
    return undefined
}

/** Restoration cancels the block whose New Task dialog stays answerable, so approving it may still hand off while nothing else runs. */
function handsOffRestoredDialog(state: TaskState, event: { readonly restoredDialog?: true }, phase: string): boolean {
    return event.restoredDialog === true && phase === "cancelled" && !state.turn.blocks.some((b) => b.phase === "executing")
}

/**
 * How many consecutive answers without a tool call end the automatic run.
 *
 * The continuation exists so a model that replies in prose still reaches its
 * next tool call. A model that never calls one has to stop instead, so the task
 * returns to the user rather than spending an account on an endless loop. The
 * value matches the default `maxConsecutiveMistakes`, which is where the
 * previous runtime stopped the same loop.
 */
const MAX_TEXT_ONLY_TURNS = 3

/** Dialog kind the surface renders as "Task Needs Attention" with Process Anyway. */
const MISTAKE_LIMIT_DIALOG_KIND = "mistake_limit"

/**
 * Consecutive responses without a tool call at which the kernel stops opening
 * rounds on its own and hands the task back to the user.
 */
export function mistakeLimit(state: TaskState): number {
    const configured = state.flow.maxConsecutiveMistakes
    return typeof configured === "number" && Number.isFinite(configured)
        ? Math.max(1, Math.trunc(configured))
        : MAX_TEXT_ONLY_TURNS
}

/** Whether a turn that planned no tool may open the next round on its own. */
function continuesWithoutTools(state: TaskState): boolean {
    return (
        canOpenNextRound(state) &&
        (state.flow.textOnlyTurnStreak ?? 0) < mistakeLimit(state) &&
        (state.flow.consecutiveMistakeCount ?? 0) < mistakeLimit(state)
    )
}

function applyCommandOwnership(state: TaskState, commands: readonly Command[]): TaskState {
    let next = state
    for (const command of commands) {
        if (command.type === "compose.round") {
            const retained = command.queueDelivery
                ? reserveRetainedQueueEntries(next.intake, command.admittedEntryIds, command.queueDelivery)
                : next.intake
            next = {
                ...next,
                flow: {
                    ...next.flow,
                    compose: {
                        commandId: command.commandId,
                        originRevision: command.originRevision,
                        status: "running",
                        admittedEntryIds: command.admittedEntryIds,
                        turnId: command.turnId,
                        ...(command.respondedQueue ? { respondedQueue: command.respondedQueue } : {}),
                    },
                },
                intake: reserveIntakeEntries(retained, command.admittedEntryIds),
            }
        }
        if (command.type === "provider.start") {
            next = {
                ...next,
                flow: {
                    ...next.flow,
                    provider: {
                        commandId: command.commandId,
                        originRevision: command.originRevision,
                        status: "running",
                        turnId: command.turnId,
                    },
                },
            }
        }
        if (command.type === "dialog.prepare" || command.type === "dialog.reveal") {
            next = updateInteraction(next, command.interactionId, (interaction) => ({
                ...interaction,
                [command.type === "dialog.prepare" ? "prepare" : "reveal"]: {
                    commandId: command.commandId,
                    originRevision: command.originRevision,
                    status: "running",
                },
            }))
        }
        if (command.type === "approval.evaluate") {
            next = {
                ...next,
                turn: {
                    ...next.turn,
                    blocks: next.turn.blocks.map((block) =>
                        block.blockId === command.blockId
                            ? {
                                  ...block,
                                  policy: {
                                      commandId: command.commandId,
                                      originRevision: command.originRevision,
                                      status: "running",
                                      interactionId: command.interactionId,
                                      policyRevision: command.policyRevision,
                                  },
                              }
                            : block,
                    ),
                },
            }
        }
    }
    return next
}

/** Every reply continuation can deliver steering, even if there were no tool results. */
function composeAfterReply(
    state: TaskState,
    sequence: number,
    output: Pick<ComposeRoundCommand, "toolTerminals" | "continuation" | "continuationChannel"> = {},
): ComposeRoundCommand {
    const steering = selectRetainedQueueEntryIds(state.intake, "tool_round")
    const base = commandBase(state, sequence)
    return composeRoundCommand(base, {
        ...output,
        admittedEntryIds: [...pendingIntakeEntryIds(state.intake), ...steering],
        ...(steering.length > 0
            ? {
                  queueDelivery: {
                      deliveryId: `queue:tool_round:${base.commandId}`,
                      point: "tool_round",
                      ownerId: base.commandId,
                      generation: state.generation,
                  },
              }
            : {}),
    })
}

/** Retire a settled turn and compose the round that reports every block's outcome. */
function settledTurnCommands(next: TaskState, turnId: string): readonly Command[] {
    return [
        { ...commandBase(next, 0), type: "tool.retire", turnId },
        composeAfterReply(next, 1, toolTerminalManifestPayload(next.turn)),
    ]
}

function deriveCommands(previous: TaskState, next: TaskState, event: TaskEvent): readonly Command[] {
    if (event.type === "user.cancel" || event.type === "user.terminate") {
        // A terminate received during an active halt is an escalation of that same
        // barrier, not a second stop operation with a competing identity.
        if (previous.halt.status === "stopping") return []
        return [
            {
                ...commandBase(next, 0),
                type: "halt.stop",
                haltId: event.haltId,
                participantIds: ALL_HALT_PARTICIPANTS,
                reason: event.type === "user.terminate" ? "terminate" : "cancel",
            },
        ]
    }
    if (event.type === "dialog.resolved" && retriesPreparedRound(previous, event.interactionId)) {
        const compose = previous.flow.compose!
        return [{ ...commandBase(next, 0), type: "provider.start", draftRef: compose.draftRef!, turnId: compose.turnId }]
    }
    if (event.type === "dialog.resolved" && resumesAutomaticResponse(previous, event.interactionId)) {
        return [next.dialog.primary, ...Object.values(next.dialog.approvalsByBlock)].flatMap((interaction, index): Command[] => {
            const deadlineKind = interaction?.acceptedResponse?.deadlineKind
            if (interaction?.acceptedResponse?.origin !== "timeout" || deadlineKind === undefined) return []
            return [
                {
                    ...commandBase(next, index),
                    type: "dialog.deliver_automatic",
                    interactionId: interaction.interactionId,
                    turnId: interaction.turnId,
                    deadlineKind,
                },
            ]
        })
    }
    if (event.type === "approval.requested" || event.type === "dialog.requested" || event.type === "dialog.interrupt_requested") {
        const interaction = findInteraction(next, event.interactionId)
        return interaction ? [{ ...commandBase(next, 0), type: "dialog.prepare", ...dialogCommandInput(interaction) }] : []
    }
    if (event.type === "dialog.prepared") {
        const interaction = findInteraction(next, event.interactionId)
        return interaction?.journalRef && interaction.receiverGeneration !== undefined
            ? [
                  {
                      ...commandBase(next, 0),
                      type: "dialog.reveal",
                      ...dialogCommandInput(interaction),
                      journalRef: interaction.journalRef,
                      receiverGeneration: interaction.receiverGeneration,
                      revealKey:
                          interaction.revealKey ?? `dialog.reveal:${interaction.interactionId}:${interaction.receiverGeneration}`,
                  },
              ]
            : []
    }
    if (event.type === "approval.evaluation_requested") {
        return [
            {
                ...commandBase(next, 0),
                type: "approval.evaluate",
                interactionId: event.interactionId,
                blockId: event.blockId,
                policyRevision: event.policyRevision,
                riskFacts: event.riskFacts,
                attempt: event.attempt,
            },
        ]
    }
    if ((event.type === "approval.evaluated" || event.type === "approval.responded") && event.approved) {
        const before = previous.turn.blocks.find((block) => block.blockId === event.blockId)
        const after = next.turn.blocks.find((block) => block.blockId === event.blockId)
        if (before?.phase !== "ready" && after?.phase === "ready" && next.turn.turnId && after) {
            const selectionRef =
                after.approvalSelectionRef ?? previous.dialog.approvalsByBlock[event.blockId]?.acceptedResponse?.selectionRef
            const block = runnableBlock(after)
            return [
                {
                    ...commandBase(next, 0),
                    type: "tool.run",
                    turnId: next.turn.turnId,
                    mode: next.turn.mode,
                    blocks: [selectionRef ? { ...block, approvalSelectionRef: selectionRef } : block],
                },
            ]
        }
    }
    // Whichever edge settled the turn, a recovery it opened replaces the round
    // that would otherwise report the turn's outcomes; Process Anyway composes it.
    const mistakeLimitDialog = openedMistakeLimit(previous, next, event)
    if (mistakeLimitDialog) {
        return [{ ...commandBase(next, 0), type: "dialog.prepare", ...dialogCommandInput(mistakeLimitDialog) }]
    }
    if (refusalContinuesTurn(previous, next, event) && next.turn.turnId) {
        return settledTurnCommands(next, next.turn.turnId)
    }
    if (
        (event.type === "approval.evaluated" || event.type === "approval.responded") &&
        event.approved === false &&
        !allBlocksTerminal(previous) &&
        allBlocksTerminal(next) &&
        next.turn.turnId
    ) {
        return [{ ...commandBase(next, 0), type: "tool.retire", turnId: next.turn.turnId }]
    }
    if (
        (event.type === "user.submit" || event.type === "background.ready" || event.type === "cotask.received") &&
        previous.flow.phase !== "terminated" &&
        !hasActiveRound(previous)
    ) {
        if (event.type !== "user.submit") {
            if (["idle", "paused", "completed"].includes(previous.flow.phase)) {
                const interaction = next.dialog.primary
                return interaction
                    ? [{ ...commandBase(next, 0), type: "dialog.prepare", ...dialogCommandInput(interaction) }]
                    : []
            }
            // A background arrival never takes the next request from the user or
            // from the turn in progress: an open dialog waits for the user's answer
            // and running tools compose their own continuation, and both of those
            // rounds carry the pending intake with them.
            if (activePrimary(previous) || hasRunningBlocks(previous)) return []
        }
        return [
            composeRoundCommand(commandBase(next, 0), {
                // Anything still waiting rides along with the arrival that opened
                // this round, so an entry that arrived mid-round is not left behind.
                admittedEntryIds: pendingIntakeEntryIds(next.intake),
                ...toolTerminalManifestPayload(next.turn),
            }),
        ]
    }
    if (
        (event.type === "tool.completed" || event.type === "tool.failed" || event.type === "tool.cancelled") &&
        !allBlocksTerminal(previous) &&
        allBlocksTerminal(next) &&
        !hasActiveRound(previous)
    ) {
        const completedTurnId = next.turn.turnId
        return completedTurnId ? settledTurnCommands(next, completedTurnId) : []
    }
    if (event.type === "compose.completed") {
        return [{ ...commandBase(next, 0), type: "provider.start", draftRef: event.draftRef, turnId: event.turnId }]
    }
    if (event.type === "provider.generation_loop") {
        // The task continues on its own, with the corrective input this round adds.
        // It is not a toolless turn: the loop never spends the text-only or mistake
        // budget, so no count of them may gate this continuation. Anything the user
        // queued meanwhile travels with the round, as every other round's input does.
        if (!canOpenNextRound(next)) return []
        return [
            composeAfterReply(next, 0, {
                continuation: "generation_loop",
                continuationChannel: event.channel,
            }),
        ]
    }
    if (event.type === "provider.turn_ready") {
        const commands: Command[] = []
        let sequence = 0
        // A turn that planned no block has nothing that will ever settle it, so
        // the conversation only moves if the kernel opens the next round itself.
        // Without this a plain answer ended the task silently: no tool ran, no
        // interaction was offered, and no further request was ever made.
        if (event.turnPlan.blocks.length === 0) {
            // Anything that arrived while the turn ran is waiting for a round to
            // carry it. That is the user speaking again, not the model continuing
            // itself, so it opens a round regardless of the text-only budget.
            const compose = composeAfterReply(next, 0)
            if (compose.admittedEntryIds.length > 0 && canOpenNextRound(next)) return [compose]
            if (!activePrimary(previous) && next.dialog.primary?.kind === MISTAKE_LIMIT_DIALOG_KIND) {
                return [{ ...commandBase(next, 0), type: "dialog.prepare", ...dialogCommandInput(next.dialog.primary) }]
            }
            return continuesWithoutTools(next) ? [{ ...compose, continuation: "no_tools_used" }] : []
        }
        const readyBlocks = next.turn.blocks.filter((block) => block.phase === "ready")
        if (readyBlocks.length > 0) {
            commands.push({
                ...commandBase(next, sequence++),
                type: "tool.run",
                turnId: event.turnId,
                mode: next.turn.mode,
                blocks: readyBlocks.map(runnableBlock),
            })
        }
        for (const block of event.turnPlan.blocks) {
            if (block.approval.kind === "manual") {
                const interaction = next.dialog.approvalsByBlock[block.blockId]
                if (interaction)
                    commands.push({
                        ...commandBase(next, sequence++),
                        type: "dialog.prepare",
                        ...dialogCommandInput(interaction),
                    })
            }
            if (block.approval.kind === "automatic") {
                commands.push({
                    ...commandBase(next, sequence++),
                    type: "approval.evaluate",
                    interactionId: block.approval.interactionId,
                    blockId: block.blockId,
                    policyRevision: block.approval.policyRevision,
                    riskFacts: block.approval.riskFacts,
                    attempt: block.attempt,
                })
            }
        }
        return commands
    }
    if (event.type === "compaction.requested") {
        return [
            {
                ...commandBase(next, 0),
                type: "compaction.run",
                compactionId: event.compactionId,
                attempt: event.attempt,
                contextRef: event.contextRef,
            },
        ]
    }
    // A `/compact` sent while the task waits for the user opens no round of its
    // own: the materializer runs it beside the work. Its summary is what the task
    // goes on from, so the kernel continues once it lands - without the guidance
    // the user typed, which was for the summary and is never a turn.
    if (event.type === "compaction.completed" && canContinueAfterCompaction(previous, next)) {
        return [composeRoundCommand(commandBase(next, 0), { admittedEntryIds: pendingIntakeEntryIds(next.intake) })]
    }
    if (
        (event.type === "provider.failed" || event.type === "compose.failed") &&
        !activePrimary(previous) &&
        next.dialog.primary
    ) {
        return [{ ...commandBase(next, 0), type: "dialog.prepare", ...dialogCommandInput(next.dialog.primary) }]
    }
    return []
}

function installArrivalWakeup(state: TaskState, event: TaskEvent, nextRevision: number): TaskState {
    if (event.type !== "background.ready" && event.type !== "cotask.received") return state
    if (!["idle", "paused", "completed"].includes(state.flow.phase) || activePrimary(state)) return state
    const interactionId = `arrival:${event.type}:${event.entryId}:${nextRevision}`
    return {
        ...state,
        dialog: {
            ...state.dialog,
            primary: {
                interactionId,
                turnId: state.turn.turnId ?? `arrival:${event.entryId}`,
                kind: "background_wakeup",
                status: "planned",
                createdRevision: nextRevision,
                presentationRef: event.payloadRef,
                actionRules: [{ actionId: "resume", payloadPolicy: "none" }],
                prepareKey: `dialog.prepare:${interactionId}`,
            },
        },
    }
}

/** Refusals and tool outcomes are the edges after which a turn has nothing left to run. */
function settlesTurn(previous: TaskState, next: TaskState, event: TaskEvent): boolean {
    const settlingEvent =
        event.type === "tool.completed" ||
        event.type === "tool.failed" ||
        event.type === "tool.cancelled" ||
        ((event.type === "approval.evaluated" || event.type === "approval.responded") && event.approved === false)
    return settlingEvent && !allBlocksTerminal(previous) && allBlocksTerminal(next)
}

/**
 * The budget this event exhausted, if any.
 *
 * A turn with calls never hands the task back when it is planned: its calls are
 * valid requests, so the budget is judged once every block is terminal. Opening
 * a recovery while blocks were pending left a dialog nobody prepared, which
 * then blocked every later continuation.
 */
function exhaustedMistakeBudget(previous: TaskState, next: TaskState, event: TaskEvent): MistakeLimitReason | undefined {
    const limit = mistakeLimit(next)
    if (event.type === "provider.turn_ready") {
        if (event.turnPlan.blocks.length > 0) return undefined
        if (isPlainTextWarningTurn(event.turnPlan) && (next.flow.consecutiveMistakeCount ?? 0) >= limit) return "rule_violations"
        return (next.flow.textOnlyTurnStreak ?? 0) >= limit ? "no_tool_turns" : undefined
    }
    if (!settlesTurn(previous, next, event)) return undefined
    // Let the last suppressed call publish its paired result before opening recovery.
    if (isAway(next) && (next.flow.textOnlyTurnStreak ?? 0) >= limit) return "no_tool_turns"
    if ((next.flow.consecutiveMistakeCount ?? 0) < limit) return undefined
    return (next.flow.plainTextWarningMistakes ?? 0) > 0 ? "rule_violations" : "tool_mistakes"
}

/**
 * Hand the task back to the user once the model keeps failing the tool protocol.
 *
 * Stopping silently left the task looking finished with nothing to answer, so
 * the limit opens the same recovery the previous runtime offered: the user can
 * add guidance and process anyway, or start over. An entry waiting in intake is
 * the user already speaking, and an interaction the turn already handed to the
 * user is their turn to answer, so neither is replaced by the recovery.
 */
function installMistakeLimit(previous: TaskState, state: TaskState, event: TaskEvent, nextRevision: number): TaskState {
    const reason = exhaustedMistakeBudget(previous, state, event)
    // Every exhausting edge is a turn event; the recovery belongs to that turn.
    const turnId = ("turnId" in event ? event.turnId : undefined) ?? state.turn.turnId
    if (reason === undefined || turnId === undefined) return state
    if (!canOpenNextRound(state) || pendingIntakeEntryIds(state.intake).length > 0) return state
    const interactionId = `mistake-limit:${state.taskId}:${nextRevision}`
    return {
        ...state,
        flow: { ...state.flow, phase: "waiting" },
        dialog: {
            ...state.dialog,
            primary: {
                interactionId,
                turnId,
                kind: MISTAKE_LIMIT_DIALOG_KIND,
                status: "planned",
                createdRevision: nextRevision,
                presentationRef: mistakeLimitPresentation(reason),
                actionRules: [
                    { actionId: "process_anyway", payloadPolicy: "draft" },
                    { actionId: "start_new_task", payloadPolicy: "draft" },
                ],
                prepareKey: `dialog.prepare:${interactionId}`,
            },
        },
    }
}

/**
 * Whether a landed compaction is the one the task continues from.
 *
 * A `/compact` sent while the task waited runs beside it and opens no round, so
 * the summary would otherwise leave the task exactly where it was. Only the run
 * that said so counts: an automatic run keeps its existing behaviour, where the
 * round that needed the room carries the summary. A stop or a failed run hands
 * the task back to the user deliberately, and an active round already owns what
 * happens next.
 */
function canContinueAfterCompaction(previous: TaskState, next: TaskState): boolean {
    // Read `next` on purpose: continuing is decided after the completion the user
    // already answered is retired, and any dialog still open afterwards asks its
    // own question, which the task must not answer over.
    if (previous.flow.compaction?.continuesAfter !== true) return false
    if (previous.flow.phase === "terminated") return false
    // Only a round still in flight owns what happens next. The block that reported
    // the task's result is settled history, not a running block, so it cannot be
    // read as one here.
    if (hasActiveRound(previous)) return false
    // Any dialog left afterwards asks its own question, which the task must not
    // answer over; the completion the user just answered is already retired.
    return !next.dialog.primary
}

/**
 * What still stands between a landed compaction and the task going on.
 *
 * The command runs beside the work, so the conversation it summarized may be
 * waiting on the user through a dialog that decided the earlier turn - the
 * completion offering "Start New Task" above all. That offer described the
 * conversation before the summary, and the user has already answered it by
 * asking to compact and carry on, so it is retired; a stop is the user's own
 * decision and keeps its dialog.
 */
function settleCompactionContinuation(state: TaskState, event: TaskEvent): TaskState {
    if (state.flow.compaction?.continuesAfter !== true) return state
    if (state.halt.status === "stopping") return state
    // A manual `/compact` answers its own review inside the run, so by the time the
    // summary lands the review is already retired and the completion it displaced is
    // what still stands. Nothing else may land this run.
    const landed = event.type === "compaction.completed" && state.flow.compaction?.status === "completed"
    if (!landed) return state
    const remaining = withoutAnsweredCompletion(state.dialog)
    return {
        ...state,
        flow: {
            ...state.flow,
            phase: state.flow.phase === "completed" ? "waiting" : state.flow.phase,
            completionId: state.flow.phase === "completed" ? undefined : state.flow.completionId,
        },
        dialog: remaining,
    }
}

/**
 * Drop the completion the user has just answered with `/compact`.
 *
 * Only a completion stands in the way: every other dialog either waits for an
 * answer that is still the user's, or is the review of this very run. The
 * interrupted one is kept, because a dialog put aside by something else is
 * still waiting for its own answer.
 */
function withoutAnsweredCompletion(dialog: TaskState["dialog"]): TaskState["dialog"] {
    if (dialog.primary?.kind !== "completion") return dialog
    return { ...dialog, primary: dialog.interrupted, interrupted: undefined }
}

/** The mistake-limit recovery this settling event opened, which must be prepared before anything else. */
function openedMistakeLimit(previous: TaskState, next: TaskState, event: TaskEvent): DialogInteraction | undefined {
    if (!settlesTurn(previous, next, event) || activePrimary(previous)) return undefined
    return next.dialog.primary?.kind === MISTAKE_LIMIT_DIALOG_KIND ? next.dialog.primary : undefined
}

/** A durable compaction commit wins a halt race only for the exact active run. */
function isCommittedCompactionCompletionDuringHalt(state: TaskState, event: TaskEvent): boolean {
    const compaction = state.flow.compaction
    return (
        state.halt.status === "stopping" &&
        event.type === "compaction.completed" &&
        event.completionCommitted === true &&
        compaction?.status === "running" &&
        compaction.compactionId === event.compactionId &&
        compaction.attempt === event.attempt
    )
}

export function transition(state: TaskState, event: TaskEvent, awayTimeoutMs?: number): TransitionResult {
    if (event.generation !== state.generation && !isCommittedCompactionCompletionDuringHalt(state, event))
        return reject(state, "generation_mismatch", `Event generation ${event.generation} does not match ${state.generation}`)
    if (state.flow.phase === "terminated" && event.type !== "lifecycle.open")
        return reject(state, "phase_invalid", "Terminated tasks reject new events")
    if (event.type === "away.deadline_due") {
        const interaction = dueAwayInteraction(state, event)
        if (!interaction) return reject(state, "identity_mismatch", "Away deadline is no longer eligible")
        const next = acceptAwayDeadline({ ...state, revision: state.revision + 1 }, interaction)
        return {
            kind: "accepted",
            state: next,
            commands: [
                {
                    ...commandBase(next, 0),
                    type: "dialog.deliver_automatic",
                    interactionId: interaction.interactionId,
                    turnId: interaction.turnId,
                    deadlineKind: interaction.deadline.kind,
                },
            ],
        }
    }
    const invalid = validateEvent(state, event) ?? validateTransitionDraftEvent(state, event)
    if (invalid) return reject(state, invalid.reason, invalid.message)

    const nextRevision = state.revision + 1
    const flow = reduceFlow(state.flow, event, { awayActive: isAway(state) })
    const turn = reduceTurn(state.turn, event)
    const dialog = reduceDialog(state.dialog, event, nextRevision)
    const intake = reduceIntake(state.intake, event, {
        admittedEntryIds: state.flow.compose?.admittedEntryIds,
        journalWatermark: state.journalWatermark,
        acceptedRevision: nextRevision,
    })
    const halt = reduceHalt(state.halt, event)
    let next: TaskState = {
        ...state,
        revision: nextRevision,
        generation: event.type === "user.cancel" || event.type === "user.terminate" ? state.generation + 1 : state.generation,
        flow: flow.state,
        turn: turn.state,
        dialog: dialog.state,
        intake: intake.state,
        halt: halt.state,
        journalWatermark:
            event.type === "provider.turn_ready"
                ? maxWatermark(state.journalWatermark, event.journalWatermark)
                : event.type === "dialog.prepared" && event.journalWatermark
                  ? maxWatermark(state.journalWatermark, event.journalWatermark)
                  : event.type === "input_queue.delivery_reconciled" && event.journalWatermark
                    ? maxWatermark(state.journalWatermark, event.journalWatermark)
                    : state.journalWatermark,
    }
    next = installArrivalWakeup(next, event, nextRevision)
    next = installMistakeLimit(state, next, event, nextRevision)
    if (halt.state.status === "stopping" && halt.state.pending.length === 0) {
        next = {
            ...next,
            flow: {
                ...next.flow,
                phase: halt.state.target,
                forcedClosedParticipants:
                    halt.state.forcedClosed && halt.state.forcedClosed.length > 0 ? halt.state.forcedClosed : undefined,
                compose:
                    next.flow.compose?.status === "running" ? { ...next.flow.compose, status: "cancelled" } : next.flow.compose,
                provider:
                    next.flow.provider?.status === "running"
                        ? { ...next.flow.provider, status: "cancelled" }
                        : next.flow.provider,
                compaction: expireAbandonedCompaction(next.flow.compaction, "compaction_cancelled"),
            },
            // Read against the compaction as it was before expiry above.
            dialog: withoutAbandonedReview(next.dialog, next.flow.compaction),
            turn: {
                ...next.turn,
                blocks: next.turn.blocks.map((block) =>
                    block.policy?.status === "running"
                        ? { ...block, policy: { ...block.policy, status: "cancelled" as const } }
                        : block,
                ),
            },
            halt: { status: "idle", generation: halt.state.generation },
        }
        if (halt.state.target === "terminated") next = settleTerminatedTurn(next, nextRevision)
    }
    if (event.type === "lifecycle.consumed") {
        // The successor owns the conversation now, so no question is left for the
        // user here; hydrating the consumed form clears the dialog the same way.
        next = { ...next, dialog: { approvalsByBlock: {} } }
    }
    if (event.type === "approval.responded") {
        // The accepted selection outlives the answered dialog: keep it on the block
        // so a restore can still launch the exact configuration the user approved.
        const selectionRef = event.approved
            ? state.dialog.approvalsByBlock[event.blockId]?.acceptedResponse?.selectionRef
            : undefined
        next = {
            ...next,
            turn: selectionRef
                ? {
                      ...next.turn,
                      blocks: next.turn.blocks.map((block) =>
                          block.blockId === event.blockId && block.phase === "ready" && !block.approvalSelectionRef
                              ? { ...block, approvalSelectionRef: selectionRef }
                              : block,
                      ),
                  }
                : next.turn,
            dialog: {
                ...next.dialog,
                approvalsByBlock: Object.fromEntries(
                    Object.entries(next.dialog.approvalsByBlock).filter(([blockId]) =>
                        next.turn.blocks.some((block) => block.blockId === blockId && block.phase === "awaiting_approval"),
                    ),
                ),
            },
        }
    }
    // A refusal ends the round once nothing is left to run, whichever authority
    // issued it. The policy refuses for the same reason a human does — the call
    // is not permitted — so the flow must be released identically. Releasing only
    // on the human event left a policy-refused turn with every block terminal and
    // the flow still active: no command was ever derived again, and the task
    // simply stopped with no error and no interaction to answer.
    // A human refusal that settles a turn the kernel can continue is not a
    // release: the next round carries the refusal to the model instead.
    if (
        (event.type === "approval.responded" || event.type === "approval.evaluated") &&
        !event.approved &&
        allBlocksTerminal(next) &&
        !refusalContinuesTurn(state, next, event)
    ) {
        next = { ...next, flow: { phase: "waiting" } }
    }
    if (event.type === "dialog.resolved" && resumesAutomaticResponse(state, event.interactionId)) {
        next = { ...next, flow: { ...next.flow, phase: "waiting" } }
    }
    if (event.type === "dialog.resolved" && retriesPreparedRound(state, event.interactionId)) {
        next = { ...next, flow: { ...next.flow, phase: "running", error: undefined } }
    }
    next = reduceRoundMaterial(state, reduceAway(reduceTransitionDraft(next, event), event, awayTimeoutMs), event)
    next = settleCompactionContinuation(next, event)
    const commands = [
        ...flow.commands,
        ...turn.commands,
        ...dialog.commands,
        ...intake.commands,
        ...halt.commands,
        ...deriveCommands(state, next, event).map(
            (command): Command =>
                command.type === "compose.round" && next.flow.pendingQueueResponse
                    ? { ...command, respondedQueue: next.flow.pendingQueueResponse }
                    : command,
        ),
    ]
    if (
        event.now !== undefined &&
        commands.some((command) => command.type === "compose.round") &&
        (next.flow.workStartedAt === undefined || state.flow.phase === "completed" || state.flow.replyAdmission === "user_turn")
    ) {
        next = { ...next, flow: { ...next.flow, workStartedAt: event.now } }
    }
    next = applyCommandOwnership(next, commands)
    return { kind: "accepted", state: next, commands }
}

export function diagnostic(code: string, message: string): Diagnostic {
    return { code, message }
}
