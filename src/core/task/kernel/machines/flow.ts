import type { Command, CompactionFlowState, ComposeRoundCommand, FlowState, ProviderTurnPlan, TaskEvent } from "../types"

export interface FlowReduction {
    readonly state: FlowState
    readonly commands: readonly Command[]
}

type ComposeRoundPayload = Omit<ComposeRoundCommand, "commandId" | "originRevision" | "generation" | "type" | "turnId">

/** Every compose command opens one replay-stable business turn. */
export function composeRoundCommand(
    base: Pick<ComposeRoundCommand, "commandId" | "originRevision" | "generation">,
    payload: ComposeRoundPayload,
): ComposeRoundCommand {
    return { ...base, type: "compose.round", turnId: `turn:${base.commandId}`, ...payload }
}

/**
 * Retire a compaction whose executor can no longer report back.
 *
 * A halt advances the generation and a restart replaces the process, so the
 * run's own terminal event is refused or never sent. Left `running`, the slot
 * refused every later request as a duplicate and the task could never compact
 * again. Expired, not failed: nothing went wrong with the summary, the run was
 * simply abandoned, and nothing it produced was landed.
 */
export function expireAbandonedCompaction(
    compaction: CompactionFlowState | undefined,
    message: string,
): CompactionFlowState | undefined {
    if (compaction?.status !== "scheduled" && compaction?.status !== "running") return compaction
    return { ...compaction, status: "expired", message }
}

/**
 * The tool handlers' share of the effective mistake count.
 *
 * Snapshots written before the count was split only hold the combined total,
 * which was the tool handlers' count alone; reading it back keeps a restored
 * task from silently forgetting the mistakes it had already made.
 */
function toolMistakesOf(state: FlowState): number {
    return state.toolMistakeCount ?? Math.max(0, (state.consecutiveMistakeCount ?? 0) - (state.plainTextWarningMistakes ?? 0))
}

/**
 * Whether a settled turn spends the plain-text warning budget.
 *
 * Only a reply with no tool call at all is a warning: prose beside a call is an
 * ordinary reply. The block check also ignores a mixed-turn classification a
 * development build may have journaled before mixed replies were allowed.
 */
export function isPlainTextWarningTurn(turnPlan: ProviderTurnPlan): boolean {
    return turnPlan.plainTextWarning === "text_only" && turnPlan.blocks.length === 0
}

export function reduceFlow(
    state: FlowState,
    event: TaskEvent,
    { awayActive = false }: { readonly awayActive?: boolean } = {},
): FlowReduction {
    switch (event.type) {
        case "lifecycle.open":
            return { state: state.phase === "idle" ? { ...state, phase: "initializing" } : state, commands: [] }
        case "user.submit":
            // A submission is what ends a pause. Leaving the phase at `paused` let
            // the round it opens start and then be refused at `compose.completed`,
            // so answering Resume produced no reply at all.
            // It also ends any text-only streak: the user spoke, so whatever bound
            // the previous streak no longer applies to the round they just opened.
            // Submitting also spends a recovery reply admission.
            return {
                state:
                    state.phase === "paused"
                        ? {
                              ...state,
                              phase: "initializing",
                              textOnlyTurnStreak: 0,
                              plainTextWarningCount: 0,
                              plainTextWarningMistakes: 0,
                              toolMistakeCount: 0,
                              consecutiveMistakeCount: 0,
                              replyAdmission: undefined,
                          }
                        : {
                              ...state,
                              textOnlyTurnStreak: 0,
                              plainTextWarningCount: 0,
                              plainTextWarningMistakes: 0,
                              toolMistakeCount: 0,
                              consecutiveMistakeCount: 0,
                              replyAdmission: undefined,
                          },
                commands: [],
            }
        case "provider.turn_ready": {
            const warning = isPlainTextWarningTurn(event.turnPlan)
            const warningCount = warning ? (state.plainTextWarningCount ?? 0) + 1 : (state.plainTextWarningCount ?? 0)
            const promoted = warning && (awayActive || warningCount >= 5)
            // Away hand-backs produce automatic feedback, not progress. Count the round once,
            // including empty and text-only replies, so alternating them cannot reset the limit.
            const withoutWork = awayActive
                ? event.turnPlan.blocks.every((block) => block.disposition === "away_feedback_only")
                : event.turnPlan.blocks.length === 0 && !warning
            const warningMistakes = (state.plainTextWarningMistakes ?? 0) + (promoted ? 1 : 0)
            const toolMistakes = toolMistakesOf(state)
            return {
                state: {
                    ...state,
                    phase: "running",
                    error: undefined,
                    replyAdmission: undefined,
                    textOnlyTurnStreak: withoutWork ? (state.textOnlyTurnStreak ?? 0) + 1 : 0,
                    plainTextWarningCount: warning ? (promoted ? 0 : warningCount) : state.plainTextWarningCount,
                    plainTextWarningMistakes: warningMistakes,
                    toolMistakeCount: toolMistakes,
                    consecutiveMistakeCount: toolMistakes + warningMistakes,
                    provider: state.provider && {
                        ...state.provider,
                        status: "completed",
                        turnId: event.turnId,
                        finalPayloadRef: event.finalPayloadRef,
                        journalWatermark: event.journalWatermark,
                    },
                },
                commands: [],
            }
        }
        case "tool.completion_presented":
            // A completion is terminal as soon as its result has been staged for
            // presentation. Keeping the flow `running` made history recovery and the
            // Webview treat an already-finished task as resumable/streaming while the
            // completion dialog waited for Start New Task or feedback.
            return {
                state: { ...state, phase: "completed", completionId: event.blockId },
                commands: [],
            }
        case "tool.completed":
        case "tool.failed":
        case "tool.cancelled": {
            const toolMistakes = event.mistakeCount ?? toolMistakesOf(state)
            // A persisted tool result can be terminal yet failed. The executor
            // supplies that semantic fact; absent stays success-compatible for
            // restored events written before the field existed.
            const successful = event.type === "tool.completed" && event.successful !== false
            const warningMistakes = successful ? 0 : (state.plainTextWarningMistakes ?? 0)
            return {
                state: {
                    ...state,
                    toolMistakeCount: toolMistakes,
                    plainTextWarningCount: successful ? 0 : state.plainTextWarningCount,
                    plainTextWarningMistakes: warningMistakes,
                    consecutiveMistakeCount: toolMistakes + warningMistakes,
                    ...(event.mistakeLimit === undefined ? {} : { maxConsecutiveMistakes: event.mistakeLimit }),
                },
                commands: [],
            }
        }
        case "provider.generation_loop":
            // Not an error the user answers, and not a mistake: the runtime stopped a
            // reply that added nothing and the task continues on its own. Only the
            // observable count moves, so this can never spend the mistake budget.
            return {
                state: {
                    ...state,
                    phase: "running",
                    error: undefined,
                    replyAdmission: undefined,
                    generationLoopCount: (state.generationLoopCount ?? 0) + 1,
                    lastGenerationLoopAt: event.journalWatermark,
                    provider: state.provider && {
                        ...state.provider,
                        status: "completed",
                        turnId: event.turnId,
                        journalWatermark: event.journalWatermark,
                    },
                },
                commands: [],
            }
        case "provider.failed":
            return {
                state: {
                    ...state,
                    phase: "error",
                    error: event.message,
                    replyAdmission: undefined,
                    provider: state.provider && { ...state.provider, status: "failed" },
                },
                commands: [],
            }
        case "dialog.responded": {
            const resumed =
                state.phase === "completed" && event.actionId === "reply"
                    ? { ...state, phase: "running" as const, completionId: undefined }
                    : state
            return {
                state:
                    event.queueDeliveryId && event.queueDeliveryEntries && event.queueDeliveryMode
                        ? {
                              ...resumed,
                              pendingQueueResponse: {
                                  deliveryId: event.queueDeliveryId,
                                  entries: event.queueDeliveryEntries,
                                  mode: event.queueDeliveryMode,
                              },
                          }
                        : resumed,
                commands: [],
            }
        }
        case "compose.completed":
            return {
                state: {
                    ...state,
                    pendingQueueResponse: state.compose?.respondedQueue ? undefined : state.pendingQueueResponse,
                    compose: state.compose && {
                        ...state.compose,
                        status: "completed",
                        draftRef: event.draftRef,
                        ...(event.queueJournalReceipt === undefined ? {} : { queueJournalReceipt: event.queueJournalReceipt }),
                    },
                },
                commands: [],
            }
        case "compose.failed":
            return {
                state: {
                    ...state,
                    phase: "error",
                    error: event.message,
                    compose: state.compose && { ...state.compose, status: "failed" },
                },
                commands: [],
            }
        case "compose.withdrawn":
            // Waiting, not error: nothing failed that a retry could fix, and the
            // user decides what the task does next, so the composer takes a reply.
            return {
                state: {
                    ...state,
                    phase: "waiting",
                    replyAdmission: "user_turn",
                    compose: state.compose && { ...state.compose, status: "cancelled" },
                },
                commands: [],
            }
        case "approval.failed":
        case "dialog.failed":
            return { state: { ...state, phase: "error", error: event.message }, commands: [] }
        case "dialog.dismissed":
            // Dismissing the failure that stopped the round hands the task back to
            // the user with one ordinary reply, as dev's `profile_recovery` input:
            // without it the composer stays closed because no dialog owns it.
            return {
                state:
                    state.phase === "error"
                        ? { ...state, phase: "waiting", error: undefined, replyAdmission: "profile_recovery" }
                        : state,
                commands: [],
            }
        case "compaction.requested":
            return {
                state: {
                    ...state,
                    compaction: {
                        compactionId: event.compactionId,
                        attempt: event.attempt,
                        contextRef: event.contextRef,
                        status: "scheduled",
                        ...(event.continuesAfter ? { continuesAfter: true } : {}),
                    },
                },
                commands: [],
            }
        case "compaction.started":
            return {
                state: { ...state, compaction: state.compaction && { ...state.compaction, status: "running" } },
                commands: [],
            }
        case "compaction.completed":
            return {
                state: {
                    ...state,
                    compaction: state.compaction && { ...state.compaction, status: "completed", resultRef: event.resultRef },
                },
                commands: [],
            }
        case "compaction.failed":
            return {
                state: {
                    ...state,
                    compaction: state.compaction && { ...state.compaction, status: "failed", message: event.message },
                },
                commands: [],
            }
        case "compaction.expired":
            return {
                state: {
                    ...state,
                    compaction: state.compaction && { ...state.compaction, status: "expired", message: event.message },
                },
                commands: [],
            }
        case "lifecycle.close":
            return { state: { ...state, phase: "completed", completionId: state.completionId }, commands: [] }
        case "lifecycle.consumed":
            // Terminal on purpose: every later event is refused, so the block's own
            // completion cannot open another round for a conversation the
            // successor now owns. Hydration renders this form inert.
            return {
                state: { ...state, phase: "terminated", terminalReason: "consumed", consumedRef: event.consumedRef },
                commands: [],
            }
        default:
            return { state, commands: [] }
    }
}
