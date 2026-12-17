export type TaskId = string
export type TurnId = string
/** The two independently detected output channels of one generation. */
export type GenerationLoopChannel = "text" | "reasoning"
export type BlockId = string
export type InteractionId = string
export type AttemptId = string
export type HaltId = string
export type EntryId = string
export type CommandId = string

/** Position of one journal entry; `seq` increases by one per committed entry. */
export interface JournalWatermark {
    readonly seq: number
}

export type ProviderTurnApproval =
    | { readonly kind: "none"; readonly awayCommand?: true }
    | {
          readonly kind: "manual"
          readonly interactionId: InteractionId
          readonly presentationRef: string
          /** Planned by the canonical workspace classifier, never by command text inspection. */
          readonly externalCommand?: true
          /** Surface ask that renders this approval; opaque to the kernel and carried as-is. */
          readonly presentationAsk?: string
          /** Chat row the call drew while it streamed; opaque to the kernel and carried as-is. */
          readonly presentationRow?: number
          /** Directory a command approval runs in; opaque to the kernel, carried as-is. */
          readonly presentationWorkingDirectory?: string
          readonly actionRules: readonly DialogActionRule[]
      }
    | {
          readonly kind: "automatic"
          readonly interactionId: InteractionId
          readonly policyRevision: number
          readonly riskFacts: Readonly<Record<string, string | number | boolean>>
      }

export interface ProviderTurnBlockPlan {
    readonly blockId: BlockId
    readonly disposition?: "away_feedback_only"
    readonly attempt: AttemptId
    readonly index: number
    readonly lanes: readonly string[]
    readonly turnEnding: boolean
    readonly invocationRef: string
    readonly approval: ProviderTurnApproval
}

/** Plain text without any tool call; prose beside a call is an ordinary reply. */
export type ProviderPlainTextWarningKind = "text_only"

/** What exhausted the consecutive-mistake budget; selects how the recovery explains it. */
export type MistakeLimitReason = "rule_violations" | "no_tool_turns" | "tool_mistakes"

export interface ProviderTurnPlan {
    readonly mode: "serial" | "parallel"
    readonly blocks: readonly ProviderTurnBlockPlan[]
    /** Durable classification shared by runtime budgeting and telemetry. */
    readonly plainTextWarning?: ProviderPlainTextWarningKind
}

export type FlowPhase = "idle" | "initializing" | "running" | "waiting" | "paused" | "completed" | "error" | "terminated"
export type BlockPhase =
    | "pending"
    | "awaiting_approval"
    | "ready"
    | "executing"
    | "completed"
    | "failed"
    | "rejected"
    | "skipped"
    | "cancelled"
export type ParticipantId =
    | "provider"
    | "tool"
    | "dialog"
    | "compose"
    | "compaction"
    | "policy"
    | "background"
    | "cotask"
    | "spawn"

export interface CommandFlowState {
    readonly commandId: CommandId
    readonly originRevision: number
    readonly status: "running" | "completed" | "failed" | "cancelled"
}

export interface ComposeFlowState extends CommandFlowState {
    readonly admittedEntryIds: readonly EntryId[]
    readonly turnId?: TurnId
    readonly respondedQueue?: QueuedInputResponse
    /** Atomic journal handoff for the retained tool-round batch. */
    readonly queueJournalReceipt?: QueueJournalReceipt
    readonly materialPlan?: RoundMaterialPlan
    readonly draftRef?: string
}

export interface ProviderFlowState extends CommandFlowState {
    readonly turnId?: TurnId
    readonly finalPayloadRef?: string
    readonly journalWatermark?: JournalWatermark
}

export interface CompactionFlowState {
    readonly compactionId: string
    readonly attempt: AttemptId
    readonly contextRef: string
    readonly status: "scheduled" | "running" | "completed" | "failed" | "expired"
    readonly resultRef?: string
    readonly message?: string
    /**
     * The task goes on with the summary instead of waiting for the user.
     *
     * A `/compact` sent on its own while the task waits runs beside it and opens
     * no round of its own, so nothing would carry the task past the summary. The
     * command that asked for this run says the summary is what to continue from;
     * the guidance the user typed belongs to that summary and is never a turn.
     */
    readonly continuesAfter?: boolean
}

export interface PolicyEvaluationState extends CommandFlowState {
    readonly interactionId: InteractionId
    readonly policyRevision: number
}

export interface FlowState {
    readonly phase: FlowPhase
    /** Wall-clock start of the current stretch of work, shared by all its provider rounds. */
    readonly workStartedAt?: number
    readonly error?: string
    /**
     * One ordinary reply the user may send while no dialog owns the composer:
     * after a dismissed provider failure (`profile_recovery`, as dev's
     * `ordinaryInput`), or after a round that ended with nothing to send, such
     * as a bare `/compact` (`user_turn`). Any other waiting state keeps the
     * composer closed; the next submission or turn spends the permission.
     */
    readonly replyAdmission?: "profile_recovery" | "user_turn"
    readonly completionId?: string
    readonly terminalReason?: "consumed"
    readonly consumedRef?: string
    /** Halt participants that termination explicitly abandoned before they acknowledged quiescence. */
    readonly forcedClosedParticipants?: readonly ParticipantId[]
    readonly compose?: ComposeFlowState
    readonly provider?: ProviderFlowState
    readonly compaction?: CompactionFlowState
    /**
     * Consecutive turns without a usable tool. Away also counts turns containing
     * only automatic hand-back feedback; those still settle before recovery.
     */
    readonly textOnlyTurnStreak?: number
    /** Plain-text warnings since the last successful tool completion. */
    readonly plainTextWarningCount?: number
    /** Mistakes promoted from each complete group of five plain-text warnings. */
    readonly plainTextWarningMistakes?: number
    /** Current tool-handler contribution to the effective mistake count. */
    readonly toolMistakeCount?: number
    /** Effective consecutive mistake count projected from provider and tool contributions. */
    readonly consecutiveMistakeCount?: number
    /** Live user-configured ceiling captured with the latest reported tool outcome. */
    readonly maxConsecutiveMistakes?: number
    /** Admission metadata of a retained batch already accepted as tool feedback. */
    readonly pendingQueueResponse?: QueuedInputResponse
    /**
     * How many replies the runtime stopped for repeating themselves.
     *
     * Observability only: it is never a mistake, so it never spends the
     * mistake budget or pauses the task the user asked to continue.
     */
    readonly generationLoopCount?: number
    /** Journal position of the newest stopped reply, so a resumed task can tell it happened. */
    readonly lastGenerationLoopAt?: JournalWatermark
}

export interface KernelBlock {
    readonly blockId: BlockId
    readonly disposition?: "away_feedback_only"
    readonly index: number
    readonly phase: BlockPhase
    readonly attempt: AttemptId
    readonly lanes: readonly string[]
    readonly turnEnding: boolean
    readonly invocationRef: string
    readonly approvalFeedbackRef?: string
    /** The user, not the approval policy, refused this block. */
    readonly deniedByUser?: boolean
    readonly approvalTimedOut?: true
    readonly policy?: PolicyEvaluationState
    /**
     * A turn-ending completion whose result is already on screen.
     *
     * Recorded before the result row is shown, so a terminate that lands while
     * the completion is still being committed can leave the task finished
     * instead of interrupted.
     */
    readonly presentedCompletion?: PresentedCompletion
}

export interface PresentedCompletion {
    readonly presentationRef: string
    readonly actionRules: readonly DialogActionRule[]
}

export type ToolTerminalPhase = Extract<BlockPhase, "completed" | "failed" | "rejected" | "skipped" | "cancelled">

export interface ToolTerminalManifestEntry {
    readonly blockId: BlockId
    readonly phase: ToolTerminalPhase
    readonly invocationRef: string
    readonly approvalFeedbackRef?: string
    /** The user refused the block, so its result is the tool's own denial wording. */
    readonly deniedByUser?: boolean
    readonly approvalTimedOut?: true
}

export interface ToolTerminalManifest {
    readonly turnId: TurnId
    readonly blocks: readonly ToolTerminalManifestEntry[]
}

export interface TurnSlice {
    readonly turnId?: TurnId
    readonly mode: "serial" | "parallel"
    readonly blocks: readonly KernelBlock[]
    readonly manualApprovalBlockIds: readonly BlockId[]
    readonly automaticApprovalBlockIds: readonly BlockId[]
    readonly executingBlockIds: readonly BlockId[]
}

export type DialogPayloadPolicy = "none" | "draft" | "selection" | "draft_and_selection"

export interface DialogActionRule {
    readonly actionId: string
    readonly payloadPolicy: DialogPayloadPolicy
}

export interface QueuePayloadIdentity {
    readonly entryId: EntryId
    readonly payloadRef: string
}

export interface QueuedInputResponse {
    readonly deliveryId: string
    readonly mode: "queued" | "steering"
    readonly entries: readonly QueuePayloadIdentity[]
}

export interface QueueJournalReceipt {
    readonly deliveryId: string
    readonly entries: readonly QueuePayloadIdentity[]
    readonly journalWatermark: JournalWatermark
}

export interface QueueSettlementEvidence {
    readonly deliveryId: string
    readonly outcome: "released" | "consumed"
    readonly journalWatermark?: JournalWatermark
}

export interface DialogAcceptedResponse {
    readonly origin?: "user" | "timeout"
    readonly deadlineKind?: InteractionDeadline["kind"]
    readonly actionId: string
    readonly stateRevision: number
    readonly receiverGeneration: number
    readonly draftRef?: string
    readonly selectionRef?: string
    readonly roundFeedbackRef?: string
    readonly retryPreparedRound?: true
    readonly queuedInput?: QueuedInputResponse
}

export interface DialogInteraction {
    readonly interactionId: InteractionId
    readonly turnId: TurnId
    readonly kind: string
    readonly status: "planned" | "prepared" | "awaiting" | "resolving" | "failed"
    readonly createdRevision: number
    readonly presentationRef: string
    /** Surface ask that renders this dialog when it differs from the kind's default. */
    readonly presentationAsk?: string
    /** Chat row the dialog takes over, when its call already drew one. */
    readonly presentationRow?: number
    /** Directory a command approval runs in; carried without inspection. */
    readonly presentationWorkingDirectory?: string
    readonly actionRules: readonly DialogActionRule[]
    readonly journalRef?: string
    readonly journalWatermark?: JournalWatermark
    readonly receiverGeneration?: number
    readonly prepareKey?: string
    readonly revealKey?: string
    readonly blockId?: BlockId
    readonly acceptedResponse?: DialogAcceptedResponse
    readonly deadline?: InteractionDeadline
    readonly prepare?: CommandFlowState
    readonly reveal?: CommandFlowState
    readonly failure?: { readonly stage: "prepare" | "reveal"; readonly message: string }
    /**
     * The compaction that completed while this dialog waited for the user. The
     * choices it offered were made against the history that summary replaced.
     */
    readonly outlivedCompactionId?: string
}

export interface DialogSlice {
    readonly primary?: DialogInteraction
    readonly approvalsByBlock: Readonly<Record<BlockId, DialogInteraction>>
    readonly interrupted?: DialogInteraction
}

export type InputQueueDeliveryPoint = "turn_end" | "tool_round"

export interface InputQueueDeliveryReservation {
    readonly deliveryId: string
    readonly point: InputQueueDeliveryPoint
    readonly ownerId: string
    readonly generation: number
}

export interface IntakeEntry {
    readonly entryId: EntryId
    readonly payloadRef: string
    readonly source: "user" | "background" | "cotask"
    readonly mode: "queued" | "steering"
    readonly sequence: number
    /** Present only for user-retained queue entries; direct submissions omit it. */
    readonly queue?: {
        readonly editing: boolean
        /** User hold survives reopening; snapshots predating this field are eligible. */
        readonly paused?: boolean
        /** Durable owner of a delivery that has not yet settled. */
        readonly delivery?: InputQueueDeliveryReservation
    }
    readonly acceptedRevision?: number
    readonly userControl?: UserControl
    readonly state: "accepted" | "reserved" | "included" | "consumed" | "released" | "uncertain"
    readonly journalWatermark?: JournalWatermark
}

export interface IntakeSlice {
    readonly queued: readonly IntakeEntry[]
    readonly background: readonly IntakeEntry[]
    readonly coTask: readonly IntakeEntry[]
}

/** Durable proof that the input queue an earlier version kept in `snapshot.json` was imported. */
export interface SnapshotQueueImportMarker {
    readonly sourceFingerprint: string
    readonly importedEntryCount: number
    readonly skippedDeliveringCount: number
    readonly skippedInvalidCount: number
}

export type HaltSlice =
    | { readonly status: "idle"; readonly generation: number }
    | {
          readonly status: "stopping"
          readonly generation: number
          readonly haltId: HaltId
          readonly target: "paused" | "terminated"
          readonly pending: readonly ParticipantId[]
          readonly halted: readonly ParticipantId[]
          readonly failed: readonly ParticipantId[]
          readonly timedOut: readonly ParticipantId[]
          readonly forcedClosed?: readonly ParticipantId[]
      }

/**
 * A draft the user switched Mode or Profile with while a dialog awaited their reply.
 *
 * The switch delivers it only once the target handler is in place, which may
 * take a compaction; recording it keeps the draft across a reload in between.
 * It lives exactly as long as the dialog it answers stays open.
 */
export interface TransitionDraftFact {
    readonly draftId: string
    /** A `transition_draft` payload; a missing payload reads as no draft. */
    readonly payloadRef: string
    readonly interactionId: InteractionId
}

/** Trusted control intent emitted by input admission, never inferred from raw text here. */
export interface UserControl {
    readonly kind: "enter_away" | "user_returned"
}

export interface AwayConfigurationFact {
    readonly enabled: boolean
    readonly automatic: boolean
    readonly modeRevocation: number
    readonly automaticRevocation: number
}

export interface AwayMode {
    readonly source: "command" | "ask_timeout"
    readonly modeRevocation: number
    readonly enteredRevision: number
}

export interface AwaySlice {
    readonly configuration: AwayConfigurationFact
    readonly mode?: AwayMode
}

export interface InteractionDeadline {
    readonly kind: "ask" | "command_approval" | "external_command"
    readonly deadlineAt: number
    readonly modeRevocation: number
    readonly automaticRevocation: number
}

export interface RoundNotice {
    readonly id: string
    readonly kind: "away_exited"
    readonly revision: number
    readonly reason: "stopped" | "user_returned" | "configuration_revoked"
}

export interface RoundMaterialInput {
    readonly id?: string
    readonly payloadRef: string
    readonly revision: number
    readonly source: "intake" | "approval" | "dialog"
    readonly entryId?: EntryId
}

export interface RoundMaterialState {
    readonly notices: readonly RoundNotice[]
    readonly feedback: readonly RoundMaterialInput[]
}

export interface RoundMaterialPlan {
    readonly id: string
    readonly frozenRevision: number
    readonly notices: readonly RoundNotice[]
    readonly inputs: readonly RoundMaterialInput[]
    readonly activeAway?: AwayMode
}

export interface RoundMaterialReceipt {
    readonly planId: string
    readonly noticeIds: readonly string[]
    readonly feedbackIds: readonly string[]
}

export interface PreparedRoundFact {
    readonly draftRef: string
    readonly plan: RoundMaterialPlan
    readonly journalThrough: JournalWatermark
    readonly queueJournalReceipt?: QueueJournalReceipt
}

export type AwayEvent =
    | (EventBase & { readonly type: "away.configured"; readonly configuration: AwayConfigurationFact })
    | (EventBase & { readonly type: "away.stopped" })
    | (EventBase & {
          readonly type: "away.deadline_due"
          readonly interactionId: InteractionId
          readonly turnId: TurnId
          readonly receiverGeneration: number
          readonly deadlineAt: number
          readonly now: number
      })

export interface TaskState {
    readonly taskId: TaskId
    readonly revision: number
    readonly generation: number
    readonly flow: FlowState
    readonly turn: TurnSlice
    readonly dialog: DialogSlice
    readonly intake: IntakeSlice
    readonly snapshotQueueImport?: SnapshotQueueImportMarker
    readonly halt: HaltSlice
    readonly journalWatermark?: JournalWatermark
    readonly transitionDraft?: TransitionDraftFact
    readonly away?: AwaySlice
    readonly roundMaterial?: RoundMaterialState
}

interface EventBase {
    /** Supplied by the runtime boundary; the kernel never obtains time itself. */
    readonly now?: number
    readonly generation: number
    readonly attempt?: AttemptId
}

export type UserEvent =
    | (EventBase & {
          readonly type: "user.submit"
          readonly userControl?: UserControl
          readonly entryId: EntryId
          readonly payloadRef: string
          readonly mode?: "queued" | "steering"
          readonly sequence?: number
      })
    | (EventBase & { readonly type: "user.cancel"; readonly haltId: HaltId })
    | (EventBase & { readonly type: "user.terminate"; readonly haltId: HaltId })

export type InputQueueEvent =
    | (EventBase & {
          readonly type: "input_queue.enqueued"
          readonly userControl?: UserControl
          readonly entryId: EntryId
          readonly payloadRef: string
          /**
           * The mode the entry is admitted in. Absent on events journaled before
           * steering could be chosen at enqueue, which were all queued.
           */
          readonly mode?: "queued" | "steering"
      })
    | (EventBase & { readonly type: "input_queue.mode_toggled"; readonly entryId: EntryId })
    | (EventBase & { readonly type: "input_queue.pause_set"; readonly entryId: EntryId; readonly paused: boolean })
    | (EventBase & { readonly type: "input_queue.reordered"; readonly entryId: EntryId; readonly targetIndex: number })
    | (EventBase & { readonly type: "input_queue.edit_started"; readonly entryId: EntryId })
    | (EventBase & {
          readonly type: "input_queue.edit_committed"
          readonly userControl?: UserControl
          readonly entryId: EntryId
          readonly payloadRef: string
      })
    | (EventBase & { readonly type: "input_queue.edit_cancelled"; readonly entryId: EntryId })
    | (EventBase & { readonly type: "input_queue.removed"; readonly entryId: EntryId })
    | (EventBase & {
          readonly type: "input_queue.delivery_reserved"
          readonly deliveryId: string
          readonly point: InputQueueDeliveryPoint
          readonly ownerId: string
      })
    | (EventBase & {
          readonly type: "input_queue.delivery_accepted"
          readonly deliveryId: string
          readonly commandId: CommandId
          readonly originRevision: number
      })
    | (EventBase & { readonly type: "input_queue.delivery_released"; readonly deliveryId: string })
    | (EventBase & {
          readonly type: "input_queue.delivery_reconciled"
          readonly deliveryId: string
          readonly outcome: "released" | "consumed"
          readonly journalWatermark?: JournalWatermark
      })
interface CommandFeedbackEvent extends EventBase {
    readonly commandId: CommandId
    readonly originRevision: number
}

export type ProviderEvent =
    | (CommandFeedbackEvent & {
          readonly type: "provider.turn_ready"
          readonly turnId: TurnId
          readonly finalPayloadRef: string
          readonly journalWatermark: JournalWatermark
          readonly turnPlan: ProviderTurnPlan
      })
    | (CommandFeedbackEvent & {
          readonly type: "provider.failed"
          readonly turnId?: TurnId
          readonly message: string
          /** The failure as the chat's error box renders it: the provider's own description, else the failure itself. */
          readonly presentation?: string
          /**
           * How the user recovers. `profile_change` means sending the same request
           * again cannot succeed until the Profile changes (its credentials were
           * rejected), so the failure offers no Retry. Absent means Retry may help.
           */
          readonly recovery?: ProviderFailureRecovery
      })
    | ProviderGenerationLoopEvent
/**
 * The provider stopped one reply because it kept repeating one unit.
 *
 * It is not a failure the user can retry: the reply never became a turn, so the
 * kernel opens the next round with a corrective input instead. Cancellation and
 * rewind still outrank it, and the fact is durable and idempotent by
 * `incidentId`, so a restart settles the same incident once.
 */
export type ProviderGenerationLoopEvent = CommandFeedbackEvent & {
    readonly type: "provider.generation_loop"
    readonly turnId: TurnId
    readonly journalWatermark: JournalWatermark
    readonly incidentId: string
    readonly channel: GenerationLoopChannel
}
/** See `provider.failed`'s `recovery`. */
export type ProviderFailureRecovery = "profile_change"
export type ToolEvent =
    | (EventBase & {
          readonly type: "tool.started" | "tool.completed" | "tool.failed" | "tool.cancelled"
          readonly turnId: TurnId
          readonly blockId: BlockId
          readonly message?: string
          /** Whether a completed tool produced a successful model-facing result. */
          readonly successful?: boolean
          readonly mistakeCount?: number
          readonly mistakeLimit?: number
      })
    | (EventBase & {
          readonly type: "tool.completion_presented"
          readonly turnId: TurnId
          readonly blockId: BlockId
          readonly presentationRef: string
          readonly actionRules: readonly DialogActionRule[]
      })
interface DialogRequestEvent extends EventBase {
    readonly interactionId: InteractionId
    readonly externalCommand?: true
    readonly turnId: TurnId
    readonly kind: string
    readonly presentationRef: string
    readonly actionRules: readonly DialogActionRule[]
    readonly blockId?: BlockId
}

export type DialogEvent =
    | (DialogRequestEvent & { readonly type: "dialog.requested" | "dialog.interrupt_requested" })
    | (CommandFeedbackEvent & {
          readonly type: "dialog.prepared"
          readonly interactionId: InteractionId
          readonly journalRef: string
          readonly journalWatermark?: JournalWatermark
          readonly receiverGeneration: number
      })
    | (CommandFeedbackEvent & { readonly type: "dialog.presented"; readonly interactionId: InteractionId })
    | (CommandFeedbackEvent & {
          readonly type: "dialog.failed"
          readonly interactionId: InteractionId
          readonly stage: "prepare" | "reveal"
          readonly message: string
      })
    | (EventBase & {
          readonly type: "dialog.responded"
          readonly userControl?: UserControl
          readonly roundFeedbackRef?: string
          readonly retryPreparedRound?: true
          readonly taskId: TaskId
          readonly turnId: TurnId
          readonly interactionId: InteractionId
          readonly stateRevision: number
          readonly receiverGeneration: number
          readonly actionId: string
          readonly draftRef?: string
          readonly selectionRef?: string
          /** Atomically consumes a retained queue delivery with this accepted response. */
          readonly queueDeliveryId?: string
          readonly queueDeliveryEntries?: readonly QueuePayloadIdentity[]
          readonly queueDeliveryMode?: "queued" | "steering"
      })
    | (EventBase & { readonly type: "dialog.reopened"; readonly interactionId: InteractionId })
    | (EventBase & { readonly type: "dialog.resolved"; readonly interactionId: InteractionId })
    | (EventBase & { readonly type: "dialog.dismissed"; readonly interactionId: InteractionId })
export type BackgroundEvent = EventBase & {
    readonly type: "background.ready"
    readonly entryId: EntryId
    readonly payloadRef: string
    readonly sequence?: number
}
export type ComposeEvent =
    | (CommandFeedbackEvent & { readonly type: "compose.freeze_requested" })
    | (CommandFeedbackEvent & PreparedRoundFact & { readonly type: "compose.prepared_restored" })
    | (CommandFeedbackEvent & { readonly type: "compose.prepared_retired" })
    | (CommandFeedbackEvent & {
          readonly type: "compose.completed"
          readonly materialReceipt?: RoundMaterialReceipt
          readonly draftRef: string
          readonly turnId?: TurnId
          readonly queueJournalReceipt?: QueueJournalReceipt
      })
    | (CommandFeedbackEvent & {
          readonly type: "compose.failed"
          readonly message: string
          /** The failure as the chat's error box should render it, when the failing domain described it. */
          readonly presentation?: string
          readonly turnId?: TurnId
          readonly queueDisposition?: "released" | "uncertain"
      })
    /**
     * The round was given up before any request was drafted.
     *
     * A lifecycle command the round had to carry out first - a `/compact` the
     * user placed - did not complete, so there is nothing the user still wants
     * sent. Unlike a failure it is not an error to retry: the command's own
     * domain already told the user, and the task simply waits for them.
     */
    | (CommandFeedbackEvent & {
          readonly type: "compose.withdrawn"
          readonly reason: string
          readonly turnId?: TurnId
          readonly queueDisposition?: "released" | "uncertain"
          /**
           * The round's inputs held nothing but lifecycle commands, which ran:
           * they are consumed, not released, so they stop taking intake capacity.
           */
          readonly carriedOut?: boolean
      })
export type CompactionEvent =
    | (EventBase & {
          readonly type: "compaction.requested"
          readonly compactionId: string
          readonly attempt: AttemptId
          readonly contextRef: string
          /** The task goes on from this summary instead of waiting for the user. */
          readonly continuesAfter?: boolean
      })
    | (EventBase & {
          readonly type: "compaction.started"
          readonly compactionId: string
          readonly attempt: AttemptId
      })
    | (EventBase & {
          readonly type: "compaction.completed"
          readonly compactionId: string
          readonly attempt: AttemptId
          readonly resultRef: string
          /** The durable completed presentation won before a concurrent halt. */
          readonly completionCommitted?: boolean
      })
    | (EventBase & {
          readonly type: "compaction.failed" | "compaction.expired"
          readonly compactionId: string
          readonly attempt: AttemptId
          readonly message: string
      })
export type ApprovalEvent =
    | (EventBase & {
          readonly type: "approval.requested"
          readonly turnId: TurnId
          readonly blockId: BlockId
          readonly interactionId: InteractionId
          readonly kind: string
          readonly presentationRef: string
          readonly actionRules: readonly DialogActionRule[]
      })
    | (EventBase & {
          readonly type: "approval.evaluation_requested"
          readonly turnId: TurnId
          readonly blockId: BlockId
          readonly interactionId: InteractionId
          readonly policyRevision: number
          readonly riskFacts: Readonly<Record<string, string | number | boolean>>
          readonly attempt: AttemptId
      })
    | (EventBase & {
          readonly type: "approval.responded"
          readonly turnId: TurnId
          readonly blockId: BlockId
          readonly interactionId: InteractionId
          readonly approved: boolean
          readonly origin?: "timeout"
          readonly feedbackRef?: string
      })
    | (CommandFeedbackEvent & {
          readonly type: "approval.evaluated" | "approval.failed"
          readonly interactionId: InteractionId
          readonly blockId: BlockId
          readonly policyRevision: number
          readonly attempt: AttemptId
          readonly approved?: boolean
          readonly message?: string
      })
export type CoTaskEvent = EventBase & {
    readonly type: "cotask.received"
    readonly entryId: EntryId
    readonly payloadRef: string
    readonly sequence?: number
}
export type TransitionDraftEvent = EventBase & {
    readonly type: "transition_draft.recorded"
    readonly draftId: string
    readonly payloadRef: string
    readonly interactionId: InteractionId
}
export type HaltEvent = EventBase & {
    readonly type: "halt.halted" | "halt.failed"
    readonly haltId: HaltId
    readonly participantId: ParticipantId
}
export type LifecycleEvent =
    | (EventBase & { readonly type: "lifecycle.open" | "lifecycle.close" })
    | (EventBase & {
          readonly type: "lifecycle.halt_timeout"
          readonly haltId: HaltId
          readonly participantId?: ParticipantId
          readonly message?: string
      })
    /**
     * The task handed its work to a successor task.
     *
     * Submitted by the block that created the successor while it is still
     * running, so the turn is closed before its completion could open another
     * round: the source must not keep talking to the model once the successor
     * owns the conversation. `consumedRef` names the handoff so a reopened
     * source can say which one consumed it.
     */
    | (EventBase & {
          readonly type: "lifecycle.consumed"
          readonly turnId: TurnId
          readonly blockId: BlockId
          readonly consumedRef: string
          /**
           * The consuming block answers a dialog restored after its process ended.
           *
           * Hydration cancels every block that was executing, so a block whose
           * dialog stays answerable after a restart is already settled. Only this
           * marker lets a settled block consume the source, and only while nothing
           * else executes; the block keeps its settled phase. A live consume from
           * a cancelled block stays refused.
           */
          readonly restoredDialog?: true
      })

export type TaskEvent =
    | AwayEvent
    | UserEvent
    | InputQueueEvent
    | ProviderEvent
    | ToolEvent
    | DialogEvent
    | BackgroundEvent
    | ComposeEvent
    | CompactionEvent
    | ApprovalEvent
    | CoTaskEvent
    | HaltEvent
    | LifecycleEvent
    | TransitionDraftEvent

interface CommandBase {
    readonly commandId: CommandId
    readonly originRevision: number
    readonly generation: number
}

export type DialogAutomaticResponseCommand = CommandBase & {
    readonly type: "dialog.deliver_automatic"
    readonly interactionId: InteractionId
    readonly turnId: TurnId
    readonly deadlineKind: InteractionDeadline["kind"]
}

export type ProviderStartCommand = CommandBase & {
    readonly type: "provider.start"
    readonly draftRef: string
    readonly turnId?: TurnId
}
export interface ToolRunBlock {
    readonly blockId: BlockId
    readonly attempt: AttemptId
    readonly index: number
    readonly lanes: readonly string[]
    readonly turnEnding: boolean
    readonly invocationRef: string
}
export type ToolRunCommand = CommandBase & {
    readonly type: "tool.run"
    readonly turnId: TurnId
    readonly mode: "serial" | "parallel"
    readonly blocks: readonly ToolRunBlock[]
}
export type ToolRetireCommand = CommandBase & {
    readonly type: "tool.retire"
    readonly turnId: TurnId
}
interface DialogCommandInput {
    readonly interactionId: InteractionId
    readonly turnId: TurnId
    readonly kind: string
    readonly presentationRef: string
    readonly presentationAsk?: string
    readonly presentationRow?: number
    /** Directory a command approval runs in; opaque to the kernel, carried as-is. */
    readonly presentationWorkingDirectory?: string
    readonly actionRules: readonly DialogActionRule[]
    readonly blockId?: BlockId
    readonly prepareKey: string
}
export type DialogCommand =
    | (CommandBase & DialogCommandInput & { readonly type: "dialog.prepare" })
    | (CommandBase &
          DialogCommandInput & {
              readonly type: "dialog.reveal"
              readonly journalRef: string
              readonly receiverGeneration: number
              readonly revealKey: string
          })
/**
 * Why a round was opened without the user submitting anything.
 *
 * `generation_loop` is the runtime resuming the original task after it stopped
 * a reply that kept repeating itself; the round carries the corrective input.
 */
export type TurnContinuationReason = "no_tools_used" | "generation_loop"

export type ComposeRoundCommand = CommandBase & {
    readonly type: "compose.round"
    readonly turnId?: TurnId
    readonly admittedEntryIds: readonly EntryId[]
    readonly toolTerminals?: ToolTerminalManifest
    /** Retained steering batch carried by this round, when one was selected. */
    readonly queueDelivery?: InputQueueDeliveryReservation
    /** Original admission metadata of feedback paired with a turn-ending result. */
    readonly respondedQueue?: QueuedInputResponse
    /** Present when the kernel continued the conversation on its own. */
    readonly continuation?: TurnContinuationReason
    /** Which channel repeated, when the continuation corrects a stopped generation. */
    readonly continuationChannel?: GenerationLoopChannel
}
export type CompactionRunCommand = CommandBase & {
    readonly type: "compaction.run"
    readonly compactionId: string
    readonly attempt: AttemptId
    readonly contextRef: string
}
export type ApprovalEvaluateCommand = CommandBase & {
    readonly type: "approval.evaluate"
    readonly interactionId: InteractionId
    readonly blockId: BlockId
    readonly policyRevision: number
    readonly riskFacts: Readonly<Record<string, string | number | boolean>>
    readonly attempt: AttemptId
}
export type HaltStopCommand = CommandBase & {
    readonly type: "halt.stop"
    readonly haltId: HaltId
    readonly participantIds: readonly ParticipantId[]
    readonly reason: "cancel" | "terminate" | "close"
}
export type Command =
    | ProviderStartCommand
    | ToolRunCommand
    | ToolRetireCommand
    | DialogCommand
    | DialogAutomaticResponseCommand
    | ComposeRoundCommand
    | CompactionRunCommand
    | ApprovalEvaluateCommand
    | HaltStopCommand

export type RejectReason =
    | "generation_mismatch"
    | "phase_invalid"
    | "identity_mismatch"
    | "duplicate"
    | "stale_attempt"
    | "capacity_exceeded"
    | "unknown_event"
export interface Diagnostic {
    readonly code: string
    readonly message: string
}
export type TransitionResult =
    | { readonly kind: "accepted"; readonly state: TaskState; readonly commands: readonly Command[] }
    | { readonly kind: "rejected"; readonly state: TaskState; readonly reason: RejectReason; readonly diagnostic: Diagnostic }

export interface HydrateInput {
    readonly taskId: TaskId
    readonly snapshot?: TaskState
    readonly journalTail: JournalWatermark
    readonly openReason: "resume" | "crash_recovery" | "checkpoint_restore" | "new"
    /**
     * Payloads the snapshot requires that the payload store cannot provide; see
     * `requiredPayloadRefs`. A snapshot missing any of them cannot continue, so
     * the task is rebuilt from the journal instead.
     */
    readonly unavailablePayloads?: ReadonlySet<string>
    /** Journal facts reconciled under the task lock before the pure hydrate step. */
    readonly queueSettlements?: readonly QueueSettlementEvidence[]
    /**
     * Journal position of the newest stopped reply, when the shell found one that
     * the snapshot never recorded. A stop that committed before the kernel saw it
     * is durable in the journal but absent from the in-flight state, so the
     * resumed task would otherwise owe the model no account of it.
     */
    readonly lastGenerationLoopAt?: JournalWatermark
    /**
     * Awaiting interactions whose durable anchor row did not survive (missing,
     * partial, or duplicated). The shell reads the rows; hydrate only re-reveals.
     */
    readonly unanchoredInteractionIds?: ReadonlySet<string>
}
export type HydrateForm = "interrupted" | "completed" | "error" | "consumed" | "new"

/** Opening an existing task always yields a usable state; see `hydrate`. */
export interface HydrateResult {
    readonly kind: "ready"
    readonly form: HydrateForm
    /**
     * Whether the snapshot was missing or unusable and the state was rebuilt
     * from the journal. Commands stored with a discarded snapshot describe a
     * state that no longer exists and must not be replayed.
     */
    readonly rebuilt: boolean
    readonly state: TaskState
    readonly initialCommands: readonly Command[]
    readonly diagnostics: readonly Diagnostic[]
}

export function createInitialTaskState(taskId: TaskId): TaskState {
    return {
        taskId,
        revision: 0,
        generation: 0,
        flow: { phase: "idle" },
        turn: { mode: "serial", blocks: [], manualApprovalBlockIds: [], automaticApprovalBlockIds: [], executingBlockIds: [] },
        dialog: { approvalsByBlock: {} },
        intake: { queued: [], background: [], coTask: [] },
        halt: { status: "idle", generation: 0 },
        journalWatermark: { seq: 0 },
    }
}
