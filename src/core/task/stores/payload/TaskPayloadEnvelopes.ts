import type { ApiStopReason } from "@core/api/transform/stream"
import type { UserInputControl } from "@shared/away"
import type { AdmittedInputPart } from "@shared/input-semantics/admitted-parts"
import type { SemanticInputDocument } from "@shared/input-semantics/document"
import type { ClineAssistantContent, ClineStorageMessage, ClineUserAttachedDocumentBlock } from "@shared/messages/content"
import type { ClineMessageModelInfo } from "@shared/messages/metrics"
import type { RoundContext } from "../../environment/RoundContext"
import type { ExplicitInstructionDeclaration, ExplicitInstructionFailureCode } from "../../explicit-instructions/types"
import type {
    GenerationLoopChannel,
    JournalWatermark,
    ProviderTurnApproval,
    ProviderTurnPlan,
    QueueJournalReceipt,
    RoundMaterialPlan,
    RoundMaterialReceipt,
    ToolTerminalPhase,
    TurnContinuationReason,
} from "../../kernel"

/**
 * A lifecycle command the user placed, carried with the input that named it.
 *
 * It travels with the accepted input rather than being handed to its owner at
 * admission, so a submission the kernel refuses - or a round a stop releases -
 * never carries it out, and a restart finds it where the input left it.
 */
export interface LifecycleCommand {
    readonly commandId: string
    /** Content addressed to the command itself, never sent to the model as prose. */
    readonly premessage: string
}

export interface UserInputEnvelope {
    readonly kind: "user_input"
    /** Written by trusted admission alongside the ordered body and resources. */
    readonly userControl?: UserInputControl
    /** A retained batch whose bodies are ordered separately by its material plan. */
    readonly roundMaterialOwned?: true
    /** What the user sees: the raw submission text, used for the chat row and history. */
    readonly text?: string
    readonly images?: readonly string[]
    readonly files?: readonly string[]
    readonly activeQuote?: string
    readonly context?: string
    /** The submitted structure, kept so a later stage addresses nodes by identity. */
    readonly semanticInput?: SemanticInputDocument
    /** The admitted ordered projection sent to the provider, when admission ran. */
    readonly admittedText?: string
    /**
     * The admitted projection with each resource kept where the user placed it.
     *
     * Written only when the submission carries resources, which text cannot
     * represent; the provider then builds content from these parts and reads the
     * exact bytes admission verified. `admittedText` stays the text-only view
     * for consumers that render text.
     */
    readonly admittedParts?: readonly AdmittedInputPart[]
    /** Tools the user authorized by naming a command. */
    readonly authorizedTools?: readonly string[]
    /** Declarations the provider request registers before an authorized tool may run. */
    readonly explicitInstructions?: readonly ExplicitInstructionDeclaration[]
    /** The lifecycle command this input carries out before the round that admits it. */
    readonly lifecycle?: LifecycleCommand
    /**
     * Marks the submission that opened the task. The model receives it as the
     * `<task>`; every later input, and any payload written without this mark,
     * arrives as a `<user_message>`.
     */
    readonly opensTask?: boolean
}

export interface DialogDraftEnvelope {
    readonly kind: "dialog_draft"
    /** Trusted first admission, retained across response delivery and restart. */
    readonly admittedInputRef?: string
    readonly roundMaterialOwned?: true
    readonly text: string
    readonly images: readonly string[]
    readonly files: readonly string[]
    /**
     * The structure this reply was composed as, when the client submitted one.
     *
     * Persisted with the draft so a recovered interaction keeps the structure the
     * user confirmed instead of re-deriving commands and mentions from `text`.
     */
    readonly semanticInput?: SemanticInputDocument
    /**
     * The draft with each verified resource where the user placed it.
     *
     * Written instead of flat attachments when the draft carries resources, so
     * the journal never holds image data or local paths as their authority. A
     * draft without it is legacy and keeps its flat `images` and `files`.
     */
    readonly admittedParts?: readonly AdmittedInputPart[]
}

/**
 * The composer draft a Mode or Profile switch carries to an awaiting dialog.
 *
 * Stored as the composer sent it, so a reload during the switch gives the user
 * back the same draft: the document keeps confirmed commands, mentions and
 * resource references, and the flat lists hold only attachments a draft
 * without resource nodes carried. It is never part of the conversation.
 */
export interface TransitionDraftEnvelope {
    readonly kind: "transition_draft"
    readonly text: string
    readonly images: readonly string[]
    readonly files: readonly string[]
    readonly semanticInput?: SemanticInputDocument
}

export interface DialogSelectionEnvelope {
    readonly kind: "dialog_selection"
    readonly values: readonly string[]
}

export interface DialogPresentationEnvelope {
    readonly kind: "dialog_presentation"
    readonly presentationKind: string
    readonly body: string
    readonly existingTs?: number
    readonly completionId?: string
}

export interface ProviderDraftEnvelope {
    readonly kind: "provider_draft"
    /** The directory reported to the model for this draft, not a session preference. */
    readonly workingDirectory?: string
    readonly admittedEntryIds: readonly string[]
    readonly inputPayloadRefs: readonly string[]
    /**
     * The journal position the round's conversation was composed through.
     *
     * The journal only appends, so the projection through this position never
     * changes: a retried or recovered request replays the same messages, and the
     * draft stays the same size however long the conversation grows.
     */
    readonly journalThrough?: JournalWatermark
    readonly turnId?: string
    readonly workStartedAt?: number
    /** Present when the kernel opened this round instead of the user; see TurnContinuationEnvelope. */
    readonly continuation?: TurnContinuationReason
    /** Which channel repeated, when this round corrects a stopped generation. */
    readonly continuationChannel?: GenerationLoopChannel
    readonly materialPlan?: RoundMaterialPlan
    readonly materialReceipt?: RoundMaterialReceipt
}

export interface RoundMaterialInputEnvelope {
    readonly kind: "round_material_input"
    readonly planId: string
    readonly materialId: string
    readonly inputRef: string
}

export interface RoundNoticeEnvelope {
    readonly kind: "round_notice" | "round_active_away"
    readonly planId: string
    readonly text: string
}

/** Journal checkpoint commits the draft contents and the exact position they describe. */
export interface RoundPreparedEnvelope {
    readonly kind: "round_prepared"
    readonly composeCommandId: string
    readonly draft: Omit<ProviderDraftEnvelope, "journalThrough">
    readonly queueJournalReceipt?: QueueJournalReceipt
}

/**
 * Why a round the user did not ask for was opened.
 *
 * Kept as its own kind so replay can tell this system prompt from user-authored
 * input, and so a continued round states its reason in the conversation rather
 * than silently repeating the previous request.
 */
export interface TurnContinuationEnvelope {
    readonly kind: "turn_continuation"
    readonly reason: TurnContinuationReason
    readonly text: string
    /** Which channel repeated, when the reason is a corrected generation loop. */
    readonly channel?: GenerationLoopChannel
}

/**
 * Results of work that finished while the model was busy elsewhere.
 *
 * A background command or subagent completes on its own schedule, so the only
 * way the model learns the outcome is a round that carries it. Kept as its own
 * kind because it is reported once: replay must show it where it was delivered
 * rather than re-deriving it from whatever the background state looks like now.
 */
export interface BackgroundResultsEnvelope {
    readonly kind: "background_results"
    readonly text: string
}

/** A least-authority message copied between two live task payload stores. */
export interface CoTaskMessageEnvelope {
    readonly kind: "cotask_message"
    readonly text: string
    readonly source: {
        readonly taskId: string
        readonly taskIncarnationId: string
        readonly principalId: string
        readonly deliveryId: string
    }
}

export interface ProviderPartialEnvelope {
    readonly kind: "provider_partial"
    readonly text: string
}

/**
 * A reply the user stopped before it finished.
 *
 * Its reasoning and prose stay in the conversation, closed by an interruption
 * notice, so the next request continues from what the model already said
 * instead of silently losing it. It plans no turn: a call the model was still
 * writing never ran.
 */
export interface ProviderInterruptedEnvelope {
    readonly kind: "provider_interrupted"
    readonly content: readonly ClineAssistantContent[]
}

/**
 * A reply the runtime stopped because it kept repeating one unit.
 *
 * Only what already happened is kept: hosted calls the provider ran, the
 * reasoning it signed, and the usage it charged are facts the next request must
 * still see. The repeated prose is not replayed — it added nothing, and putting
 * it back in the conversation would invite the same reply again.
 */
export interface ProviderGenerationLoopEnvelope {
    readonly kind: "provider_generation_loop"
    /** Idempotent incident identity of the stop, so a restart settles it once. */
    readonly incidentId: string
    readonly channel: GenerationLoopChannel
    readonly content: readonly ClineAssistantContent[]
}

/**
 * How a reply ended, as the provider reported it.
 *
 * Kept with the reply because a reply that ran out of output budget or was
 * filtered can look exactly like one that simply chose not to call a tool;
 * only the provider's own account tells them apart. Absent fields were not reported.
 */
export interface ProviderTurnEnding {
    readonly stopReason?: ApiStopReason
    /** Output tokens the provider counted for the reply, reasoning included. */
    readonly outputTokens?: number
}

export interface ProviderFinalEnvelope {
    readonly kind: "provider_final"
    readonly text?: string
    readonly content?: readonly ClineAssistantContent[]
    /** Absent for replies written before it was recorded and for providers that report neither field. */
    readonly ending?: ProviderTurnEnding
    /**
     * The model that wrote this reply.
     *
     * A request to a different model projects this turn as foreign history, so
     * the producer must survive a restart with the reply. Absent for replies
     * written before it was recorded; those are treated as the target's own.
     */
    readonly modelInfo?: ClineMessageModelInfo
    readonly turnPlan: ProviderTurnPlan
}

export interface ProviderBlockOutput {
    readonly blockId: string
    readonly disposition?: "away_feedback_only"
    readonly attempt: string
    readonly index: number
    readonly lanes: readonly string[]
    readonly turnEnding: boolean
    readonly invocation: ToolInvocationEnvelope
    readonly approval: ProviderTurnApproval
}

export interface ToolInvocationEnvelope {
    readonly kind: "tool_invocation"
    /** A refused call can only replay its failure, even if a later request grants the same tool. */
    readonly explicitRefusal?: ExplicitInstructionFailureCode
    /** Approval base; never part of provider arguments or assistant history. */
    readonly todoRevision?: number
    readonly todoSelectionRequired?: true
    readonly workingDirectory?: string
    readonly disposition?: "away_feedback_only"
    /** The original admission grant; execution must not retain a workspace grant after Away stops. */
    readonly awayCommandApproval?: "manual" | "workspace"
    readonly toolName: string
    readonly input: Readonly<Record<string, unknown>>
    readonly functionId: string
    readonly dlineTid: string
    readonly presentationId: number
    readonly isNativeToolCall: boolean
    readonly signature?: string
    /**
     * Set when the provider boundary kept this call out of the recorded
     * conversation as a tool call, so its result must return as prose rather
     * than pair with a call id the provider never issued. Absent means paired.
     */
    readonly resultReplay?: "text"
}

export interface ToolResultEnvelope {
    readonly kind: "tool_result"
    readonly blockId: string
    readonly content: string
    readonly failed?: boolean
    /**
     * PDFs the user attached to this call's answer, one `attached_document`
     * payload each. A tool result carries only text and images, so the request
     * places them after the result instead of inside it.
     */
    readonly documentPayloadRefs?: readonly string[]
    /**
     * See {@link ToolTerminalManifestEnvelope.feedbackInputRefs}. A result the
     * answer to a restored tool dialog recorded is journaled on its own, so it
     * carries the admitted reply here; a live result carries the ref until a
     * manifest pairs it.
     */
    readonly feedbackInputRefs?: readonly string[]
}

/** One PDF the user attached, stored once and referenced by the result it belongs to. */
export interface AttachedDocumentEnvelope {
    readonly kind: "attached_document"
    readonly document: ClineUserAttachedDocumentBlock
}

export interface ToolTerminalManifestEnvelope {
    readonly kind: "tool_terminal_manifest"
    readonly turnId: string
    readonly results: readonly {
        readonly blockId: string
        readonly phase: ToolTerminalPhase
        readonly content: string
        readonly failed?: boolean
        readonly feedbackRef?: string
        /** Carried over from the raw result this entry replaces. */
        readonly documentPayloadRefs?: readonly string[]
    }[]
    /** Raw result and approval-feedback payloads replaced by this ordered projection. */
    readonly supersededPayloadRefs: readonly string[]
    /**
     * Admitted `user_input` payloads that answered a call of this turn. Their
     * model text already rides in the results above, so they are read only
     * for admission metadata (explicit-instruction authority, lifecycle) and
     * never rendered a second time. Absent on manifests written before
     * answers carried admission, which simply grant nothing later.
     */
    readonly feedbackInputRefs?: readonly string[]
}

/**
 * Who asked for a compaction, which decides whether the user reviews it.
 *
 * A summary the user asked for is shown before it replaces anything, because
 * it is their conversation being condensed on their word; an automatic or
 * transition summary lands on its own, since nobody is waiting to confirm it.
 */
export type CompactionTrigger = "automatic" | "manual" | "transition"

/**
 * What replaces the span: a summary the model writes, or a fixed notice.
 *
 * Truncation is the user's last resort once automatic compaction failed: it
 * drops the span without asking the provider that just failed to summarize it.
 */
export type CompactionMode = "summarize" | "force_truncate"

export interface CompactionContextEnvelope {
    readonly kind: "compaction_context"
    /** Absent in contexts written before modes were recorded; treated as summarize. */
    readonly mode?: CompactionMode
    /** Journal span the request summarizes; landing replaces exactly this span. */
    readonly span?: { readonly from: JournalWatermark; readonly to: JournalWatermark }
    /** The user's reply the span ends on, which landing replays after the summary instead of condensing. */
    readonly continuation?: CompactionContinuation
    /** Replies inside the span that a summary covering only the oldest turns may have to land on. */
    readonly replies?: readonly CompactionReplyBoundary[]
    /** Absent in contexts written before triggers were recorded; treated as automatic. */
    readonly trigger?: CompactionTrigger
    readonly context: unknown
}

export interface CompactionResultEnvelope {
    readonly kind: "compaction_result"
    readonly result: unknown
}

/**
 * The summary that now stands for a condensed span of the conversation.
 *
 * Kept as its own kind because the span it replaced is still in the journal:
 * only this entry explains why those messages stopped reaching the provider,
 * so a replay shows the compaction where it happened instead of inferring it.
 */
export interface CompactionSummaryEnvelope {
    readonly kind: "compaction_summary"
    readonly compactionId: string
    readonly text: string
    /**
     * User input the condensed span carried that the model has not answered.
     *
     * A reply written into a tool result belongs to the protected continuation
     * (WS-010 §2), yet the result must stay paired with its call, so both are
     * condensed and replayed verbatim after the summary.
     */
    readonly continuation?: CompactionContinuation
}

/** A condensed reply, replayed verbatim after the summary. */
export interface CompactionContinuation {
    /** The user-authored part of the reply. */
    readonly text: string
    readonly images?: readonly string[]
    readonly files?: readonly string[]
    /**
     * The call the reply answers through the reply itself, as the provider saw them.
     *
     * Recorded only for a reply the model has not answered yet: replaying the
     * exchange keeps it the result of its call, as dev keeps the call a pending
     * result answers. A reply the model already went on from, and summaries
     * landed before the exchange was recorded, replay `text` as ordinary input.
     */
    readonly exchange?: readonly ClineStorageMessage[]
}

/**
 * A user's reply inside a condensed span, located by the call it answers.
 *
 * A summary that stops right after that call would land without the call's
 * result, which then answers nothing. Landing takes the reply as well and
 * replays it after the summary, as it does for the reply a whole span ends on.
 */
export interface CompactionReplyBoundary {
    /** Journal position of the call the reply answers. */
    readonly callSeq: number
    /** Journal position of the reply itself. */
    readonly replySeq: number
    readonly continuation: CompactionContinuation
}

/**
 * Dynamic environment snapshot composed for one provider round.
 *
 * Kept as its own kind so the conversation replay can tell an environment
 * block from user-authored input, and so the latest snapshot can be treated
 * as transient context when measuring the window.
 */
export interface EnvironmentDetailsEnvelope extends RoundContext {
    readonly kind: "environment_details"
}

/**
 * A message imported from `api_conversation_history.jsonl`, carried in as stored.
 *
 * Tasks from before the journal kept their conversation only in that file.
 * Each message is replayed verbatim, because no runtime payload can
 * reconstruct what an earlier version sent.
 */
export interface ApiHistoryMessageEnvelope {
    readonly kind: "api_history_message"
    readonly message: ClineStorageMessage
}

/**
 * Legacy, read-only: no current code writes this kind. A successor task now
 * opens through `initTask` with the handoff `<task>` and `<context>` as its
 * first request, so an envelope only exists in journals written by earlier
 * versions. Only `context` is replayed; any other stored property is ignored.
 */
export interface TaskHandoffEnvelope {
    readonly kind: "task_handoff"
    readonly context: string
}
