import { strict as assert } from "node:assert"
import * as api from "@core/api"
import * as profileStore from "@core/controller/file/getApiProfiles"
import type { TaskConfig } from "@core/task/tools/types/TaskConfig"
import type { ApiConfiguration } from "@shared/api"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { DlineDefaultTool } from "@/shared/tools"
import { taskApiResolver } from "@/test/task-api-resolver"
import { planSubagentBatch } from "../SubagentBatchPlanner"
import { SUBAGENT_DEFAULT_ALLOWED_TOOLS, SUBAGENT_SYSTEM_SUFFIX, SubagentBuilder } from "../SubagentBuilder"
import { checkSubagentProfile } from "../SubagentProfile"

vi.mock("@core/api", async () => (await import("./SubagentProvider.fixture")).createProviderFactories())

const reviewer = { name: "reviewer", description: "Review", tools: [DlineDefaultTool.FILE_READ], systemPrompt: "Review" }

/**
 * Create the minimal task config needed by SubagentBuilder tests.
 *
 * @param mode Current global mode returned by state manager.
 * @param provider Current act and plan profile name.
 * @returns TaskConfig test double.
 */
function createTaskConfig(
    mode: "act" | "plan",
    provider: string,
    actModeReasoningOverride?: ApiConfiguration["actModeReasoningOverride"],
    actModeServiceTierOverride?: ApiConfiguration["actModeServiceTierOverride"],
    actModeProfileId?: string,
    actModeModelOverride?: string,
): TaskConfig {
    return {
        taskId: "task-1",
        ulid: "ulid-123",
        services: {
            stateManager: {
                getGlobalSettingsKey: (key: string) => (key === "mode" ? mode : undefined),
                getRequestDefaults: () => ({ workspaceId: "workspace", requestTimeoutMs: 45000, streamIdleTimeoutSeconds: 90 }),
                resolveApiConfiguration: taskApiResolver("task-1", {
                    configuration: {
                        actModeProfileId,
                        actModeModelOverride,
                        actModeProfile: provider,
                        planModeProfile: provider,
                        actModeReasoningOverride,
                        actModeServiceTierOverride,
                    },
                    sources: { actModeProfile: "task", planModeProfile: "task" },
                    usedFallback: false,
                }),
            },
        },
    } as unknown as TaskConfig
}

describe("SubagentBuilder", () => {
    beforeEach(() => {
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([])
    })

    afterEach(() => {
        vi.restoreAllMocks()
    })

    it("uses cached config profile when it supports subagents", () => {
        const agentConfig = {
            name: "cached-agent",
            description: "cached description",
            tools: [DlineDefaultTool.LIST_FILES],
            profile: "subagent-profile",
            systemPrompt: "cached system prompt",
        }
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([
            { name: "subagent-profile", enabled: true, usedFor: ["subagents"] },
        ] as ReturnType<typeof profileStore.readApiProfiles>)

        const fakeHandler = { getModel: vi.fn(), createMessage: vi.fn() }
        const buildApiHandlerStub = vi.spyOn(api, "buildApiHandlerFromProfile").mockReturnValue(fakeHandler as never)

        const builder = new SubagentBuilder(createTaskConfig("act", "act-default-profile"), "cached-agent", agentConfig)

        assert.equal(buildApiHandlerStub.mock.calls.length, 1)
        const [effectiveApiConfig, selectedMode] = buildApiHandlerStub.mock.calls[0]
        assert.equal(selectedMode, "act")
        assert.equal((effectiveApiConfig as Record<string, unknown>).ulid, "ulid-123")
        assert.equal((effectiveApiConfig as Record<string, unknown>).actModeProfile, "subagent-profile")
        assert.equal(effectiveApiConfig.planModeProfile, undefined)
        assert.equal(builder.getProfileName(), "subagent-profile")

        assert.deepEqual(builder.getAllowedTools(), [DlineDefaultTool.LIST_FILES, DlineDefaultTool.ATTEMPT])
        const prompt = builder.buildSystemPrompt("generated system prompt")
        assert.match(prompt, /^generated system prompt/)
        assert.match(prompt, /# Subagent Custom Instructions/)
        assert.match(prompt, /cached system prompt/)
        assert.match(prompt, /# Agent Profile/)
        assert.match(prompt, /Name: cached-agent/)
        assert.match(prompt, /Description: cached description/)
        assert.match(prompt, /Plain assistant text cannot complete a subagent run/)
        assert.match(prompt, /attempt_completion/)
        assert.match(prompt, new RegExp(SUBAGENT_SYSTEM_SUFFIX.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    })

    it("keeps an explicit subagent Profile effort instead of applying the parent Task override", () => {
        const agentConfig = {
            name: "reviewer",
            description: "Reviews with an independent Profile",
            tools: [DlineDefaultTool.LIST_FILES],
            profile: "subagent-profile",
            systemPrompt: "Review carefully.",
        }
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([
            {
                id: "profile-child",
                name: "subagent-profile",
                provider: "openai",
                apiKey: "",
                modelId: "claude-opus-4-7",
                usedFor: ["subagents"],
                enabled: true,
                modelInfo: {
                    id: "claude-opus-4-7",
                    capabilities: {
                        supportsReasoning: true,
                        thinking: { supported: true, mode: "effort", effortLevels: ["low", "high"] },
                    },
                },
                openai: {
                    reasoning: { enableThinking: true, effort: "low" },
                    serviceTier: "default",
                    serviceTierEnabled: true,
                },
            },
        ] as ReturnType<typeof profileStore.readApiProfiles>)
        const buildApiHandlerStub = vi
            .spyOn(api, "buildApiHandlerFromProfile")
            .mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const serviceTierOverride = { kind: "tier", tier: "ultrafast" } as const
        const builder = new SubagentBuilder(
            createTaskConfig(
                "act",
                "parent-profile",
                { kind: "effort", effort: "max" },
                serviceTierOverride,
                "parent",
                "parent-only",
            ),
            "reviewer",
            agentConfig,
        )

        assert.deepEqual(builder.getReasoningConfig(), { enableThinking: true, effort: "low" })
        const [effectiveApiConfig] = buildApiHandlerStub.mock.calls[0]
        assert.equal(effectiveApiConfig.actModeProfile, "subagent-profile")
        assert.equal(effectiveApiConfig.actModeProfileId, "profile-child")
        assert.deepEqual(effectiveApiConfig, {
            actModeProfile: "subagent-profile",
            actModeProfileId: "profile-child",
            ulid: "ulid-123",
            workspaceId: "workspace",
            requestTimeoutMs: 45000,
            streamIdleTimeoutSeconds: 90,
        })
        assert.equal(buildApiHandlerStub.mock.calls[0][2].openai?.serviceTier, "default")
    })

    it("builds a configured OpenCode child without resolving the OpenAI parent or inheriting its tier", () => {
        const parent = createTaskConfig("act", "openai-parent", undefined, { kind: "tier", tier: "priority" })
        const resolveParent = vi.spyOn(parent.services.stateManager, "resolveApiConfiguration")
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([
            {
                id: "child",
                name: "OpenCode child",
                provider: "opencode",
                modelId: "child-model",
                opencode: {},
                enabled: true,
                usedFor: ["subagents"],
            },
        ] as ReturnType<typeof profileStore.readApiProfiles>)
        const create = vi.spyOn(api, "buildApiHandlerFromProfile").mockReturnValue({} as never)
        const builder = new SubagentBuilder(parent, reviewer.name, { ...reviewer, profile: "child" })
        expect(resolveParent).not.toHaveBeenCalled()
        expect(builder.getProfileName()).toBe("OpenCode child")
        const [configuration, mode, profile] = create.mock.calls[0]
        expect(mode).toBe("act")
        expect(profile).toMatchObject({ provider: "opencode", modelId: "child-model" })
        expect(configuration).not.toHaveProperty("actModeServiceTierOverride")
    })

    it("keeps an explicit subagent Profile budget when the parent Task uses an effort override", () => {
        const agentConfig = {
            name: "budget-reviewer",
            description: "Reviews with a fixed child budget",
            tools: [DlineDefaultTool.LIST_FILES],
            profile: "budget-profile",
            systemPrompt: "Review within the configured budget.",
        }
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([
            {
                id: "profile-budget",
                name: "budget-profile",
                provider: "anthropic",
                apiKey: "",
                modelId: "claude-sonnet-4-6",
                usedFor: ["subagents"],
                enabled: true,
                modelInfo: {
                    id: "claude-sonnet-4-6",
                    capabilities: {
                        supportsReasoning: true,
                        thinking: { supported: true, mode: "budget", maxBudget: 8_192 },
                    },
                },
                anthropic: { reasoning: { enableThinking: true, effort: "", thinkingBudget: 2_048 } },
            },
        ] as ReturnType<typeof profileStore.readApiProfiles>)
        vi.spyOn(api, "buildApiHandlerFromProfile").mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const builder = new SubagentBuilder(
            createTaskConfig("act", "parent-profile", { kind: "effort", effort: "high" }),
            "budget-reviewer",
            agentConfig,
        )

        assert.deepEqual(builder.getReasoningConfig(), { enableThinking: true, effort: "", thinkingBudget: 2_048 })
    })

    it("inherits all Act overrides in Plan mode only when the Profile is not specified", () => {
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([
            {
                id: "profile-parent",
                name: "openai-parent",
                provider: "openai",
                apiKey: "",
                modelId: "claude-opus-4-7",
                usedFor: ["act", "subagents"],
                enabled: true,
                modelInfo: {
                    id: "claude-opus-4-7",
                    capabilities: {
                        supportsReasoning: true,
                        thinking: { supported: true, mode: "effort", effortLevels: ["low", "high"] },
                    },
                },
                openai: {
                    reasoning: { enableThinking: true, effort: "low" },
                    serviceTier: "default",
                    serviceTierEnabled: true,
                },
            },
        ] as ReturnType<typeof profileStore.readApiProfiles>)
        const buildApiHandlerStub = vi
            .spyOn(api, "buildApiHandlerFromProfile")
            .mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const serviceTierOverride = { kind: "tier", tier: "flex" } as const
        const parent = createTaskConfig(
            "plan",
            "openai-parent",
            { kind: "effort", effort: "high" },
            serviceTierOverride,
            "profile-parent",
            "claude-opus-4-7",
        )
        const resolveParent = vi.spyOn(parent.services.stateManager, "resolveApiConfiguration")
        const builder = new SubagentBuilder(parent, reviewer.name, { ...reviewer, profile: null })
        assert.deepEqual(builder.getReasoningConfig(), { enableThinking: true, effort: "high", thinkingBudget: undefined })
        const [effectiveApiConfig, mode] = buildApiHandlerStub.mock.calls[0]
        expect(mode).toBe("act")
        expect(effectiveApiConfig.actModeModelOverride).toBe("claude-opus-4-7")
        assert.deepEqual(effectiveApiConfig.actModeReasoningOverride, { kind: "effort", effort: "high" })
        assert.deepEqual(effectiveApiConfig.actModeServiceTierOverride, serviceTierOverride)

        const explicit = new SubagentBuilder(parent, reviewer.name, { ...reviewer, profile: "profile-parent" })
        expect(explicit.getReasoningConfig()?.effort).toBe("low")
        const [independent] = buildApiHandlerStub.mock.calls[1]
        expect(independent.actModeProfileId).toBe("profile-parent")
        expect(independent).not.toHaveProperty("actModeModelOverride")
        expect(independent).not.toHaveProperty("actModeReasoningOverride")
        expect(independent).not.toHaveProperty("actModeServiceTierOverride")
        expect(resolveParent).toHaveBeenCalledTimes(1)
    })

    it("resolves the default Act binding by stable Profile ID when its display name is stale", () => {
        const parentProfile = {
            id: "profile-parent",
            name: "renamed-parent",
            provider: "anthropic",
            apiKey: "",
            modelId: "claude-opus-4-7",
            usedFor: ["act", "subagents"],
            enabled: true,
            modelInfo: {
                id: "claude-opus-4-7",
                capabilities: {
                    supportsReasoning: true,
                    thinking: { supported: true, mode: "effort", effortLevels: ["low", "high"] },
                },
            },
            anthropic: { reasoning: { enableThinking: true, effort: "low" } },
        }
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([parentProfile] as ReturnType<
            typeof profileStore.readApiProfiles
        >)
        const buildApiHandlerStub = vi
            .spyOn(api, "buildApiHandlerFromProfile")
            .mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const builder = new SubagentBuilder(createTaskConfig("act", "stale-parent-name", undefined, undefined, "profile-parent"))

        assert.deepEqual(builder.getReasoningConfig(), { enableThinking: true, effort: "low" })
        const [effectiveApiConfig, selectedMode, selectedProfile] = buildApiHandlerStub.mock.calls[0]
        assert.equal(selectedMode, "act")
        assert.equal(effectiveApiConfig.actModeProfile, "renamed-parent")
        assert.equal(effectiveApiConfig.actModeProfileId, "profile-parent")
        assert.equal(selectedProfile, parentProfile)
    })

    it.each([
        "deleted",
        "disabled",
        "plan-only",
        "duplicate",
    ])("rejects an explicit %s Profile without a parent lookup", (name) => {
        const parent = createTaskConfig("plan", "parent", undefined, undefined, "parent-id")
        const resolveParent = vi.spyOn(parent.services.stateManager, "resolveApiConfiguration")
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([
            { id: "parent-id", name: "parent", enabled: true, usedFor: ["act", "subagents"] },
            { id: "a", name: "duplicate", enabled: true, usedFor: ["subagents"] },
            { id: "b", name: "duplicate", enabled: true, usedFor: ["subagents"] },
            { id: "disabled", name: "disabled", enabled: false, usedFor: ["subagents"] },
            { id: "plan-only", name: "plan-only", enabled: true, usedFor: ["plan"] },
        ] as ReturnType<typeof profileStore.readApiProfiles>)
        const create = vi.spyOn(api, "buildApiHandlerFromProfile")
        const fallback = vi.spyOn(api, "buildApiHandler")
        expect(() => new SubagentBuilder(parent, reviewer.name, { ...reviewer, profile: name })).toThrow(
            /unavailable or not enabled for subagents/,
        )
        expect(resolveParent).not.toHaveBeenCalled()
        expect(create).not.toHaveBeenCalled()
        expect(fallback).not.toHaveBeenCalled()
    })

    it("uses defaults when no agent config is provided", () => {
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue([])
        vi.spyOn(api, "buildApiHandler").mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)
        const builder = new SubagentBuilder(createTaskConfig("act", "anthropic"))

        assert.deepEqual(builder.getAllowedTools(), SUBAGENT_DEFAULT_ALLOWED_TOOLS)
        const prompt = builder.buildSystemPrompt("generated prompt")
        assert.equal(prompt, `generated prompt\n\n${SUBAGENT_SYSTEM_SUFFIX}`)
    })

    it("rejects only the items with unusable bindings and honors an explicit item over the YAML Profile", async () => {
        const item = { agentName: "reviewer", task: "review", context: "test", prompt: "review" }
        vi.mocked(profileStore.readApiProfiles).mockReturnValue([
            { id: "child", name: "valid", enabled: true, usedFor: ["subagents"] },
        ] as ReturnType<typeof profileStore.readApiProfiles>)
        const plan = await planSubagentBatch({
            batchId: "batch",
            batchTimeoutSeconds: 30,
            items: [
                { ...item, index: 1 },
                { ...item, index: 2, profile: "valid" },
                { ...item, index: 3, profile: "missing" },
                { ...item, index: 4, agentName: "default" },
            ],
            resolvers: {
                resolveAgent: async (name) => (name === "default" ? undefined : { ...reviewer, profile: "disabled" }),
                checkProfile: checkSubagentProfile,
                listAgentNames: async () => ["reviewer"],
            },
        })
        expect(plan.rejected.map((entry) => entry.index)).toEqual([1, 3])
        expect(plan.planned.map((entry) => [entry.index, entry.agentConfig?.profile])).toEqual([
            [2, "valid"],
            [4, undefined],
        ])
    })

    it.each([
        [undefined, []],
        [null, []],
        ["missing-profile", []],
        ["disabled-profile", [{ name: "disabled-profile", enabled: false, usedFor: ["subagents"] }]],
        ["plan-only-profile", [{ name: "plan-only-profile", enabled: true, usedFor: ["plan"] }]],
    ] as const)("rejects generate_image without an available explicit subagent Profile: %s", (profile, profiles) => {
        vi.spyOn(profileStore, "readApiProfiles").mockReturnValue(
            profiles as unknown as ReturnType<typeof profileStore.readApiProfiles>,
        )

        expect(
            () =>
                new SubagentBuilder(createTaskConfig("act", "parent-profile"), "image-agent", {
                    name: "image-agent",
                    description: "image agent",
                    profile,
                    tools: [DlineDefaultTool.GENERATE_IMAGE],
                    systemPrompt: "",
                }),
        ).toThrow(/generate_image require an explicit API Profile|unavailable or not enabled for subagents/)
    })

    it("removes execute_command from the built-in default even when a legacy YAML still declares it", () => {
        const agentConfig = {
            name: "default",
            description: "legacy default",
            tools: [DlineDefaultTool.FILE_READ, DlineDefaultTool.BASH],
            systemPrompt: "legacy prompt",
        }
        vi.spyOn(api, "buildApiHandler").mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const builder = new SubagentBuilder(createTaskConfig("act", "anthropic"), "default", agentConfig)

        assert.deepEqual(builder.getAllowedTools(), [DlineDefaultTool.FILE_READ, DlineDefaultTool.ATTEMPT])
    })

    it("preserves explicitly configured execute_command for a named custom subagent", () => {
        const agentConfig = {
            name: "ops-reviewer",
            description: "custom reviewer",
            tools: [DlineDefaultTool.BASH],
            systemPrompt: "custom prompt",
        }
        vi.spyOn(api, "buildApiHandler").mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const builder = new SubagentBuilder(createTaskConfig("act", "anthropic"), "ops-reviewer", agentConfig)

        assert.deepEqual(builder.getAllowedTools(), [DlineDefaultTool.BASH, DlineDefaultTool.ATTEMPT])
    })

    it("degrades to the reporting tool when every configured tool was rejected", () => {
        const agentConfig = {
            name: "narrow-agent",
            description: "asked for tools policy forbids",
            tools: [],
            // The loader sets this when a written list was rejected in full.
            toolsExplicitlyNarrowed: true,
            systemPrompt: "narrow prompt",
        }
        vi.spyOn(api, "buildApiHandler").mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const builder = new SubagentBuilder(createTaskConfig("act", "anthropic"), "narrow-agent", agentConfig)

        // Inheriting the default allowlist here would grant read_file,
        // list_files, search_files and more to an author who asked for less.
        assert.deepEqual(builder.getAllowedTools(), [DlineDefaultTool.ATTEMPT])
    })

    it("still inherits the default allowlist when no tools were configured at all", () => {
        const agentConfig = {
            name: "inheriting-agent",
            description: "no tools field",
            tools: [],
            systemPrompt: "inheriting prompt",
        }
        vi.spyOn(api, "buildApiHandler").mockReturnValue({ getModel: vi.fn(), createMessage: vi.fn() } as never)

        const builder = new SubagentBuilder(createTaskConfig("act", "anthropic"), "inheriting-agent", agentConfig)

        assert.deepEqual(builder.getAllowedTools(), [
            DlineDefaultTool.FILE_READ,
            DlineDefaultTool.LIST_FILES,
            DlineDefaultTool.SEARCH,
            DlineDefaultTool.LIST_CODE_DEF,
            DlineDefaultTool.LOAD_SKILL,
            DlineDefaultTool.ATTEMPT,
        ])
    })
})
