import { flushPendingTaskSettingsRequests } from "@components/settings/utils/settingsHandlers"
import type { InputSemanticCatalog } from "@shared/input-semantics/catalog"
import type { SemanticInputDocument } from "@shared/input-semantics/document"
import React, { useRef } from "react"
import ChatTextArea from "@/components/chat/ChatTextArea"
import type { ComposerSubmitKind } from "@/components/chat/input/composer-action/composer-action"
import { InputQueuePanel, type InputQueuePanelEntry, type InputQueuePanelMode } from "@/components/chat/input/InputQueuePanel"
import type { ComposerSendDraft } from "@/components/chat/input/semantic-composer/send-draft"
import type { InputQueueDraft } from "@/components/chat/input/useInputQueue"
import { type QueueMutationResult, useQueueSubmission } from "@/components/chat/input/useQueueSubmission"
import QuotedMessagePreview from "@/components/chat/QuotedMessagePreview"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import type { AcceptedInteractionSettlement, InteractionDraft } from "@/task-interaction/types"
import { ChatState, MessageHandlers, ScrollBehavior } from "../../types/chatTypes"
import { resolveSendDisposition } from "./submit-or-enqueue"

interface InputSectionProps {
    queueOwner?: string
    chatState: ChatState
    messageHandlers: MessageHandlers
    scrollBehavior: ScrollBehavior
    placeholderText: string
    shouldDisableFilesAndImages: boolean
    /** Whether the active model reads images natively, so the file dialog offers them. */
    imagesAllowed: boolean
    draft: InteractionDraft
    /** The catalog every submission of this view is composed against. */
    semanticCatalog: InputSemanticCatalog
    enabled?: boolean
    onSubmit?: (draft: InteractionDraft) => Promise<AcceptedInteractionSettlement | undefined>
    /** Handles a report command locally when no Provider request is usable. */
    onReportBugFallback?: (draft: InteractionDraft, semanticDocument?: SemanticInputDocument) => Promise<boolean>
    onDraftAccepted: (settlement: AcceptedInteractionSettlement) => void
    submissionScope?: string
    /** Causal owner used to deduplicate only repeated dispatches of the same submission. */
    submissionIdentity?: string
    /** Host-confirmed rows, combined with pending submissions for display only. */
    inputQueue?: readonly InputQueuePanelEntry[]
    /**
     * Whether a blocked send can still be delivered later.
     *
     * The queue drains at a turn end or a tool round. A task that will reach
     * neither has nothing to drain it, so retaining input there would hide it
     * from the user with no way for it to ever be sent.
     */
    canQueueInput?: boolean
    /**
     * Receives a draft for the queue in the mode it waits in: a send blocked
     * because the task is still busy is `queued`, the steer shortcut `steering`.
     * Resolves false (or `{ accepted: false, result }`) when refused.
     */
    onEnqueueInput?: (draft: InputQueueDraft, mode: InputQueuePanelMode) => QueueMutationResult
    /** Marks an entry as being edited so it is held back from delivery. */
    onEditQueuedInput?: (id: string) => void
    /** Replaces an edited entry's content, keeping its position and mode. */
    onCommitQueuedInput?: (id: string, draft: InputQueueDraft) => QueueMutationResult
    /** Release only the edit hold, not an explicit pause. */
    onCancelQueuedInput?: (id: string) => void
    onSetQueuedPaused?: (id: string, paused: boolean) => void
    onToggleQueuedMode?: (id: string) => void
    onRemoveQueuedInput?: (id: string) => void
    onReorderQueuedInput?: (id: string, targetIndex: number) => void
    /** Stops the running task from the composer's action button; absent while the task offers no cancel. */
    onCancelTask?: () => Promise<void>
    /** What a send from the composer does to the task, shown by its action button. */
    submitKind?: ComposerSubmitKind
    /** The model's output rate while a response streams, which tints the composer's action button. */
    outputTokensPerSecond?: number
}

/**
 * Input section including quoted message preview and chat text area
 */
export const InputSection: React.FC<InputSectionProps> = ({
    chatState,
    messageHandlers,
    scrollBehavior,
    placeholderText,
    shouldDisableFilesAndImages,
    imagesAllowed,
    draft: currentDraft,
    semanticCatalog,
    enabled,
    onSubmit,
    onReportBugFallback,
    onDraftAccepted,
    submissionScope,
    submissionIdentity,
    queueOwner,
    inputQueue,
    canQueueInput,
    onEnqueueInput,
    onEditQueuedInput,
    onCommitQueuedInput,
    onCancelQueuedInput,
    onSetQueuedPaused,
    onToggleQueuedMode,
    onRemoveQueuedInput,
    onReorderQueuedInput,
    onCancelTask,
    submitKind,
    outputTokensPerSecond,
}) => {
    const { activeQuote, setActiveQuote, composer, sendingDisabled, composerRef, handleFocusChange, restoreDraft } = chatState

    const submissionKey = `${submissionScope ?? "unscoped"}:${
        submissionIdentity ?? `draft-${currentDraft.ownerRevision ?? "unowned"}`
    }`
    const followTargetRef = useRef({ key: submissionKey })
    if (followTargetRef.current.key !== submissionKey) {
        followTargetRef.current = { key: submissionKey }
    }
    const followTarget = followTargetRef.current
    const followSubmission = () => {
        // Settings and queue acknowledgements may settle after the view changes.
        if (followTargetRef.current === followTarget) scrollBehavior.requestFollow()
    }
    // React cannot disable the composer between two DOM events dispatched in the
    // same tick. Claim the causal submission before the first await so a duplicate
    // event cannot dispatch the same draft, while a successor interaction remains
    // independently submitable even if the prior RPC is still settling.
    const directSubmissionsInFlightRef = useRef(new Set<string>())
    const submitDraft = async (capturedDraft?: ComposerSendDraft) => {
        if (directSubmissionsInFlightRef.current.has(submissionKey)) return
        directSubmissionsInFlightRef.current.add(submissionKey)
        try {
            if (submissionScope) await flushPendingTaskSettingsRequests(submissionScope)
            const draft: InteractionDraft = capturedDraft
                ? {
                      text: capturedDraft.text,
                      images: [...capturedDraft.images],
                      files: [...capturedDraft.files],
                      activeQuote,
                      ownerRevision: currentDraft.ownerRevision,
                      ...(capturedDraft.semanticInput === undefined ? {} : { semanticInput: capturedDraft.semanticInput }),
                  }
                : currentDraft
            if (
                onReportBugFallback &&
                (await onReportBugFallback(draft, capturedDraft?.semanticDocument ?? draft.semanticInput))
            ) {
                composer.retire()
                setActiveQuote(null)
                return
            }
            if (!onSubmit) {
                // A new task adds the quote itself as a literal, so it composes from
                // the frozen draft rather than from a document without the quote.
                await messageHandlers.handleSendMessage({
                    segments: capturedDraft?.segments ?? composer.state.segments,
                    catalog: semanticCatalog,
                })
                return
            }
            // Sending is an explicit return to live work, not passive background output.
            followSubmission()
            const settlement = await onSubmit(draft)
            if (settlement) {
                onDraftAccepted(settlement)
            }
        } finally {
            directSubmissionsInFlightRef.current.delete(submissionKey)
        }
    }
    const { t } = useUiTranslation()
    const queueCanDeliver = canQueueInput !== false && submitKind !== "resume"
    const queue = useQueueSubmission({
        owner: queueOwner ?? submissionScope,
        chat: chatState,
        catalog: semanticCatalog,
        entries: inputQueue,
        enqueue: queueCanDeliver ? onEnqueueInput : undefined,
        commitEdit: onCommitQueuedInput,
        follow: followSubmission,
    })

    // Every entry point — the Enter key, the send button and a resume — decides
    // here, so a send behaves the same way whichever one raised it.
    const handleSend = (capturedDraft?: ComposerSendDraft) => {
        const canSubmit = !(capturedDraft && onSubmit && enabled === false)
        const disposition = resolveSendDisposition({ canSubmit, queueCanDeliver })
        if (disposition === "submit") {
            void submitDraft(capturedDraft)
            return
        }
        // `retain` leaves the draft in the composer: nothing can carry it now,
        // so it stays where the user can still see and resend it.
        if (disposition === "enqueue" && capturedDraft) {
            void queue.submit(capturedDraft, "queued")
            return
        }
        if (capturedDraft) composer.reportSendRefusal("input_not_ready")
    }

    // Editing happens in the composer because attaching images or file
    // references is only possible there. The entry keeps its queue position and
    // stays gated until the edit is committed.
    const handleEditQueuedInput = (id: string) => {
        const entry = inputQueue?.find((candidate) => candidate.id === id)
        if (!entry) {
            return
        }
        // The entry comes back with what it still holds back, so an edit cannot
        // complete a pasted fragment into a command. The composer now represents
        // this entry, so an unrelated quote left in it is replaced as well.
        restoreDraft({
            text: entry.text,
            images: [...entry.images],
            files: [...entry.files],
            activeQuote: entry.activeQuote ?? null,
            ...(entry.semanticInput === undefined ? {} : { semanticInput: entry.semanticInput }),
        })
        queue.setEditing(id)
        onEditQueuedInput?.(id)
    }

    // Cancelling returns the entry to the queue untouched. The composer keeps
    // whatever the user typed, which is now treated as new input.
    const handleCancelQueuedEdit = (id: string) => {
        if (queue.editing === id) {
            queue.setEditing(undefined)
        }
        onCancelQueuedInput?.(id)
    }

    return (
        <>
            {queue.rows.length > 0 && (
                <InputQueuePanel
                    entries={queue.rows}
                    onCancelEdit={handleCancelQueuedEdit}
                    onEdit={handleEditQueuedInput}
                    onRemove={(id) => onRemoveQueuedInput?.(id)}
                    onReorder={(id, targetIndex) => onReorderQueuedInput?.(id, targetIndex)}
                    onSetPaused={onSetQueuedPaused}
                    onToggleMode={(id) => onToggleQueuedMode?.(id)}
                />
            )}

            {queue.waitingToRestore && (
                <div className="px-3.5 py-1 text-xs text-warning" role="status">
                    {t("chatInput.queue.restorePending")}
                </div>
            )}
            {activeQuote && <QuotedMessagePreview onDismiss={() => setActiveQuote(null)} text={activeQuote} />}

            <ChatTextArea
                attachmentsDisabled={shouldDisableFilesAndImages}
                composer={composer}
                imagesAllowed={imagesAllowed}
                onCancelTask={onCancelTask}
                onFocusChange={handleFocusChange}
                onSend={handleSend}
                onSendBlocked={onEnqueueInput ? queue.submit : undefined}
                outputTokensPerSecond={outputTokensPerSecond}
                placeholderText={placeholderText}
                queueAvailable={queueCanDeliver}
                ref={composerRef}
                semanticCatalog={semanticCatalog}
                sendingDisabled={enabled === undefined ? sendingDisabled : !enabled}
                submitKind={submitKind}
            />
        </>
    )
}
