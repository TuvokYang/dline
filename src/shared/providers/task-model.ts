import type { ApiConfiguration } from "@shared/api"
import type { ModelCapabilities } from "@shared/proto/dline/models/metadata"
import type { ApiProfile } from "@shared/proto/dline/profile"
import type { Mode } from "@shared/storage/types"
import { selectContextTier } from "./effective-model-info"
import {
    PROFILE_PROVIDER_KEYS,
    resolveProfileModelId,
    resolveProfileModelInfo,
    resolveProfileOverrides,
} from "./profile-model-info"
import { readProviderConfigField } from "./provider-config"
import type { ProviderModelsConfig } from "./types"

/** A catalog is a source of suggestions, not a list of all IDs accepted by a connection. */
export function validTaskModel(id: string): boolean {
    return id.length > 0 && id === id.trim() && !/[\p{Cc}\p{Zl}\p{Zp}]/u.test(id)
}

export function taskModelId(configuration: ApiConfiguration | undefined, mode: Mode): string | undefined {
    return mode === "plan" ? configuration?.planModeModelOverride : configuration?.actModeModelOverride
}

export type TaskProviderModels = Pick<ProviderModelsConfig, "models" | "defaultModelId">

const CAPABILITY_FLAGS = [
    "supportsImages",
    "supportsPromptCache",
    "supportsTools",
    "supportsBrowserAction",
    "supportsReasoning",
    "supportsStreaming",
    "supportsGlobalEndpoint",
    "supportsForcedToolUse",
] as const

/** Declarations that tell a known model apart from an unlisted custom ID. */
const DECLARED_LIMIT_FIELDS = [
    "supportsImages",
    "supportsTools",
    "supportsBrowserAction",
    "supportsReasoning",
    "supportsStreaming",
    "supportsGlobalEndpoint",
    "supportsForcedToolUse",
] as const

/**
 * Keep connection and transport settings, but never move a model's local metadata to another ID.
 *
 * Configured capability overrides still belong to the user, so they follow the borrowed model
 * within what that model declares: the context window is the smaller of the configured and the
 * model window, and a capability the model does not declare is not enabled. The stored Profile
 * itself is never modified here; only this runtime-only clone is.
 */
export function withTaskModel(profile: ApiProfile, modelId: string | undefined, providerModels?: TaskProviderModels): ApiProfile {
    if (!modelId || modelId === resolveProfileModelId(profile)) return profile
    const selected = { ...profile, modelId, modelInfo: undefined }
    const key = PROFILE_PROVIDER_KEYS[profile.provider]
    const config = key && profile[key]
    if (!key || !config || typeof config !== "object") return selected
    const enableLongContext = readProviderConfigField(config, "enableLongContext") !== false
    const capabilities = configuredCapabilities(profile, selected, providerModels, enableLongContext)
    return {
        ...selected,
        [key]: {
            ...config,
            // ACP otherwise ignores an explicit ID absent from the session's advertised presets.
            customModelEnabled: profile.provider === "antigravity",
            pricing: undefined,
            capabilities,
            reasoning: undefined,
            ...(profile.provider === "opencode" && { model: undefined }),
            ...(profile.provider === "bedrock" && { awsBedrockCustomSelected: false, awsBedrockCustomModelBaseId: undefined }),
        },
    }
}

/** Configured capability overrides carried to the borrowed model, clamped to what it declares. */
function configuredCapabilities(
    profile: ApiProfile,
    selected: ApiProfile,
    providerModels: TaskProviderModels | undefined,
    enableLongContext: boolean,
): ModelCapabilities | undefined {
    const overrides = resolveProfileOverrides(profile).capabilities
    if (!overrides) return undefined
    if (!providerModels) return overrides
    const target = resolveProfileModelInfo(withoutCapabilityOverrides(selected), providerModels).capabilities
    return reconcileCapabilities(overrides, target, enableLongContext)
}

/** A Profile clone whose capability overrides are dropped, so its model resolves to catalog truth. */
function withoutCapabilityOverrides(profile: ApiProfile): ApiProfile {
    const key = PROFILE_PROVIDER_KEYS[profile.provider]
    const config = key ? (profile[key] as Record<string, unknown> | undefined) : undefined
    if (!key || !config || typeof config !== "object") return profile
    const nested = config.model
    return {
        ...profile,
        [key]: {
            ...config,
            capabilities: undefined,
            ...(nested && typeof nested === "object" && !Array.isArray(nested)
                ? { model: { ...(nested as Record<string, unknown>), capabilities: undefined } }
                : {}),
        },
    } as ApiProfile
}

function reconcileCapabilities(
    configured: ModelCapabilities,
    target: ModelCapabilities | undefined,
    enableLongContext: boolean,
): ModelCapabilities {
    if (!declaresModelLimits(target)) return configured
    // Thinking support is owned by the model, so a preference configured for another model is not carried over.
    const { thinking: _configuredThinking, contextWindowTiers: configuredTiers, ...kept } = configured
    const reconciled: ModelCapabilities = { ...kept }
    const window = configuredContextWindow(configured, configuredTiers, enableLongContext)
    if (window !== undefined) {
        reconciled.contextWindow = target.contextWindow !== undefined ? Math.min(window, target.contextWindow) : window
        if (target.contextWindowTiers?.length) {
            reconciled.contextWindowTiers = target.contextWindowTiers.map((tier) => ({
                ...tier,
                ...(tier.contextWindow !== undefined ? { contextWindow: Math.min(tier.contextWindow, window) } : {}),
            }))
        }
    }
    if (configured.maxTokens !== undefined) {
        reconciled.maxTokens =
            target.maxTokens !== undefined ? Math.min(configured.maxTokens, target.maxTokens) : configured.maxTokens
    }
    for (const flag of CAPABILITY_FLAGS) {
        if (configured[flag] === true && target[flag] !== true) {
            delete reconciled[flag]
        }
    }
    return reconciled
}

function declaresModelLimits(capabilities: ModelCapabilities | undefined): capabilities is ModelCapabilities {
    if (!capabilities) return false
    return (
        capabilities.contextWindow !== undefined ||
        capabilities.maxTokens !== undefined ||
        capabilities.thinking !== undefined ||
        DECLARED_LIMIT_FIELDS.some((field) => capabilities[field] !== undefined)
    )
}

/** The context window a Profile configures for its own model, resolving a selected tier when one exists. */
function configuredContextWindow(
    configured: ModelCapabilities,
    configuredTiers: ModelCapabilities["contextWindowTiers"],
    enableLongContext: boolean,
): number | undefined {
    if (configuredTiers?.length) {
        const tier = selectContextTier({ ...configured, contextWindowTiers: configuredTiers }, enableLongContext)
        if (tier?.contextWindow !== undefined) return tier.contextWindow
    }
    return configured.contextWindow
}
