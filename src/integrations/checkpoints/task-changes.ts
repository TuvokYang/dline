import { hasFileCheckpoint, readCheckpointReferenceSet } from "@shared/checkpoints"
import type { UiMessage } from "@shared/ExtensionMessage"
import { VcsType } from "@shared/multi-root/types"
import CheckpointTracker from "./CheckpointTracker"
import { type CheckpointDiffOutcome, CheckpointUnitCoordinator } from "./CheckpointUnitCoordinator"
import { resolveCompletionDiffBaseReferences } from "./completion-diff"

/** One chat row to review, read back from a task that may not be running. */
export interface TaskCheckpointChangeRequest {
    readonly taskId: string
    readonly messageTs: number
    /** Every persisted chat row of the task, in order. */
    readonly messages: readonly UiMessage[]
    readonly enableCheckpoints: boolean
    /** Roots used only when a legacy reference set recorded none. */
    readonly fallbackRoots: readonly string[]
    readonly createCheckpointTracker?: typeof CheckpointTracker.create
}

/**
 * Resolve the files a task owns between one completion checkpoint and its base.
 *
 * The shadow repository outlives the runtime, so this reads a task the user is
 * only viewing as well: it consults the recorded references and Git history,
 * never a live Task instance. Roots come from the records the checkpoints were
 * taken with, which keeps a task opened from another workspace comparable.
 */
export async function readTaskCheckpointChanges(request: TaskCheckpointChangeRequest): Promise<CheckpointDiffOutcome> {
    if (!request.enableCheckpoints) {
        throw new Error("Checkpoints are disabled in settings. Cannot review changes.")
    }
    const messageIndex = request.messages.findIndex((message) => message.ts === request.messageTs)
    const message = request.messages[messageIndex]
    if (!message) {
        throw new Error(`Checkpoint message ${request.messageTs} was not found`)
    }
    const checkpointReferences = readCheckpointReferenceSet(message)
    if (!checkpointReferences || !hasFileCheckpoint(checkpointReferences)) {
        throw new Error(`No file checkpoint is available for message ${request.messageTs}`)
    }
    const baseReferences = resolveCompletionDiffBaseReferences(request.messages, messageIndex)
    if (!baseReferences || !hasFileCheckpoint(baseReferences)) {
        throw new Error("No earlier file checkpoint is available for comparison")
    }
    const roots =
        checkpointReferences.workspaceRoots.length > 0
            ? checkpointReferences.workspaceRoots
            : baseReferences.workspaceRoots.length > 0
              ? baseReferences.workspaceRoots
              : request.fallbackRoots
    if (roots.length === 0) {
        throw new Error("No workspace root is recorded for this task's checkpoints")
    }

    const coordinator = new CheckpointUnitCoordinator({
        taskId: request.taskId,
        enableCheckpoints: true,
        roots: roots.map((path) => ({ path, vcs: VcsType.Git })),
        primaryRootIndex: 0,
        createCheckpointTracker: request.createCheckpointTracker,
    })
    return await coordinator.getDiffSet(checkpointReferences, baseReferences, true)
}
