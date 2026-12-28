import type { ModelCapabilities } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { describe, expect, it } from "vitest"
import { resolveProfileModelInfo } from "../profile-model-info"
import { withTaskModel } from "../task-model"

const models = {
    "source-model": {
        id: "source-model",
        capabilities: { contextWindow: 400_000, supportsImages: true, supportsTools: true },
    },
    "large-model": {
        id: "large-model",
        capabilities: { contextWindow: 1_000_000, maxTokens: 256_000, supportsImages: true, supportsTools: true },
    },
    "small-model": {
        id: "small-model",
        capabilities: { contextWindow: 128_000, supportsImages: false, supportsTools: true },
    },
}
const catalog = { models, defaultModelId: "source-model" } as Parameters<typeof resolveProfileModelInfo>[1]

function profileWith(capabilities: ModelCapabilities, modelId = "source-model"): ApiProfile {
    return ApiProfile.create({
        provider: "deepseek",
        modelId,
        deepseek: BaseProviderConfig.create({ capabilities }),
    })
}

function effective(profile: ApiProfile, modelId: string) {
    return resolveProfileModelInfo(withTaskModel(profile, modelId, catalog), catalog)
}

describe("withTaskModel", () => {
    it("returns the bound profile unchanged when the task inherits the Profile model", () => {
        const profile = profileWith({ contextWindow: 200_000 })
        expect(withTaskModel(profile, undefined, catalog)).toBe(profile)
        expect(withTaskModel(profile, "source-model", catalog)).toBe(profile)
    })

    it("keeps the configured context window when it is smaller than the borrowed model window", () => {
        const info = effective(profileWith({ contextWindow: 200_000, supportsImages: true }), "large-model")
        expect(info.capabilities?.contextWindow).toBe(200_000)
    })

    it("uses working defaults only when a borrowed model has no explicit limits", () => {
        expect(effective(profileWith({}), "large-model").capabilities).toMatchObject({
            contextWindow: 600_000,
            maxTokens: 128_000,
        })
        const profile = profileWith({ contextWindow: 900_000, maxTokens: 200_000 })
        expect(effective(profile, "large-model").capabilities).toMatchObject({ contextWindow: 900_000, maxTokens: 200_000 })
        const larger = profileWith({ contextWindow: 2_000_000, maxTokens: 300_000 })
        expect(effective(larger, "large-model").capabilities).toMatchObject({ contextWindow: 1_000_000, maxTokens: 256_000 })
    })

    it("uses the borrowed model window when the configured size is larger", () => {
        const info = effective(profileWith({ contextWindow: 2_000_000 }), "small-model")
        expect(info.capabilities?.contextWindow).toBe(128_000)
    })

    it("uses the borrowed model window when the small model is below the configured size", () => {
        const info = effective(profileWith({ contextWindow: 200_000 }), "small-model")
        expect(info.capabilities?.contextWindow).toBe(128_000)
    })

    it("drops a configured capability the borrowed model does not support and keeps a supported one", () => {
        const profile = profileWith({ contextWindow: 200_000, supportsImages: true, supportsTools: false })
        const small = effective(profile, "small-model")
        expect(small.capabilities?.supportsImages).toBe(false)
        expect(small.capabilities?.supportsTools).toBe(false)
        const large = effective(profile, "large-model")
        expect(large.capabilities?.supportsImages).toBe(true)
    })

    it("keeps configured overrides for an unlisted custom model", () => {
        const info = effective(profileWith({ contextWindow: 200_000, supportsImages: true }), "unlisted-custom")
        expect(info.capabilities?.contextWindow).toBe(200_000)
        expect(info.capabilities?.supportsImages).toBe(true)
    })

    it("does not carry a thinking preference to a model that declares none", () => {
        const profile = profileWith({ thinking: { supported: true, mode: "effort", effortLevels: ["high"] } })
        expect(effective(profile, "small-model").capabilities?.thinking).toBeUndefined()
    })
})
