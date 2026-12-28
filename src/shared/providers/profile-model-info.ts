import type { ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat, type ModelCapabilities, type ModelPricing, type ServerTool } from "@shared/proto/dline/models/metadata"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveAntigravityModel } from "./antigravity-model-info"
import { prioritizeApiFormat, resolveApiFormat } from "./api-format"
import { buildEffectiveModelInfo, type ProviderModelOverrides } from "./effective-model-info"
import { exactModel, selectedDeclaration } from "./model-declaration"
import { inheritModelInfo } from "./model-inheritance"
import { resolveSearchModel, supportsSearchOverride } from "./model-web-search"
import { resolveOpenAIModel, resolveOpenAIProviderModel } from "./openai-model-info"
import { type OpenCodeMode, type ProviderRegion, resolveCatalogProviderKey } from "./provider-catalog-key"
import { readProviderConfigField } from "./provider-config"
import type { ProviderModelsConfig } from "./types"

type ProviderConfigKey = {
    [K in keyof ApiProfile]-?: "capabilities" extends keyof NonNullable<ApiProfile[K]> ? K : never
}[keyof ApiProfile]

export const PROFILE_PROVIDER_KEYS: Partial<Record<string, Exclude<ProviderConfigKey, "modelInfo">>> = {
    aihubmix: "aihubmix",
    anthropic: "anthropic",
    asksage: "asksage",
    "azure-openai": "azureOpenai",
    baseten: "baseten",
    bedrock: "bedrock",
    "claude-code": "claudeCode",
    cline: "clineProvider",
    cerebras: "cerebras",
    deepseek: "deepseek",
    dify: "dify",
    doubao: "doubao",
    fireworks: "fireworks",
    gemini: "gemini",
    groq: "groq",
    hicap: "hicap",
    "huawei-cloud-maas": "huaweiCloudMaas",
    huggingface: "huggingface",
    litellm: "litellm",
    lmstudio: "lmstudio",
    minimax: "minimax",
    mistral: "mistral",
    moonshot: "moonshot",
    nebius: "nebius",
    nousResearch: "nousResearch",
    oca: "oca",
    ollama: "ollama",
    openai: "openai",
    "openai-codex": "openaiCodex",
    openrouter: "openrouter",
    qwen: "qwen",
    "qwen-code": "qwenCode",
    requesty: "requesty",
    sambanova: "sambanova",
    sapaicore: "sapaicore",
    together: "together",
    "vercel-ai-gateway": "vercelAiGateway",
    vertex: "vertex",
    "vscode-lm": "vscodeLm",
    wandb: "wandb",
    xai: "xai",
    "xai-grok": "xaiGrok",
    zai: "zai",
    opencode: "opencode",
    antigravity: "antigravity",
}

/**
 * Read the catalog-selecting option stored on a Profile.
 *
 * The generated proto flattens the config oneof into optional siblings, so the
 * mode is read from the OpenCode branch when that is the configured provider.
 */
function readOpenCodeMode(profile: ApiProfile): OpenCodeMode | undefined {
    const config = (profile as { opencode?: { mode?: unknown } }).opencode
    if (!config || profile.provider !== "opencode") return undefined
    // Numeric proto values: 1 Console, 2 Go, 3 Go Plus, 4 Go Teams. Unset and
    // unknown read as Console, the catalog every OpenCode Profile started with.
    switch (config.mode) {
        case 2:
            return "go"
        case 3:
            return "go-plus"
        case 4:
            return "go-teams"
        default:
            return "console"
    }
}

/**
 * Read the endpoint region stored on a Profile.
 *
 * Only providers that serve separate regional catalogs declare one, and an
 * absent or unknown value keeps the international catalog that such a Profile
 * started with.
 */
function readProviderRegion(profile: ApiProfile): ProviderRegion | undefined {
    if (profile.provider !== "qwen" && profile.provider !== "zai" && profile.provider !== "moonshot") return undefined
    const config = profile[PROFILE_PROVIDER_KEYS[profile.provider] as keyof ApiProfile] as
        | { qwenApiLine?: unknown; zaiApiLine?: unknown; moonshotApiLine?: unknown }
        | undefined
    const line =
        profile.provider === "qwen"
            ? config?.qwenApiLine
            : profile.provider === "zai"
              ? config?.zaiApiLine
              : config?.moonshotApiLine
    return line === "china" ? "mainland" : undefined
}

/**
 * Resolve the registry key whose catalog this Profile reads.
 *
 * A provider that selects its catalog by an option (the OpenCode billing mode,
 * or a regional endpoint) resolves through the shared key function, so the
 * handler, the settings UI and the usage adapter cannot disagree about which
 * catalog a Profile names.
 */
export function resolveProfileCatalogKey(profile: ApiProfile): string {
    return resolveCatalogProviderKey({
        provider: profile.provider,
        opencodeMode: readOpenCodeMode(profile),
        region: readProviderRegion(profile),
    })
}

/**
 * Check whether an unknown value is a plain object.
 *
 * @param value Value to inspect.
 * @returns True when the value can be read as an object record.
 */

function isObject(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Extract provider capability and pricing overrides from a profile field.
 *
 * @param value Provider-specific config value from ApiProfile.
 * @returns ModelInfo override fields stored in provider config.
 */

function readOverrides(value: unknown): ProviderModelOverrides {
    if (!isObject(value)) {
        return {}
    }

    // The server-tool declaration is stripped inside buildEffectiveModelInfo, so
    // every consumer of these overrides shares one rule.
    const capabilityValue = readProviderConfigField(value, "capabilities")
    const capabilities = isObject(capabilityValue) ? (capabilityValue as ModelCapabilities) : undefined

    const pricingValue = readProviderConfigField(value, "pricing")
    const pricing = isObject(pricingValue) ? (pricingValue as ModelPricing) : undefined
    // The 1M long-context option is enabled by default; only an explicit false disables it.
    // Keeps TaskHeader/runtime display consistent with the provider UI and API handlers.
    const enableLongContext = readProviderConfigField(value, "enableLongContext") !== false
    const pricingTierValue = readProviderConfigField(value, "pricingTiersEnabled")
    const pricingTiersEnabled = typeof pricingTierValue === "boolean" ? pricingTierValue : undefined

    return { capabilities, pricing, enableLongContext, pricingTiersEnabled }
}

/**
 * Resolve provider-specific capability and pricing overrides for a profile.
 *
 * @param profile Profile containing provider-specific config.
 * @returns Provider model override fields.
 */

export function resolveProfileOverrides(profile: ApiProfile): ProviderModelOverrides {
    const providerKey = PROFILE_PROVIDER_KEYS[profile.provider]

    const overrides = providerKey ? readOverrides(profile[providerKey]) : {}
    // The legacy local-provider fields are strings and describe context only. An empty proto string is not zero.
    const legacy =
        profile.provider === "ollama"
            ? profile.ollama?.ollamaApiOptionsCtxNum
            : profile.provider === "lmstudio"
              ? profile.lmstudio?.lmStudioNumCtx
              : undefined
    if (legacy && overrides.capabilities?.contextWindow === undefined) {
        const contextWindow = Number(legacy)
        if (Number.isSafeInteger(contextWindow) && contextWindow > 0) {
            return { ...overrides, capabilities: { ...overrides.capabilities, contextWindow } }
        }
    }
    return overrides
}

/** Read the API protocol selected by a provider Profile. */
function resolveProfileApiFormat(profile: ApiProfile): ApiFormat | undefined {
    const providerKey = PROFILE_PROVIDER_KEYS[profile.provider]
    if (!providerKey) return undefined

    const config = profile[providerKey]
    if (!isObject(config)) return undefined

    const configuredValue = readProviderConfigField(config, "apiFormat")
    if (typeof configuredValue === "number" && configuredValue !== ApiFormat.UNRECOGNIZED) {
        return configuredValue as ApiFormat
    }
    return undefined
}

/**
 * Read the hosted server tools this profile switched off.
 *
 * An absent list means the profile follows whatever the model declares, so a
 * provider without the switch keeps every hosted capability its model offers.
 */
export function resolveProfileDisabledServerTools(profile: ApiProfile): readonly ServerTool[] | undefined {
    const providerKey = PROFILE_PROVIDER_KEYS[profile.provider]
    if (!providerKey) return undefined

    const config = profile[providerKey]
    if (!isObject(config)) return undefined

    const disabled = readProviderConfigField(config, "disabledServerTools")
    return Array.isArray(disabled) ? (disabled as ServerTool[]) : undefined
}

/**
 * Resolve the selected model id from profile and provider registry metadata.
 *
 * @param profile Profile containing model selection.
 * @param providerModels Optional registry metadata for the provider.
 * @returns Effective selected model id.
 */

export function resolveProfileModelId(
    profile: ApiProfile,
    providerModels?: Pick<ProviderModelsConfig, "defaultModelId">,
): string {
    return profile.modelId || profile.modelInfo?.id || providerModels?.defaultModelId || ""
}

/**
 * Consume the factory's final metadata without reapplying registry or Profile overrides.
 * Direct handler construction falls back only to the selected catalog identity; an
 * explicit unknown selection never borrows the provider's default declaration.
 */
export function resolveRuntimeModel(
    profile: ApiProfile,
    providerModels?: Pick<ProviderModelsConfig, "models" | "defaultModelId">,
): { id: string; info: ModelInfo } {
    const id = resolveProfileModelId(profile, providerModels)
    const matchingInfo = profile.modelInfo?.id === id ? profile.modelInfo : undefined
    if (matchingInfo) return { id, info: matchingInfo }
    const declaration = exactModel(providerModels?.models, id)
    const overrides = resolveProfileOverrides(profile)
    if (!declaration && !overrides.capabilities && !overrides.pricing && profile.provider !== "ollama") {
        return { id, info: { id } }
    }
    return { id, info: resolveProfileModelInfo(profile, providerModels) }
}

/** Resolve the selected declaration before applying working defaults or Profile edits. */
export function profileModelBase(
    profile: ApiProfile,
    providerModels?: Pick<ProviderModelsConfig, "models" | "defaultModelId">,
): ModelInfo {
    const modelId = resolveProfileModelId(profile, providerModels)

    const registryModel = exactModel(providerModels?.models, modelId)

    const configuredBaseId =
        profile.provider === "bedrock" && profile.bedrock?.awsBedrockCustomSelected
            ? profile.bedrock.awsBedrockCustomModelBaseId
            : undefined
    const configuredBase = configuredBaseId ? exactModel(providerModels?.models, configuredBaseId) : undefined
    const matchingModel = profile.modelInfo?.id === modelId ? profile.modelInfo : undefined
    const selected =
        !registryModel && configuredBase
            ? configuredBase
            : selectedDeclaration(resolveProfileCatalogKey(profile), modelId, providerModels?.models, matchingModel)
    const selectedBase =
        profile.provider !== "openai" && supportsSearchOverride(profile.provider)
            ? resolveSearchModel(selected ?? { id: modelId }, matchingModel)
            : selected
    const models = providerModels?.models ?? {}
    const baseModel =
        profile.provider === "openai"
            ? resolveSearchModel(resolveOpenAIProviderModel(modelId, selectedBase, models), matchingModel)
            : profile.provider === "openai-codex"
              ? resolveOpenAIModel(modelId, selectedBase, models)
              : profile.provider === "anthropic" || profile.provider === "claude-code"
                ? inheritModelInfo(modelId, selectedBase, models, "claude")
                : profile.provider === "antigravity"
                  ? resolveAntigravityModel(modelId, selectedBase)
                  : selectedBase

    return baseModel ?? { id: modelId }
}

/** Apply working defaults exactly once, while preserving the original catalog and Profile. */
export function resolveProfileModelInfo(
    profile: ApiProfile,
    providerModels?: Pick<ProviderModelsConfig, "models" | "defaultModelId">,
): ModelInfo {
    const modelId = resolveProfileModelId(profile, providerModels)
    const baseModel = profileModelBase(profile, providerModels)
    const modelInfo = buildEffectiveModelInfo(modelId || baseModel.id, baseModel, {
        ...resolveProfileOverrides(profile),
        preferContextWindowTier: profile.provider === "anthropic",
        contextWindowTiersEnabled:
            profile.provider === "anthropic" && exactModel(providerModels?.models, modelId)
                ? Boolean(baseModel.capabilities?.contextWindowTiers?.length)
                : undefined,
    })
    // /api/tags has no window. This is the local runtime fallback, not a limit on a borrowed model.
    if (profile.provider === "ollama" && modelInfo.capabilities?.contextWindow === undefined) {
        modelInfo.capabilities = { ...modelInfo.capabilities, contextWindow: 32_768 }
    }
    const configuredApiFormat = resolveProfileApiFormat(profile)
    if (configuredApiFormat === undefined) return modelInfo

    const activeApiFormat = resolveApiFormat(configuredApiFormat, modelInfo, modelInfo.apiFormats?.[0] ?? configuredApiFormat)
    return prioritizeApiFormat(modelInfo, activeApiFormat)
}
