import { hydrate } from "../kernel/hydrate"
import type { Diagnostic, TaskState } from "../kernel/types"
import type { DurableTaskSnapshot, JournalWatermark } from "../stores/contracts"

export type CheckpointRestoreMode = "combined" | "chat_only" | "workspace_only"

export interface ResolvedCheckpoint {
    readonly snapshot: DurableTaskSnapshot
    readonly boundary: JournalWatermark
    readonly workspaceRef?: string
}

export type WorkspaceRestoreResult = { readonly ok: true } | { readonly ok: false; readonly diagnostic: Diagnostic }

/**
 * Where the restored chat row says the conversation stood.
 *
 * A checkpoint stores the position its row was written at, which is not always
 * the position the row's chat returns to: the row's own input and the tool
 * results answering calls made before it are recorded after that position.
 * Resolving this before anything is mutated keeps the conversation, the journal
 * rewind and the saved snapshot on one boundary.
 */
export interface CheckpointRestoreRow {
    /** The conversation length at the row; the fallback for rows written before rows recorded a position. */
    readonly keep: number
    /** The journal position the row recorded. */
    readonly seq?: number
    /** Whether the input the row shows stays: an edit replaces it, an ordinary restore keeps it. */
    readonly keepInput: boolean
}

export interface CheckpointRestorePorts {
    stopAndFence(): Promise<void>
    resolve(checkpointRef: string): Promise<ResolvedCheckpoint>
    restoreWorkspace(workspaceRef: string): Promise<WorkspaceRestoreResult>
    /**
     * The position the row's chat returns to, given the position its checkpoint
     * stored. Called before anything is touched, so a position that cannot be
     * rewound to refuses the restore with no side effect.
     */
    resolveRowBoundary?(boundary: JournalWatermark, row: CheckpointRestoreRow): Promise<JournalWatermark>
    applyConversationBoundary(boundary: JournalWatermark): Promise<JournalWatermark>
    save(snapshot: DurableTaskSnapshot): Promise<void>
    /**
     * The revision and generation the live session has already reached.
     *
     * A checkpoint keeps the counters of the row it was captured at. Restoring
     * one recovers the conversation, not the runtime identity that acted on it,
     * so restoring the same checkpoint twice would derive the same dialog and
     * command identities the first restore published. Those effects are
     * remembered by identity and never dispatched again, which left a restored
     * conversation with a dialog nothing could act on.
     */
    liveCounters?(): { readonly revision: number; readonly generation: number }
    /**
     * The state of the conversation running right now.
     *
     * Restoring only files does not rewind the chat, so the pause saved beside
     * them has to describe the live conversation. The checkpoint's own snapshot
     * belongs to the row it was captured at and would move the chat back.
     */
    liveState?(): TaskState
    /** How far the live conversation's journal has been written. */
    journalTail?(): JournalWatermark
}

export interface CheckpointRestoreInput {
    readonly taskId: string
    readonly checkpointRef: string
    readonly mode: CheckpointRestoreMode
    /** Where the restored row says the conversation stood; absent, the checkpoint's own boundary is used. */
    readonly row?: CheckpointRestoreRow
    /** An input edit replaces pending replies; ordinary restores keep accepted material. */
    readonly pendingInput?: "keep" | "replace"
}

export type CheckpointRestoreResult =
    | {
          readonly kind: "restored"
          readonly snapshot?: DurableTaskSnapshot
          readonly diagnostics: readonly Diagnostic[]
      }
    | { readonly kind: "rejected"; readonly diagnostics: readonly Diagnostic[] }

function rejected(code: string, message: string): CheckpointRestoreResult {
    return { kind: "rejected", diagnostics: [{ code, message }] }
}

/**
 * The checkpoint's state as the live session, not the rewound row, defines it.
 *
 * The counters only move forward, so the restored conversation stays at the
 * revision its row recorded while the dialog and command identities it derives
 * are ones no earlier restore published. A session that has not advanced past
 * the checkpoint (the first restore) keeps the checkpoint's own counters, so
 * the identity it derives is unchanged.
 */
function withLiveCounters(
    state: TaskState,
    live: { readonly revision: number; readonly generation: number } | undefined,
): TaskState {
    if (!live) return state
    const revision = Math.max(state.revision, live.revision)
    const generation = Math.max(state.generation, live.generation)
    if (revision === state.revision && generation === state.generation) return state
    // `halt` names the generation its process watched; hydrate derives the next
    // one from both fields, so they have to agree.
    return { ...state, revision, generation, halt: { status: "idle", generation } }
}

/** An edit replaces the row's pending reply; an ordinary restore must still send it. */
function stateForRestore(state: TaskState, pendingInput: CheckpointRestoreInput["pendingInput"]): TaskState {
    if (pendingInput !== "replace" || !state.roundMaterial || state.flow.terminalReason === "consumed") return state
    return {
        ...state,
        roundMaterial: {
            ...state.roundMaterial,
            feedback: state.roundMaterial.feedback.filter((input) => input.source === "intake"),
        },
    }
}

export async function restoreCheckpoint(
    input: CheckpointRestoreInput,
    ports: CheckpointRestorePorts,
): Promise<CheckpointRestoreResult> {
    const checkpoint = await ports.resolve(input.checkpointRef)
    if (input.mode === "workspace_only") {
        if (!checkpoint.workspaceRef) return rejected("workspace_checkpoint_missing", "Checkpoint has no workspace reference")
        // The files come back from the checkpoint; the conversation stays where
        // the live session has it, so the pause this restore leaves describes
        // that session. A restore that cannot describe it is refused before
        // anything is stopped rather than reported as done.
        if (!ports.liveState || !ports.journalTail) {
            return rejected("checkpoint_live_state_unavailable", "Checkpoint restore cannot read the live conversation state")
        }
        const paused = hydrate({
            taskId: input.taskId,
            snapshot: ports.liveState(),
            journalTail: ports.journalTail(),
            openReason: "checkpoint_restore",
        })
        if (paused.rebuilt) return { kind: "rejected", diagnostics: paused.diagnostics }

        await ports.stopAndFence()
        const workspace = await ports.restoreWorkspace(checkpoint.workspaceRef)
        if (!workspace.ok) return { kind: "rejected", diagnostics: [workspace.diagnostic] }
        // The conversation is not rewound, so nothing of it is discarded and
        // none of the stored commands are owed: reopen derives the resumed
        // dialog's command itself.
        const snapshot: DurableTaskSnapshot = { state: paused.state, outbox: [] }
        await ports.save(snapshot)
        return { kind: "restored", snapshot, diagnostics: [...paused.diagnostics] }
    }
    // One boundary does the whole restore: where the row's chat returns to is
    // resolved first, then used to hydrate, to rewind the conversation and to
    // save. Rewinding to the checkpoint's stored position instead would leave the
    // row's own input duplicated beside the text an edit submits again.
    let boundary = checkpoint.boundary
    if (input.row !== undefined) {
        if (!ports.resolveRowBoundary) {
            return rejected("checkpoint_row_boundary_unavailable", "Checkpoint row boundary resolver is unavailable")
        }
        boundary = await ports.resolveRowBoundary(checkpoint.boundary, input.row)
    }
    // The conversation comes back from the checkpoint; the identity that acts on
    // it comes from the session doing the restoring.
    const restored = withLiveCounters(stateForRestore(checkpoint.snapshot.state, input.pendingInput), ports.liveCounters?.())
    const hydrated = hydrate({
        taskId: input.taskId,
        snapshot: restored,
        // The snapshot has to describe the conversation the restore leaves, which
        // is the effective boundary, not the position its bundle was stored at.
        journalTail: boundary,
        openReason: "checkpoint_restore",
    })
    // Restoring must not replace the task's state with one rebuilt from nothing:
    // a checkpoint whose snapshot cannot be continued is refused before anything
    // is touched, and the task keeps what it had.
    if (hydrated.rebuilt) return { kind: "rejected", diagnostics: hydrated.diagnostics }
    if (input.mode === "combined" && !checkpoint.workspaceRef) {
        return rejected("workspace_checkpoint_missing", "Checkpoint has no workspace reference")
    }

    await ports.stopAndFence()
    const diagnostics: Diagnostic[] = [...hydrated.diagnostics]
    if (input.mode === "combined") {
        const workspace = await ports.restoreWorkspace(checkpoint.workspaceRef!)
        if (!workspace.ok) diagnostics.push(workspace.diagnostic)
    }

    await ports.applyConversationBoundary(boundary)
    const snapshot: DurableTaskSnapshot = {
        // The row's own input and the tool results answering calls made before it
        // extend the stored position, so the state has observed the effective
        // boundary rather than the one the bundle was captured at.
        state: { ...hydrated.state, journalWatermark: boundary },
        // The stored outbox belongs to the state at capture time. Rewind deliberately
        // removes that turn and its blocks, so replaying those commands (for example
        // its tool.run) can only target discarded work and starve the restored Resume.
        // The restored state's planned dialog is enough: reopen hydrate derives its
        // command exactly once, whereas persisting it here duplicates dialog.prepare.
        outbox: [],
    }
    await ports.save(snapshot)
    return { kind: "restored", snapshot, diagnostics }
}
