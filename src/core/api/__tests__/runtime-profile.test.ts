import { normalizeApiProfile, serializeApiProfilesForStorage } from "@core/controller/file/getApiProfiles"
import type { ApiConfiguration } from "@shared/api"
import { ApiProfile } from "@shared/proto/dline/profile"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { OpenAiProviderConfig } from "@shared/proto/dline/provider/openai"
import { PROFILE_PROVIDER_KEYS } from "@shared/providers/profile-model-info"
import { PROVIDER_OPTIONS } from "@shared/providers/providers"
import { describe, expect, it } from "vitest"
import { buildApiHandlerFromProfile } from "../index"
import { applyTaskRuntimeOverrides } from "../runtime-profile"

const reasoningModel = ApiProfile.create({
    provider: "openai",
    modelId: "reasoning-model",
    modelInfo: {
        id: "reasoning-model",
        capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["high"] } },
    },
    openai: OpenAiProviderConfig.create({ customModelEnabled: true }),
})

describe("Profile limits", () => {
    it.each(["vscode-lm", "dify"])("uses %s local budgets without changing the host's image capability", (provider) => {
        const key = provider === "dify" ? "dify" : "vscodeLm"
        const profile = ApiProfile.fromJSON({
            provider,
            apiKey: "fixture",
            baseUrl: "https://example.invalid",
            [key]: { capabilities: { contextWindow: 24_000, maxTokens: 1024, supportsImages: false } },
        })
        const handler = buildApiHandlerFromProfile({}, "act", profile)
        expect(handler.getModel().info.capabilities).toMatchObject({
            contextWindow: 24_000,
            maxTokens: 1024,
            supportsImages: true,
        })
    })

    it.each(PROVIDER_OPTIONS)("keeps both explicit $value limits through the API and storage codecs", ({ value: provider }) => {
        const key = PROFILE_PROVIDER_KEYS[provider]
        if (!key) throw new Error(`Missing Profile config for ${provider}`)
        const profile = ApiProfile.fromJSON({
            id: `limits-${provider}`,
            name: provider,
            provider,
            modelId: "private-model",
            [key]: { capabilities: { contextWindow: 1_500_000, maxTokens: 180_000 } },
        })
        const incoming = ApiProfile.decode(ApiProfile.encode(profile).finish())
        const stored = serializeApiProfilesForStorage([incoming])[0]
        const runtime = applyTaskRuntimeOverrides(normalizeApiProfile(stored), {}, "act")
        expect(runtime.modelInfo?.capabilities).toMatchObject({ contextWindow: 1_500_000, maxTokens: 180_000 })
    })
})

describe("applyTaskRuntimeOverrides", () => {
    it("applies a zero budget to a migrated Profile without editing its catalog entry", () => {
        const profile = ApiProfile.create({
            provider: "gemini",
            modelId: "legacy-budget",
            modelInfo: {
                id: "legacy-budget",
                capabilities: { thinking: { supported: true, mode: "budget", canDisable: true } },
            },
        })
        const runtime = applyTaskRuntimeOverrides(
            profile,
            { planModeReasoningOverride: { kind: "budget", budgetTokens: 0 } },
            "plan",
        )
        expect(runtime.gemini?.reasoning).toMatchObject({ enableThinking: false, thinkingBudget: 0 })
        expect(profile.gemini).toBeUndefined()
    })

    it.each([
        "openai",
        "azure-openai",
        "opencode",
        "qwen",
        "oca",
        "antigravity",
    ])("budgets a two-million-token %s declaration exactly once across the factory and handler", (provider) => {
        const modelId = "private-deployment"
        const profile = ApiProfile.create({
            provider,
            modelId,
            modelInfo: { id: modelId, capabilities: { contextWindow: 2_000_000, maxTokens: 256_000 } },
        })
        const handler = buildApiHandlerFromProfile({}, "act", profile)
        expect(handler.getModel().info.capabilities).toMatchObject({ contextWindow: 1_200_000, maxTokens: 128_000 })
        expect(profile.modelInfo?.capabilities).toMatchObject({ contextWindow: 2_000_000, maxTokens: 256_000 })
    })

    it("applies a stored reasoning override the selected model supports", () => {
        const runtime = applyTaskRuntimeOverrides(
            reasoningModel,
            { actModeReasoningOverride: { kind: "effort", effort: "high" } } as ApiConfiguration,
            "act",
        )
        expect(runtime.openai?.reasoning?.effort).toBe("high")
    })

    it("clears an inherited persistent deadline when a Task-local effort override applies", () => {
        const persistentProfile = ApiProfile.create({
            provider: "openai",
            modelId: "persistent-model",
            modelInfo: {
                id: "persistent-model",
                capabilities: { thinking: { supported: true, mode: "effort", effortLevels: ["high"], canDisable: true } },
            },
            openai: OpenAiProviderConfig.create({
                customModelEnabled: true,
                reasoning: { enableThinking: true, persistentDeadline: "24h" },
            }),
        })
        const runtime = applyTaskRuntimeOverrides(
            persistentProfile,
            { actModeReasoningOverride: { kind: "effort", effort: "high" } } as ApiConfiguration,
            "act",
        )
        expect(runtime.openai?.reasoning?.effort).toBe("high")
        expect(runtime.openai?.reasoning?.persistentDeadline).toBeUndefined()
    })

    it("skips a stored reasoning override the borrowed model does not support without failing the request", () => {
        const plainProfile = ApiProfile.create({
            provider: "deepseek",
            modelId: "deepseek-model",
            deepseek: BaseProviderConfig.create(),
        })
        const runtime = applyTaskRuntimeOverrides(
            plainProfile,
            {
                actModeModelOverride: "unknown-target",
                actModeReasoningOverride: { kind: "effort", effort: "high" },
            } as ApiConfiguration,
            "act",
        )
        expect(runtime.modelId).toBe("unknown-target")
        expect(runtime.deepseek?.reasoning).toBeUndefined()
    })
})
