import path from "node:path"
import { describe, expect, it } from "vitest"
import { TaskCommandDirectory } from "../TaskCommandDirectory"
import { TaskToolExecutionOwner, type TaskToolExecutionOwnerOptions } from "../TaskToolExecutionOwner"

const base = path.resolve("workspace")
const worktree = path.resolve("worktree")
const bound = path.resolve("bound")
const coordinator = {} as never

const apiHandler = {
    getProviderId: () => "mock",
    getModel: () => ({ id: "mock-model", info: { capabilities: { contextWindow: 200_000 } } }),
}

function ownerWith(directory?: TaskCommandDirectory) {
    const options = {
        taskId: "task",
        taskIncarnationId: "opening",
        cwd: base,
        ...(directory ? { directory } : {}),
        stateManager: {
            getGlobalSettingsKey: () => undefined,
            getGlobalStateKey: () => undefined,
            getCanonicalSettingsKey: () => false,
        },
        settings: { mode: "act" },
        api: { current: () => apiHandler },
        approvalFeedback: { takeOutcome: () => undefined },
        readState: () => ({ turn: { blocks: [] } }),
        readCapabilityToggles: () => ({}),
        readTurnAuthority: () => undefined,
        interactions: {},
        callbacks: {},
        services: {},
        toolState: {},
    }
    return new TaskToolExecutionOwner(options as unknown as TaskToolExecutionOwnerOptions)
}

describe("TaskToolExecutionOwner default directory", () => {
    it("uses the selected worktree when an invocation binds no directory", () => {
        const directory = new TaskCommandDirectory(base, {
            restored: { rootPath: base, worktree: { path: worktree } },
        })

        const config = ownerWith(directory).create({ coordinator })

        expect(config.cwd).toBe(worktree)
        expect(config.hasDirectorySelection).toBe(false)
    })

    it("keeps the invocation's own directory ahead of the selected worktree", () => {
        const directory = new TaskCommandDirectory(base, {
            restored: { rootPath: base, worktree: { path: worktree } },
        })

        const config = ownerWith(directory).create({
            coordinator,
            invocation: { workingDirectory: bound } as never,
        })

        expect(config.cwd).toBe(bound)
        expect(config.hasDirectorySelection).toBe(true)
    })

    it("keeps the opening base cwd when no directory is selected", () => {
        expect(ownerWith().create({ coordinator }).cwd).toBe(base)
        expect(ownerWith(new TaskCommandDirectory(base)).create({ coordinator }).cwd).toBe(base)
    })
})
