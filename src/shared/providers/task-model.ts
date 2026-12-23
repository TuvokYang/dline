import type { ApiConfiguration } from "@shared/api"
import type { ApiProfile } from "@shared/proto/dline/profile"
import type { Mode } from "@shared/storage/types"
import { PROFILE_PROVIDER_KEYS, resolveProfileModelId } from "./profile-model-info"

/** A catalog is a source of suggestions, not a list of all IDs accepted by a connection. */
export function validTaskModel(id: string): boolean {
    return id.length > 0 && id === id.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(id)
}

export function taskModelId(configuration: ApiConfiguration | undefined, mode: Mode): string | undefined {
    return mode === "plan" ? configuration?.planModeModelOverride : configuration?.actModeModelOverride
}

/** Keep connection and transport settings, but never move a model's local metadata to another ID. */
export function withTaskModel(profile: ApiProfile, modelId: string | undefined): ApiProfile {
    if (!modelId || modelId === resolveProfileModelId(profile)) return profile
    const selected = { ...profile, modelId, modelInfo: undefined }
    const key = PROFILE_PROVIDER_KEYS[profile.provider]
    const config = key && profile[key]
    if (!key || !config || typeof config !== "object") return selected
    return {
        ...selected,
        [key]: {
            ...config,
            // ACP otherwise ignores an explicit ID absent from the session's advertised presets.
            customModelEnabled: profile.provider === "antigravity",
            pricing: undefined,
            capabilities: undefined,
            reasoning: undefined,
            ...(profile.provider === "opencode" && { model: undefined }),
            ...(profile.provider === "bedrock" && { awsBedrockCustomSelected: false, awsBedrockCustomModelBaseId: undefined }),
        },
    }
}
