import * as api from "@core/api"
import type { ToolUse } from "@core/assistant-message"
import * as profiles from "@core/controller/file/getApiProfiles"
import { TaskActivityRowStore } from "@core/storage/activities/TaskActivityRowStore"
import { TaskActivityPersistence } from "@core/task/activity/TaskActivityPersistence"
import { TaskActivityStore } from "@core/task/activity/TaskActivityStore"
import type { TaskConfig } from "@core/task/tools/types/TaskConfig"
import { ApiProfile } from "@shared/proto/dline/profile"
import { DlineDefaultTool } from "@shared/tools"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { restoreSubagentActivityRetry, UseSubagentsToolHandler, UseSubagentToolHandler } from "../../handlers/SubagentToolHandler"
import * as agents from "../AgentConfigLoader"
import { SubagentFanoutBudget } from "../SubagentFanoutBudget"
import { SubagentRunner } from "../SubagentRunner"

vi.mock("@core/api", async () => (await import("./SubagentProvider.fixture")).createProviderFactories())
vi.mock("@/services/telemetry", () => ({
    telemetryService: {
        captureSubagentFanout: vi.fn(),
        captureToolUsage: vi.fn(),
        capturePoolAdmission: vi.fn(),
        recordPoolOccupancy: vi.fn(),
    },
}))

const reviewer = { name: "reviewer", description: "Review", tools: [DlineDefaultTool.FILE_READ], systemPrompt: "Review" }
const item = { agent_name: reviewer.name, task: "Inspect", context: "Local fixture" }
const single: ToolUse = {
    type: "tool_use",
    name: DlineDefaultTool.USE_SUBAGENT,
    params: item,
    partial: false,
    ts: 1,
    function_id: "call",
    dline_tid: "turn",
}
const stats = {
    inputTokens: 1,
    outputTokens: 2,
    cacheWriteTokens: 0,
    cacheReadTokens: 0,
    totalCost: 0,
    currency: "",
    contextTokens: 3,
    contextWindow: 100,
    contextUsagePercentage: 3,
    toolCalls: 0,
}

function profile(id: string, name = id) {
    return ApiProfile.create({ id, name, enabled: true, usedFor: ["subagents"], modelId: id, provider: "opencode", opencode: {} })
}

function task(activityStore = new TaskActivityStore("parent")): TaskConfig {
    return {
        taskId: "parent",
        ulid: "parent-ulid",
        api: { getModel: () => ({ id: "parent-model" }) },
        taskState: { consecutiveMistakeCount: 0 },
        subagentsEnabled: true,
        activityStore,
        callbacks: { say: vi.fn() },
        capabilityToggles: {},
        services: {
            stateManager: {
                getGlobalSettingsKey: () => 2,
                getRequestDefaults: () => ({ workspaceId: "workspace" }),
                resolveApiConfiguration: vi.fn(() => {
                    throw new Error("Unexpected parent lookup")
                }),
            },
        },
    } as unknown as TaskConfig
}

describe("Subagent delegation across admission and retry", () => {
    beforeEach(() => {
        vi.spyOn(agents, "resolveAgentConfig").mockResolvedValue({
            config: { ...reviewer, profile: "original" },
            source: "project",
            path: "fixture.yaml",
        })
        vi.spyOn(profiles, "readApiProfiles").mockReturnValue([profile("original"), profile("other")])
        vi.spyOn(api, "buildApiHandlerFromProfile").mockReturnValue({} as never)
        vi.spyOn(SubagentRunner.prototype, "run").mockResolvedValue({ status: "completed", result: "done", stats })
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it.each([false, true])("keeps valid jobs after revocation during approval (background: %s)", async (background) => {
        const config = task()
        const handler = new UseSubagentsToolHandler()
        const block = {
            ...single,
            name: handler.name,
            params: {
                background: String(background),
                subagents: JSON.stringify([item, { ...item, task: "Second", profile: "other" }]),
            },
        }
        expect((await handler.prepare(config, block)).outcome).toBe("prepared")
        vi.mocked(profiles.readApiProfiles).mockReturnValue([profile("other")])
        const result = await handler.execute(config, block)
        expect(result).toMatch(/\[1\].*original/)
        await vi.waitFor(() => {
            expect(config.activityStore?.list()).toMatchObject([{ status: "completed", retryRecipe: { task: "Second" } }])
        })
        expect(vi.mocked(api.buildApiHandlerFromProfile).mock.calls.map(([, , selected]) => selected.id)).toEqual(["other"])
        expect(config.services.stateManager.resolveApiConfiguration).not.toHaveBeenCalled()
    })

    it("rejects a replacement with the same name before starting a foreground job", async () => {
        const config = task()
        const handler = new UseSubagentToolHandler()
        expect((await handler.prepare(config, single)).outcome).toBe("prepared")
        vi.mocked(profiles.readApiProfiles).mockReturnValue([profile("replacement", "original")])
        expect(await handler.execute(config, single)).toMatch(/original/)
        expect(SubagentRunner.prototype.run).not.toHaveBeenCalled()
        expect(config.activityStore?.list()).toEqual([])
        expect(api.buildApiHandlerFromProfile).not.toHaveBeenCalled()
    })

    it("shares capacity across delegations and cancels a queued child without starting it until retry", async () => {
        const config = task()
        const store = config.activityStore!
        const budget = new SubagentFanoutBudget({ limit: 2 })
        config.subagentFanoutBudget = budget
        const handler = new UseSubagentToolHandler()
        let release!: () => void
        const held = new Promise<void>((resolve) => (release = resolve))
        const started: string[] = []
        vi.mocked(SubagentRunner.prototype.run).mockImplementation(async (prompt) => {
            started.push(prompt)
            await held
            return { status: "completed", result: prompt, stats }
        })
        const launch = (task: string, ts: number) =>
            handler.execute(config, {
                ...single,
                ts,
                params: { ...item, task },
                dline_tid: `tid-${ts}`,
                function_id: `call-${ts}`,
            })
        const first = launch("alpha", 1)
        const second = launch("bravo", 2)
        let third: Promise<unknown> | undefined
        try {
            await vi.waitFor(() => expect(started).toHaveLength(2))
            third = launch("charlie", 3)
            await vi.waitFor(() => expect(budget.state()).toMatchObject({ running: 2, queued: 1 }))
            const queued = store.list().find((entry) => entry.retryRecipe?.task === "charlie")!
            expect(await store.cancel([queued.activityId])).toEqual([queued.activityId])
            await vi.waitFor(() => expect(budget.state()).toMatchObject({ running: 2, queued: 0 }))
            await third
            await vi.waitFor(() => expect(store.hasLiveRetryControl(queued.activityId)).toBe(true))
            expect(started).toHaveLength(2)
            expect(await store.retry([queued.activityId])).toEqual([queued.activityId])
            expect(budget.state().queued).toBe(1)
        } finally {
            release()
            await Promise.all([first, second, third])
        }
        await vi.waitFor(() => expect(store.list().map((entry) => entry.status)).toEqual(["completed", "completed", "completed"]))
        expect(started).toHaveLength(3)
        expect(started[2]).toContain("charlie")
        expect(await first).toContain("alpha")
        expect(await second).toContain("bravo")
        expect(budget.state()).toMatchObject({ running: 0, queued: 0 })
    })

    it("does not send a queued request after the bound Profile is disabled", async () => {
        const config = task()
        const budget = new SubagentFanoutBudget({ limit: 1 })
        config.subagentFanoutBudget = budget
        const held = await budget.acquire()
        if (!held.admitted) throw new Error(held.message)
        const result = new UseSubagentToolHandler().execute(config, single)
        try {
            await vi.waitFor(() => expect(budget.state().queued).toBe(1))
            vi.mocked(profiles.readApiProfiles).mockReturnValue([{ ...profile("original"), enabled: false }])
        } finally {
            held.slot.release()
        }
        expect(await result).toMatch(/original/)
        expect(SubagentRunner.prototype.run).not.toHaveBeenCalled()
        expect(config.activityStore?.list()).toMatchObject([{ status: "failed" }])
        expect(budget.state().running).toBe(0)
    })

    it("rejects a live retry after the original Profile loses subagent access", async () => {
        const config = task()
        const handler = new UseSubagentToolHandler()
        vi.mocked(SubagentRunner.prototype.run).mockResolvedValueOnce({ status: "failed", retryable: true, error: "busy", stats })
        await handler.execute(config, single)
        const store = config.activityStore!
        const [activity] = store.list()
        expect(store.hasLiveRetryControl(activity.activityId)).toBe(true)
        vi.mocked(profiles.readApiProfiles).mockReturnValue([{ ...profile("original"), usedFor: ["act"] }])
        expect(await store.retry([activity.activityId])).toEqual([])
        expect(store.get(activity.activityId)?.retryUnavailableReason).toMatch(/original/)
        expect(SubagentRunner.prototype.run).toHaveBeenCalledTimes(1)
    })

    it("restores the original binding ahead of changed YAML and refuses a same-name replacement on reopen", async () => {
        const config = task()
        vi.mocked(SubagentRunner.prototype.run).mockResolvedValueOnce({ status: "failed", retryable: true, error: "busy", stats })
        await new UseSubagentToolHandler().execute(config, single)
        const [activity] = config.activityStore!.list()
        expect(activity.retryRecipe?.profileName).toBe("original")
        vi.mocked(agents.resolveAgentConfig).mockResolvedValue({
            config: { ...reviewer, profile: "other" },
            source: "project",
            path: "fixture.yaml",
        })
        vi.spyOn(TaskActivityRowStore, "open").mockResolvedValue({
            readRecent: async () => [structuredClone(activity)],
            upsert: async () => {},
        } as unknown as TaskActivityRowStore)
        const reopen = async () => {
            const store = new TaskActivityStore("parent", new TaskActivityPersistence("parent"))
            await store.hydrate()
            return task(store)
        }
        const valid = await reopen()
        expect(await restoreSubagentActivityRetry(valid, activity.activityId)).toBe(true)
        expect(vi.mocked(api.buildApiHandlerFromProfile).mock.calls.at(-1)?.[2].id).toBe("original")
        vi.mocked(profiles.readApiProfiles).mockReturnValue([profile("replacement", "original"), profile("other")])
        const replaced = await reopen()
        expect(await restoreSubagentActivityRetry(replaced, activity.activityId)).toBe(false)
        expect(replaced.activityStore?.get(activity.activityId)?.retryUnavailableReason).toMatch(/original/)
        expect(api.buildApiHandlerFromProfile).toHaveBeenCalledTimes(2)
        expect(replaced.services.stateManager.resolveApiConfiguration).not.toHaveBeenCalled()
        await valid.activityStore?.waitForPersistence()
        await replaced.activityStore?.waitForPersistence()
    })
})
