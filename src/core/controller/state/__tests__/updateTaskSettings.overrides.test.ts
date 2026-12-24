import { createSessionFixture } from "@core/task/session/__fixtures__/active-task-session"
import type { ApiConfiguration } from "@shared/api"
import { ApiProfile } from "@shared/proto/dline/profile"
import { UpdateTaskSettingsRequest } from "@shared/proto/dline/state"
import { NewTaskRequest } from "@shared/proto/dline/task"
import { createTaskCapabilityToggles, serializeTaskCapabilityToggles } from "@shared/TaskCapabilityToggles"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../.."
import { newTask } from "../../task/newTask"
import { updateTaskSettings } from "../updateTaskSettings"

const { findEnabledProfileByName, getProfileModelInfo, readApiProfiles, resolveTaskProfile } = vi.hoisted(() => ({
    findEnabledProfileByName: vi.fn(),
    getProfileModelInfo: vi.fn(),
    readApiProfiles: vi.fn(),
    resolveTaskProfile: vi.fn((profile: unknown) => profile),
}))

// Plain-text task creation needs neither a resource binding nor a workspace catalog.
vi.mock("@core/input-semantics/OpeningDocumentBinding", () => ({ preflightOpeningDocument: vi.fn() }))
vi.mock("../../slash/input-semantic-catalog", () => ({ inputSemanticCatalogService: vi.fn() }))

vi.mock("@core/controller/file/getApiProfiles", () => ({
    findEnabledProfileByName,
    readApiProfiles,
}))

vi.mock("@core/api/model-info", () => ({
    getProfileModelInfo,
    resolveTaskProfile,
}))

function createOpenAiProfile() {
    return ApiProfile.create({
        id: "profile-1",
        name: "OpenAI profile",
        provider: "openai",
        modelId: "gpt-test",
        enabled: true,
        openai: {
            reasoning: { enableThinking: true, effort: "medium" },
            serviceTier: "default",
        },
    })
}

function createController() {
    const order: string[] = []
    const setTaskSettingsBatch = vi.fn()
    const setTaskSettings = vi.fn()
    const clearTaskSetting = vi.fn()
    const flushTaskSettings = vi.fn(async () => {
        order.push("flush")
    })
    const rebuildApiHandler = vi.fn(async () => {
        order.push("rebuild")
    })
    const flushPromptFreshnessInvalidation = vi.fn(async () => {
        order.push("freshness")
    })
    const postStateToWebview = vi.fn(async () => {
        order.push("post")
    })
    const resolveApiConfiguration = vi.fn(() => ({
        configuration: {
            planModeProfileId: "profile-1",
            planModeProfile: "OpenAI profile",
            actModeProfileId: "profile-1",
            actModeProfile: "OpenAI profile",
        } as ApiConfiguration,
        sources: {},
        usedFallback: false,
    }))
    const controller = {
        stateManager: {
            setTaskSettingsBatch,
            setTaskSettings,
            clearTaskSetting,
            flushTaskSettings,
            resolveApiConfiguration,
            getGlobalSettingsKey: vi.fn((key: string) => {
                if (key === "autoApprovalSettings") return { actions: {} }
                if (key === "browserSettings") return { viewport: { width: 900, height: 600 } }
                if (key === "mode") return "act"
                return undefined
            }),
            getSettingsKeyForTask: vi.fn((key: string) => (key === "mode" ? "act" : undefined)),
        },
        syncTaskMcp: vi.fn(),
        task: createSessionFixture({
            taskId: "task-1",
            owners: {
                api: { rebuild: rebuildApiHandler },
                prompt: { flush: flushPromptFreshnessInvalidation },
            },
        }),
        restartAccountUsagePolling: vi.fn(),
        postStateToWebview,
    } as unknown as Controller

    return {
        clearTaskSetting,
        controller,
        flushTaskSettings,
        flushPromptFreshnessInvalidation,
        resolveApiConfiguration,
        order,
        postStateToWebview,
        rebuildApiHandler,
        setTaskSettings,
        setTaskSettingsBatch,
    }
}

beforeEach(() => {
    findEnabledProfileByName.mockReset()
    getProfileModelInfo.mockReset()
    readApiProfiles.mockReset()
    findEnabledProfileByName.mockReturnValue(createOpenAiProfile())
    readApiProfiles.mockReturnValue([createOpenAiProfile()])
    getProfileModelInfo.mockReturnValue({
        capabilities: {
            thinking: {
                supported: true,
                mode: "effort",
                effortLevels: ["none", "low", "medium", "high"],
                maxBudget: 8_192,
            },
        },
    })
})

afterEach(() => vi.restoreAllMocks())

describe("updateTaskSettings Task runtime overrides", () => {
    it("switches only the active mode, keeps the stored reasoning override, and restores inheritance on an explicit empty ID", async () => {
        const fixture = createController()
        fixture.resolveApiConfiguration.mockReturnValue({
            configuration: { actModeProfileId: "profile-1", actModeReasoningOverride: { kind: "effort", effort: "high" } },
            sources: {},
            usedFallback: false,
        })
        getProfileModelInfo.mockReturnValue({ capabilities: { supportsReasoning: false } })
        const change = (actModeModelOverride: string) => {
            const request = UpdateTaskSettingsRequest.create({ taskId: "task-1", settings: { actModeModelOverride } })
            return updateTaskSettings(
                fixture.controller,
                UpdateTaskSettingsRequest.decode(UpdateTaskSettingsRequest.encode(request).finish()),
            )
        }
        await expect(change("   ")).rejects.toThrow()
        await expect(change("invalid\nmodel")).rejects.toThrow()
        expect(fixture.order).toEqual([])
        expect(fixture.setTaskSettings).not.toHaveBeenCalled()
        await change("org/private-model:latest")
        expect(fixture.setTaskSettings.mock.calls).toEqual([["task-1", "actModeModelOverride", "org/private-model:latest"]])
        expect(fixture.clearTaskSetting).not.toHaveBeenCalledWith("task-1", "actModeReasoningOverrideKind")
        expect(fixture.rebuildApiHandler).toHaveBeenCalledWith({ abortPrevious: false })
        await change("")
        expect(fixture.clearTaskSetting).toHaveBeenCalledWith("task-1", "actModeModelOverride")
        expect(fixture.order).toEqual(["flush", "rebuild", "post", "flush", "rebuild", "post"])
    })

    it("requires a writable session after promoting a history display before changing its model", async () => {
        const fixture = createController()
        const { controller } = fixture
        const opening = { taskId: "task-1" }
        const owner = controller.task
        const request = UpdateTaskSettingsRequest.create({ taskId: opening.taskId, settings: { planModeModelOverride: "" } })
        let acquired = false
        Object.assign(controller, {
            task: undefined,
            currentOpening: () => opening,
            promoteHistoryDisplayForActivityControl: async (id: string, expected: unknown) => {
                if (id !== opening.taskId || expected !== opening) return false
                Object.assign(controller, { task: acquired ? owner : { ...owner, writable: false } })
                return true
            },
        })
        await expect(updateTaskSettings(controller, request)).rejects.toThrow()
        expect(fixture.clearTaskSetting).not.toHaveBeenCalled()
        expect(fixture.order).toEqual([])

        Object.assign(controller, { task: undefined })
        acquired = true
        await updateTaskSettings(controller, request)
        expect(fixture.clearTaskSetting).toHaveBeenCalledWith("task-1", "planModeModelOverride")
        expect(fixture.order).toEqual(["flush", "rebuild", "post"])
    })

    it("inherits the selected Profile and explicit temporary runtime settings when starting a task", async () => {
        const initTask = vi.fn<Controller["initTask"]>().mockResolvedValue("created")
        const { controller } = createController()
        await newTask(
            Object.assign(controller, { initTask }),
            NewTaskRequest.create({
                text: "next",
                taskSettings: {
                    actModeProfile: "chosen",
                    actModeModelOverride: "temporary",
                    planModeModelOverride: "other",
                    planModeReasoningOverrideKind: "budget",
                    planModeThinkingBudgetTokens: 2048,
                    actModeReasoningOverrideKind: "effort",
                    actModeReasoningOverrideEffort: "high",
                    planModeServiceTierOverrideKind: "tier",
                    planModeServiceTierOverrideTier: "priority",
                },
            }),
        )
        const inherited = initTask.mock.calls[0][4]
        expect(inherited).toMatchObject({
            actModeProfile: "chosen",
            actModeModelOverride: "temporary",
            planModeModelOverride: "other",
            planModeReasoningOverrideKind: "budget",
            planModeThinkingBudgetTokens: 2048,
            actModeReasoningOverrideKind: "effort",
            actModeReasoningOverrideEffort: "high",
            planModeServiceTierOverrideKind: "tier",
            planModeServiceTierOverrideTier: "priority",
        })
    })

    it("refuses a stale model write from a different task before touching settings", async () => {
        const fixture = createController()
        await expect(
            updateTaskSettings(
                fixture.controller,
                UpdateTaskSettingsRequest.create({
                    taskId: "other",
                    settings: { planModeModelOverride: "" },
                }),
            ),
        ).rejects.toThrow()
        expect(fixture.clearTaskSetting).not.toHaveBeenCalled()
        expect(fixture.order).toEqual([])
    })

    it("validates, durably commits, and rebuilds the active handler exactly once", async () => {
        const fixture = createController()

        await updateTaskSettings(
            fixture.controller,
            UpdateTaskSettingsRequest.create({
                taskId: "task-1",
                settings: {
                    actModeReasoningOverrideKind: "effort",
                    actModeReasoningOverrideEffort: "high",
                    actModeServiceTierOverrideKind: "tier",
                    actModeServiceTierOverrideTier: "priority",
                },
            }),
        )

        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeReasoningOverrideKind", "effort")
        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeReasoningOverrideEffort", "high")
        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeServiceTierOverrideKind", "tier")
        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeServiceTierOverrideTier", "priority")
        expect(fixture.flushTaskSettings).toHaveBeenCalledOnce()
        expect(fixture.rebuildApiHandler).toHaveBeenCalledOnce()
        expect(fixture.rebuildApiHandler).toHaveBeenCalledWith({ abortPrevious: false })
        expect(fixture.order).toEqual(["flush", "rebuild", "post"])
    })

    it("aborts the in-flight request only when the Profile or mode changes", async () => {
        const profileFixture = createController()
        await updateTaskSettings(
            profileFixture.controller,
            UpdateTaskSettingsRequest.create({ taskId: "task-1", settings: { actModeProfile: "Other profile" } }),
        )
        expect(profileFixture.rebuildApiHandler).toHaveBeenCalledWith({ abortPrevious: true })
    })

    it("rejects a positive budget below the effective minimum before any durable mutation", async () => {
        const fixture = createController()
        getProfileModelInfo.mockReturnValue({ capabilities: { thinking: { supported: true, mode: "budget", minBudget: 17 } } })
        await expect(
            updateTaskSettings(
                fixture.controller,
                UpdateTaskSettingsRequest.create({
                    taskId: "task-1",
                    settings: { actModeReasoningOverrideKind: "budget", actModeThinkingBudgetTokens: 3 },
                }),
            ),
        ).rejects.toThrow()
        expect(fixture.setTaskSettings).not.toHaveBeenCalled()
        expect(fixture.setTaskSettingsBatch).not.toHaveBeenCalled()
        expect(fixture.flushTaskSettings).not.toHaveBeenCalled()
        expect(fixture.rebuildApiHandler).not.toHaveBeenCalled()
    })

    it("rejects an effort not declared by ModelInfo before any Task settings write", async () => {
        const fixture = createController()
        getProfileModelInfo.mockReturnValue({ capabilities: { supportsReasoning: true } })

        await expect(
            updateTaskSettings(
                fixture.controller,
                UpdateTaskSettingsRequest.create({
                    taskId: "task-1",
                    settings: {
                        actModeReasoningOverrideKind: "effort",
                        actModeReasoningOverrideEffort: "high",
                    },
                }),
            ),
        ).rejects.toThrow()

        expect(fixture.setTaskSettings).not.toHaveBeenCalled()
        expect(fixture.setTaskSettingsBatch).not.toHaveBeenCalled()
        expect(fixture.flushTaskSettings).not.toHaveBeenCalled()
        expect(fixture.rebuildApiHandler).not.toHaveBeenCalled()
    })

    it("uses the stable Profile ID when the compatibility name is stale", async () => {
        const fixture = createController()
        fixture.resolveApiConfiguration.mockReturnValue({
            configuration: {
                planModeProfileId: "profile-1",
                planModeProfile: "OpenAI profile",
                actModeProfileId: "profile-1",
                actModeProfile: "stale-profile-name",
            },
            sources: {},
            usedFallback: false,
        })
        findEnabledProfileByName.mockReturnValue(undefined)

        await updateTaskSettings(
            fixture.controller,
            UpdateTaskSettingsRequest.create({
                taskId: "task-1",
                settings: {
                    actModeReasoningOverrideKind: "effort",
                    actModeReasoningOverrideEffort: "low",
                    actModeServiceTierOverrideKind: "tier",
                    actModeServiceTierOverrideTier: "priority",
                },
            }),
        )

        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeReasoningOverrideEffort", "low")
        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeServiceTierOverrideTier", "priority")
        expect(fixture.rebuildApiHandler).toHaveBeenCalledOnce()
    })

    it("clears inherit fields and the legacy effort before one durable rebuild", async () => {
        const fixture = createController()

        await updateTaskSettings(
            fixture.controller,
            UpdateTaskSettingsRequest.create({
                taskId: "task-1",
                settings: {
                    planModeReasoningOverrideKind: "inherit",
                    planModeServiceTierOverrideKind: "inherit",
                },
            }),
        )

        for (const key of [
            "planModeReasoningOverrideKind",
            "planModeReasoningOverrideEffort",
            "planModeThinkingBudgetTokens",
            "planModeServiceTierOverrideKind",
            "planModeServiceTierOverrideTier",
        ]) {
            expect(fixture.clearTaskSetting).toHaveBeenCalledWith("task-1", key)
        }
        expect(fixture.flushTaskSettings).toHaveBeenCalledOnce()
        expect(fixture.rebuildApiHandler).toHaveBeenCalledOnce()
    })

    it("rejects unsupported reasoning before mutating Task settings", async () => {
        const fixture = createController()

        await expect(
            updateTaskSettings(
                fixture.controller,
                UpdateTaskSettingsRequest.create({
                    taskId: "task-1",
                    settings: {
                        actModeReasoningOverrideKind: "effort",
                        actModeReasoningOverrideEffort: "xhigh",
                    },
                }),
            ),
        ).rejects.toThrow()

        expect(fixture.setTaskSettings).not.toHaveBeenCalled()
        expect(fixture.setTaskSettingsBatch).not.toHaveBeenCalled()
        expect(fixture.flushTaskSettings).not.toHaveBeenCalled()
        expect(fixture.postStateToWebview).not.toHaveBeenCalled()
    })

    it("commits an override while another request can retain its captured handler", async () => {
        const fixture = createController()

        await updateTaskSettings(
            fixture.controller,
            UpdateTaskSettingsRequest.create({
                taskId: "task-1",
                settings: {
                    actModeServiceTierOverrideKind: "tier",
                    actModeServiceTierOverrideTier: "flex",
                },
            }),
        )

        expect(fixture.setTaskSettings).toHaveBeenCalledWith("task-1", "actModeServiceTierOverrideTier", "flex")
        expect(fixture.flushTaskSettings).toHaveBeenCalledOnce()
        expect(fixture.rebuildApiHandler).toHaveBeenCalledOnce()
        expect(fixture.rebuildApiHandler).toHaveBeenCalledWith({ abortPrevious: false })
        expect(fixture.postStateToWebview).toHaveBeenCalledOnce()
    })

    it("does not rebuild or publish when durable persistence fails", async () => {
        const fixture = createController()
        getProfileModelInfo.mockReturnValue({ capabilities: { thinking: { supported: true, mode: "budget", maxBudget: 8_192 } } })
        fixture.flushTaskSettings.mockRejectedValueOnce(new Error("durable Task write failed"))

        await expect(
            updateTaskSettings(
                fixture.controller,
                UpdateTaskSettingsRequest.create({
                    taskId: "task-1",
                    settings: {
                        actModeReasoningOverrideKind: "budget",
                        actModeThinkingBudgetTokens: 4_096,
                    },
                }),
            ),
        ).rejects.toThrow()
        expect(fixture.flushTaskSettings).toHaveBeenCalledWith("task-1")

        expect(fixture.rebuildApiHandler).not.toHaveBeenCalled()
        expect(fixture.postStateToWebview).not.toHaveBeenCalled()
    })

    it("re-evaluates the active Task after the complete capability snapshot is durable", async () => {
        const fixture = createController()
        const taskCapabilityToggles = serializeTaskCapabilityToggles(
            createTaskCapabilityToggles({
                localWorkflowToggles: { "e:/workspace/project/.agents/workflows/review.md": false },
                localSkillsToggles: { "e:/workspace/project/.agents/skills/review/SKILL.md": true },
                localSubagentsToggles: { "e:/workspace/project/.agents/subagents/reviewer.yaml": true },
                mcpServers: { docs: true },
            }),
        )

        await updateTaskSettings(
            fixture.controller,
            UpdateTaskSettingsRequest.create({ taskId: "task-1", settings: { taskCapabilityToggles } }),
        )

        expect(fixture.flushTaskSettings).toHaveBeenCalledWith("task-1")
        expect(fixture.controller.syncTaskMcp).toHaveBeenCalledOnce()
        expect(fixture.flushPromptFreshnessInvalidation).toHaveBeenCalledWith("task_capability_toggle")
        expect(fixture.order).toEqual(["flush", "freshness"])
        expect(fixture.postStateToWebview).not.toHaveBeenCalled()
    })

    it("does not re-evaluate the active Task when updating another Task capability snapshot", async () => {
        const fixture = createController()
        const taskCapabilityToggles = serializeTaskCapabilityToggles(createTaskCapabilityToggles({ mcpServers: { docs: false } }))

        await updateTaskSettings(
            fixture.controller,
            UpdateTaskSettingsRequest.create({ taskId: "task-2", settings: { taskCapabilityToggles } }),
        )

        expect(fixture.flushTaskSettings).toHaveBeenCalledWith("task-2")
        expect(fixture.flushPromptFreshnessInvalidation).not.toHaveBeenCalled()
        expect(fixture.order).toEqual(["flush", "post"])
    })
})
