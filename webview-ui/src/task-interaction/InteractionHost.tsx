import type { TaskViewAction, TaskViewState, UiMessage } from "@shared/ExtensionMessage"
import { readSpawnTask } from "@shared/spawn-task"
import type { ReactNode } from "react"
import { isCardHostedApproval } from "./approval-card"
import { FooterActions } from "./FooterActions"
import { type InteractionSelection, useInteractionSelection } from "./interaction-selection"
import {
    APPROVAL_PRESENTATION_KINDS,
    isPresentationKind,
    PresentationFrame,
    type PresentationKind,
    renderPresentation,
} from "./renderer-registry"
import { SpawnApproval } from "./SpawnApproval"
import { dispatchTaskAction } from "./task-actions"
import {
    type AcceptedInteractionSettlement,
    type DispatchInteraction,
    findActiveInteractionAnchor,
    type InteractionDraft,
    type PendingSuccessorDraftTransfer,
} from "./types"

/** Presentation-only props for a say timeline row. */
export interface SayViewProps {
    message: UiMessage
}

/** Presentation-only say row with no action or dispatch capability. */
export function SayView({ message }: SayViewProps) {
    return <div>{message.text}</div>
}

/** Presentation-only props for an ask timeline row. */
export interface AskViewProps {
    message: UiMessage
}

/** Read-only ask presentation; actions are rendered only by the host footer. */
export function AskView({ message }: AskViewProps) {
    return <div>{message.text}</div>
}

/** Props for the task interaction synchronization boundary. */
export interface InteractionHostProps {
    messages: UiMessage[]
    view: TaskViewState
    dispatch: DispatchInteraction
    draft?: InteractionDraft
    showTimeline?: boolean
    onDraftAccepted?: (settlement: AcceptedInteractionSettlement) => void
    onDraftRejected?: (settlement: AcceptedInteractionSettlement) => void
    onSuccessorAccepted?: (transfer: PendingSuccessorDraftTransfer) => void
    /**
     * Draws the pending call of a card-hosted approval as the card the chat draws once
     * the approval is answered. Without it the footer draws its compact summary.
     */
    renderApprovalCard?: (message: UiMessage) => ReactNode
    /**
     * The active interaction's selection when its owner sits above the host, so the
     * chat row that edits it and the footer that submits it share one state. Without
     * it the host keeps the selection itself.
     */
    selection?: InteractionSelection
}

const EMPTY_DRAFT: InteractionDraft = { text: "", images: [], files: [], activeQuote: null }

/** Bind one backend interaction projection to its exact ask presentation anchor. */
export function InteractionHost({
    messages,
    view,
    dispatch,
    draft = EMPTY_DRAFT,
    showTimeline = true,
    onDraftAccepted,
    onDraftRejected,
    onSuccessorAccepted,
    renderApprovalCard,
    selection: sharedSelection,
}: InteractionHostProps) {
    const interaction = view.activeInteraction
    const anchor = findActiveInteractionAnchor(messages, view) ?? verifiedSpawnRow(view)
    const presentationKind = interaction?.presentationKind
    const ownSelection = useInteractionSelection(view, anchor)
    const { values: selection, onChange: setSelection } = sharedSelection ?? ownSelection
    const supported = presentationKind ? isPresentationKind(presentationKind) : false
    const renderAnchorPresentation = (kind: PresentationKind, message: UiMessage) =>
        renderApprovalCard && isCardHostedApproval(kind) ? (
            <PresentationFrame kind={kind}>{renderApprovalCard(message)}</PresentationFrame>
        ) : (
            renderPresentation(kind, { message, selection, onSelectionChange: setSelection })
        )
    const canRenderVerifiedFooter = Boolean(
        interaction && !anchor && supported && interaction.anchorVerified && interaction.kind !== "new_task",
    )
    const taskActionDispatcher = (action: TaskViewAction) => dispatchTaskAction(view, action)
    const taskOnlyView: TaskViewState = {
        ...view,
        activeInteraction: undefined,
        input: { enabled: false, acceptsText: false, acceptsImages: false, acceptsFiles: false },
        footer: { actions: view.footer.actions.filter((action) => action.dispatchTarget === "task") },
    }

    const content = (
        <section>
            {showTimeline &&
                messages.map((message, index) => {
                    if (message === anchor && supported) {
                        return null
                    }
                    return message.type === "say" ? (
                        <SayView key={`${message.ts}:${message.interactionId ?? ""}:${index}`} message={message} />
                    ) : (
                        <AskView key={`${message.ts}:${message.interactionId ?? ""}:${index}`} message={message} />
                    )
                })}
            {interaction && (!anchor || !supported) && !canRenderVerifiedFooter ? (
                // An unmatched anchor is a transient window gap: the backend re-reveals a
                // dialog whose row was lost, so only task-level actions stay meanwhile.
                <FooterActions
                    dispatch={dispatch}
                    dispatchTaskAction={taskActionDispatcher}
                    draft={draft}
                    onDraftAccepted={onDraftAccepted}
                    onDraftRejected={onDraftRejected}
                    onSuccessorAccepted={onSuccessorAccepted}
                    view={taskOnlyView}
                />
            ) : canRenderVerifiedFooter ? (
                <FooterActions
                    dispatch={dispatch}
                    dispatchTaskAction={taskActionDispatcher}
                    draft={draft}
                    onDraftAccepted={onDraftAccepted}
                    onDraftRejected={onDraftRejected}
                    onSuccessorAccepted={onSuccessorAccepted}
                    selection={{ values: selection }}
                    view={view}
                />
            ) : anchor && presentationKind && isPresentationKind(presentationKind) ? (
                <>
                    {showTimeline || APPROVAL_PRESENTATION_KINDS.has(presentationKind)
                        ? renderAnchorPresentation(presentationKind, anchor)
                        : null}
                    <FooterActions
                        dispatch={dispatch}
                        dispatchTaskAction={taskActionDispatcher}
                        draft={draft}
                        onDraftAccepted={onDraftAccepted}
                        onDraftRejected={onDraftRejected}
                        onSuccessorAccepted={onSuccessorAccepted}
                        selection={{ values: selection }}
                        view={view}
                    />
                </>
            ) : (
                <FooterActions
                    dispatch={dispatch}
                    dispatchTaskAction={taskActionDispatcher}
                    draft={draft}
                    onDraftAccepted={onDraftAccepted}
                    onDraftRejected={onDraftRejected}
                    onSuccessorAccepted={onSuccessorAccepted}
                    view={view}
                />
            )}
        </section>
    )
    if (!renderApprovalCard || interaction?.taskAsk !== "spawn_task") return content
    const { mode } = readSpawnTask(anchor?.text ?? interaction.presentationText)
    if (!mode) return content
    const key = JSON.stringify([view.taskId, view.taskInstanceId, interaction.turnId, interaction.interactionId])
    return (
        <SpawnApproval key={key} mode={mode}>
            {content}
        </SpawnApproval>
    )
}

/** Keep the same controls when the message window scrolls past the verified ask. */
function verifiedSpawnRow(view: TaskViewState): UiMessage | undefined {
    const active = view.activeInteraction
    if (active?.taskAsk !== "spawn_task" || !active.anchorVerified || !active.presentationText) return undefined
    return {
        ts: active.askMessageTs,
        interactionId: active.interactionId,
        type: "ask",
        ask: active.taskAsk,
        text: active.presentationText,
        partial: false,
    }
}
