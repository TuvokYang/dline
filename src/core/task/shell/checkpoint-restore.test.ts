import { describe, expect, it, vi } from "vitest"
import { createInitialTaskState } from "../kernel/types"
import { type CheckpointRestorePorts, restoreCheckpoint } from "./checkpoint-restore"

function ports(workspaceOk = true): CheckpointRestorePorts & { calls: string[] } {
    const calls: string[] = []
    // The conversation that is still running while files are restored: a
    // files-only restore leaves it alone, so the pause it saves has to describe
    // this state rather than the row the checkpoint was captured at.
    const live = {
        ...createInitialTaskState("task-1"),
        revision: 7,
        generation: 3,
        halt: { status: "idle" as const, generation: 3 },
        flow: { phase: "running" as const },
        journalWatermark: { seq: 9 },
    }
    return {
        calls,
        liveState: vi.fn(() => {
            calls.push("liveState")
            return live
        }),
        journalTail: vi.fn(() => {
            calls.push("journalTail")
            return { seq: 9 }
        }),
        stopAndFence: vi.fn(async () => void calls.push("stop")),
        resolve: vi.fn(async () => {
            calls.push("resolve")
            return {
                snapshot: {
                    state: { ...createInitialTaskState("task-1"), revision: 2, flow: { phase: "running" as const } },
                    outbox: [],
                },
                boundary: { seq: 4 },
                workspaceRef: "workspace:1",
            }
        }),
        restoreWorkspace: vi.fn(async () => {
            calls.push("workspace")
            return workspaceOk
                ? ({ ok: true } as const)
                : ({ ok: false, diagnostic: { code: "workspace_restore_failed", message: "workspace failed" } } as const)
        }),
        applyConversationBoundary: vi.fn(async (boundary) => {
            calls.push("conversation")
            return boundary
        }),
        save: vi.fn(async () => void calls.push("save")),
    }
}

describe("checkpoint restore coordinator", () => {
    it("orders halt, validation, workspace, conversation, and atomic save", async () => {
        const subject = ports()
        const result = await restoreCheckpoint({ taskId: "task-1", checkpointRef: "checkpoint:1", mode: "combined" }, subject)
        expect(result.kind).toBe("restored")
        expect(subject.calls).toEqual(["resolve", "stop", "workspace", "conversation", "save"])
        expect(subject.save).toHaveBeenCalledWith(expect.objectContaining({ outbox: [] }))
    })

    it("falls back to chat restore when combined workspace restore fails", async () => {
        const subject = ports(false)
        const result = await restoreCheckpoint({ taskId: "task-1", checkpointRef: "checkpoint:1", mode: "combined" }, subject)
        expect(result).toMatchObject({ kind: "restored", diagnostics: [{ code: "workspace_restore_failed" }] })
        expect(subject.calls).toEqual(["resolve", "stop", "workspace", "conversation", "save"])
    })

    it("does not mutate workspace, conversation, or vault for an invalid snapshot", async () => {
        const subject = ports()
        vi.mocked(subject.resolve).mockResolvedValue({
            snapshot: { state: createInitialTaskState("another-task"), outbox: [] },
            boundary: { seq: 4 },
            workspaceRef: "workspace:1",
        })
        const result = await restoreCheckpoint({ taskId: "task-1", checkpointRef: "checkpoint:1", mode: "combined" }, subject)
        expect(result).toMatchObject({ kind: "rejected", diagnostics: [{ code: "task_identity_mismatch" }] })
        expect(subject.calls).toEqual([])
        expect(subject.restoreWorkspace).not.toHaveBeenCalled()
        expect(subject.applyConversationBoundary).not.toHaveBeenCalled()
        expect(subject.save).not.toHaveBeenCalled()
    })

    it("rejects row intent without a resolver before changing workspace, conversation, or vault", async () => {
        const subject = ports()

        const result = await restoreCheckpoint(
            { taskId: "task-1", checkpointRef: "checkpoint:1", mode: "combined", row: { keep: 1, seq: 1, keepInput: false } },
            subject,
        )

        expect(result).toMatchObject({ kind: "rejected", diagnostics: [{ code: "checkpoint_row_boundary_unavailable" }] })
        expect(subject.calls).toEqual(["resolve"])
        expect(subject.stopAndFence).not.toHaveBeenCalled()
        expect(subject.restoreWorkspace).not.toHaveBeenCalled()
        expect(subject.applyConversationBoundary).not.toHaveBeenCalled()
        expect(subject.save).not.toHaveBeenCalled()
    })

    it("pauses the live session around a files-only restore without rewinding chat", async () => {
        const subject = ports()
        const result = await restoreCheckpoint(
            { taskId: "task-1", checkpointRef: "checkpoint:1", mode: "workspace_only" },
            subject,
        )

        expect(result.kind).toBe("restored")
        // The old provider stops before the files change, then the pause is saved
        // so the reopen path can offer Resume instead of leaving the task running.
        expect(subject.calls).toEqual(["resolve", "liveState", "journalTail", "stop", "workspace", "save"])
        expect(subject.stopAndFence).toHaveBeenCalledTimes(1)
        expect(subject.applyConversationBoundary).not.toHaveBeenCalled()
        // The pause describes the session that was running, not the checkpoint's
        // own row: its revision is past the row's and its journal is untouched.
        expect(subject.save).toHaveBeenCalledWith({
            state: expect.objectContaining({
                taskId: "task-1",
                revision: 8,
                generation: 4,
                flow: { phase: "paused" },
                journalWatermark: { seq: 9 },
            }),
            outbox: [],
        })
        expect(result).toMatchObject({ kind: "restored", snapshot: { state: { flow: { phase: "paused" } } } })
    })

    it("rejects a files-only restore whose workspace restore fails without saving", async () => {
        const subject = ports(false)
        const result = await restoreCheckpoint(
            { taskId: "task-1", checkpointRef: "checkpoint:1", mode: "workspace_only" },
            subject,
        )

        expect(result).toMatchObject({
            kind: "rejected",
            diagnostics: [{ code: "workspace_restore_failed" }],
        })
        expect(subject.calls).toEqual(["resolve", "liveState", "journalTail", "stop", "workspace"])
        expect(subject.save).not.toHaveBeenCalled()
        expect(subject.applyConversationBoundary).not.toHaveBeenCalled()
    })

    it("rejects a files-only checkpoint without a workspace reference without side effects", async () => {
        const subject = ports()
        const resolved = await subject.resolve("checkpoint:1")
        vi.mocked(subject.resolve).mockResolvedValue({ snapshot: resolved.snapshot, boundary: resolved.boundary })
        subject.calls.length = 0

        const result = await restoreCheckpoint(
            { taskId: "task-1", checkpointRef: "checkpoint:1", mode: "workspace_only" },
            subject,
        )

        expect(result).toMatchObject({ kind: "rejected", diagnostics: [{ code: "workspace_checkpoint_missing" }] })
        expect(subject.calls).toEqual([])
        expect(subject.stopAndFence).not.toHaveBeenCalled()
        expect(subject.save).not.toHaveBeenCalled()
    })

    it("refuses a files-only restore that cannot read the live conversation", async () => {
        const subject = ports()
        const { liveState: _liveState, journalTail: _journalTail, ...withoutLiveState } = subject

        const result = await restoreCheckpoint(
            { taskId: "task-1", checkpointRef: "checkpoint:1", mode: "workspace_only" },
            withoutLiveState,
        )

        // Reporting success without a pause would leave the task running, which is
        // the behaviour this restore exists to replace.
        expect(result).toMatchObject({
            kind: "rejected",
            diagnostics: [{ code: "checkpoint_live_state_unavailable" }],
        })
        expect(withoutLiveState.calls).toEqual(["resolve"])
        expect(withoutLiveState.stopAndFence).not.toHaveBeenCalled()
        expect(withoutLiveState.restoreWorkspace).not.toHaveBeenCalled()
        expect(withoutLiveState.save).not.toHaveBeenCalled()
    })

    it("restores chat only without touching workspace", async () => {
        const subject = ports()
        const result = await restoreCheckpoint({ taskId: "task-1", checkpointRef: "checkpoint:1", mode: "chat_only" }, subject)
        expect(result.kind).toBe("restored")
        expect(subject.calls).toEqual(["resolve", "stop", "conversation", "save"])
        expect(subject.restoreWorkspace).not.toHaveBeenCalled()
    })

    it.each([
        { keepInput: undefined, pendingInput: undefined },
        { keepInput: true, pendingInput: undefined },
        { keepInput: false, pendingInput: undefined },
        { keepInput: false, pendingInput: "keep" as const },
        { keepInput: false, pendingInput: "replace" as const },
    ])("keeps pending inputs unless an edit replaces them: %j", async ({ keepInput, pendingInput }) => {
        const subject = ports()
        const resolved = await subject.resolve("checkpoint:1")
        const feedback = [
            { id: "reply:before-compaction", source: "dialog" as const, revision: 1, payloadRef: "trigger-input" },
            { id: "approval:before-checkpoint", source: "approval" as const, revision: 1, payloadRef: "approval-feedback" },
            { id: "queue:pending", source: "intake" as const, revision: 2, payloadRef: "queued-input" },
        ]
        const notices = [{ id: "exit-away", kind: "away_exited" as const, revision: 1, reason: "stopped" as const }]
        const state = { ...resolved.snapshot.state, roundMaterial: { feedback, notices } }
        vi.mocked(subject.resolve).mockResolvedValue({ ...resolved, snapshot: { ...resolved.snapshot, state } })
        subject.resolveRowBoundary = vi.fn(async () => resolved.boundary)
        subject.calls.length = 0

        const result = await restoreCheckpoint(
            {
                taskId: "task-1",
                checkpointRef: "checkpoint:1",
                mode: "chat_only",
                ...(keepInput === undefined ? {} : { row: { keep: 1, seq: 4, keepInput } }),
                ...(pendingInput === undefined ? {} : { pendingInput }),
            },
            subject,
        )

        expect(result.kind).toBe("restored")
        if (result.kind !== "restored") throw new Error("Expected checkpoint restore")
        expect(result.snapshot?.state.roundMaterial).toEqual({
            feedback: pendingInput === "replace" ? [feedback[2]] : feedback,
            notices,
        })
        expect(result.snapshot?.state.intake).toEqual(state.intake)
        expect(state.roundMaterial.feedback).toEqual(feedback)
    })

    it("discards commands owned by the rewound tail", async () => {
        const subject = ports()
        const resolved = await subject.resolve("checkpoint:1")
        vi.mocked(subject.resolve).mockResolvedValue({
            ...resolved,
            snapshot: {
                ...resolved.snapshot,
                outbox: [{ type: "tool.run", effectId: "discarded-tool" } as never],
            },
        })
        subject.calls.length = 0

        await restoreCheckpoint({ taskId: "task-1", checkpointRef: "checkpoint:1", mode: "chat_only" }, subject)

        expect(subject.save).toHaveBeenCalledWith(expect.objectContaining({ outbox: [] }))
    })

    it("rejects a combined checkpoint without a workspace reference before stopping", async () => {
        const subject = ports()
        const resolved = await subject.resolve("checkpoint:1")
        vi.mocked(subject.resolve).mockResolvedValue({ snapshot: resolved.snapshot, boundary: resolved.boundary })
        subject.calls.length = 0

        const result = await restoreCheckpoint({ taskId: "task-1", checkpointRef: "checkpoint:1", mode: "combined" }, subject)

        expect(result).toMatchObject({ kind: "rejected", diagnostics: [{ code: "workspace_checkpoint_missing" }] })
        expect(subject.calls).toEqual([])
        expect(subject.stopAndFence).not.toHaveBeenCalled()
    })

    it("plans a dispatchable dialog for every restore of the same checkpoint", async () => {
        const checkpoint = ports()
        // The session that restores keeps running, so its counters only grow.
        const live = { revision: 2, generation: 2 }
        const subject: CheckpointRestorePorts = { ...checkpoint, liveCounters: () => ({ ...live }) }
        const restored = async () => {
            const result = await restoreCheckpoint(
                { taskId: "task-1", checkpointRef: "checkpoint:1", mode: "chat_only" },
                subject,
            )
            if (result.kind !== "restored" || !result.snapshot) throw new Error("Expected checkpoint restore")
            live.revision = result.snapshot.state.revision
            live.generation = result.snapshot.state.generation
            return result.snapshot.state.dialog.primary
        }

        const first = await restored()
        const second = await restored()

        // A dialog identity already in the durable publication record is never
        // dispatched again, so the second restore has to plan one of its own.
        expect(first?.prepareKey).toBe("dialog.prepare:interrupted:task-1:3")
        expect(second?.prepareKey).toBe("dialog.prepare:interrupted:task-1:4")
        expect(second?.status).toBe("planned")
    })
})
