import type { UiMessage } from "@shared/ExtensionMessage"
import { describe, expect, it, vi } from "vitest"
import CheckpointTracker, { type CheckpointChangedFile } from "../CheckpointTracker"
import { readTaskCheckpointChanges } from "../task-changes"

const changedFile: CheckpointChangedFile = {
    relativePath: "src/app.ts",
    absolutePath: "/workspace/src/app.ts",
    before: "before",
    after: "after",
}

function completion(ts: number, hashes: readonly string[], roots?: readonly string[]): UiMessage {
    return {
        ts,
        type: "ask",
        ask: "completion_result",
        text: "done",
        lastCheckpointHash: [...hashes],
        ...(roots && roots.length > 0 ? { checkpointWorkspaceRoots: [...roots] } : {}),
    } as UiMessage
}

function trackerFor(resolve: (workspacePath: string) => CheckpointChangedFile[]) {
    const create = vi.fn(
        async (_taskId: string, _enableCheckpoints: boolean, workspacePath: string) =>
            ({
                getTaskDiffSet: async (_base: string, _target: string) => resolve(workspacePath),
            }) as unknown as CheckpointTracker,
    )
    return { create: create as unknown as typeof CheckpointTracker.create, createMock: create }
}

describe("readTaskCheckpointChanges", () => {
    it("compares the clicked completion with the earlier one through the roots it recorded", async () => {
        const { create, createMock } = trackerFor(() => [changedFile])

        const outcome = await readTaskCheckpointChanges({
            taskId: "task-1",
            messageTs: 300,
            messages: [completion(100, ["base-hash"], ["/workspace"]), completion(300, ["head-hash"], ["/workspace"])],
            enableCheckpoints: true,
            fallbackRoots: ["/fallback"],
            createCheckpointTracker: create,
        })

        expect(outcome.changedFiles).toEqual([changedFile])
        expect(createMock).toHaveBeenCalledWith("task-1", true, "/workspace")
    })

    it("uses the given roots when a legacy reference recorded none", async () => {
        const { create, createMock } = trackerFor(() => [changedFile])

        await readTaskCheckpointChanges({
            taskId: "task-1",
            messageTs: 300,
            messages: [completion(100, ["base-hash"]), completion(300, ["head-hash"])],
            enableCheckpoints: true,
            fallbackRoots: ["/fallback"],
            createCheckpointTracker: create,
        })

        expect(createMock).toHaveBeenCalledWith("task-1", true, "/fallback")
    })

    it("keeps the files of every root the checkpoints were taken with", async () => {
        const { create } = trackerFor((workspacePath) => [
            { ...changedFile, relativePath: `${workspacePath.split("/").pop()}.ts` },
        ])

        const outcome = await readTaskCheckpointChanges({
            taskId: "task-1",
            messageTs: 300,
            messages: [
                completion(100, ["base-a", "base-b"], ["/root-a", "/root-b"]),
                completion(300, ["head-a", "head-b"], ["/root-a", "/root-b"]),
            ],
            enableCheckpoints: true,
            fallbackRoots: [],
            createCheckpointTracker: create,
        })

        expect(outcome.changedFiles.map((file) => file.relativePath)).toEqual(["root-a.ts", "root-b.ts"])
        expect(outcome.failures).toEqual([])
    })

    it("refuses to read a task whose checkpoints are disabled", async () => {
        const { create, createMock } = trackerFor(() => [changedFile])

        await expect(
            readTaskCheckpointChanges({
                taskId: "task-1",
                messageTs: 300,
                messages: [completion(300, ["head-hash"], ["/workspace"])],
                enableCheckpoints: false,
                fallbackRoots: ["/workspace"],
                createCheckpointTracker: create,
            }),
        ).rejects.toThrow("Checkpoints are disabled in settings")
        expect(createMock).not.toHaveBeenCalled()
    })

    it("fails when no earlier file checkpoint exists to compare with", async () => {
        const { create } = trackerFor(() => [changedFile])

        await expect(
            readTaskCheckpointChanges({
                taskId: "task-1",
                messageTs: 300,
                messages: [completion(300, ["head-hash"], ["/workspace"])],
                enableCheckpoints: true,
                fallbackRoots: ["/workspace"],
                createCheckpointTracker: create,
            }),
        ).rejects.toThrow("No earlier file checkpoint is available for comparison")
    })

    it("fails when the clicked completion has no file checkpoint", async () => {
        const { create } = trackerFor(() => [changedFile])

        await expect(
            readTaskCheckpointChanges({
                taskId: "task-1",
                messageTs: 300,
                messages: [completion(100, ["base-hash"], ["/workspace"]), { ts: 300, type: "say", say: "text" } as UiMessage],
                enableCheckpoints: true,
                fallbackRoots: ["/workspace"],
                createCheckpointTracker: create,
            }),
        ).rejects.toThrow("No file checkpoint is available for message 300")
    })
})
