import type { ApiConfiguration } from "@shared/api"
import { ApiProfile } from "@shared/proto/dline/profile"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { OpenAiProviderConfig } from "@shared/proto/dline/provider/openai"
import { describe, expect, it } from "vitest"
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

describe("applyTaskRuntimeOverrides", () => {
    it("applies a stored reasoning override the selected model supports", () => {
        const runtime = applyTaskRuntimeOverrides(
            reasoningModel,
            { actModeReasoningOverride: { kind: "effort", effort: "high" } } as ApiConfiguration,
            "act",
        )
        expect(runtime.openai?.reasoning?.effort).toBe("high")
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
