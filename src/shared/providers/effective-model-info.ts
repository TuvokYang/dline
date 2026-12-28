import type { ModelInfo } from "@shared/proto/dline/models"
import type { ContextWindowTier, ModelCapabilities, ModelPricing } from "@shared/proto/dline/models/metadata"

export interface ProviderModelOverrides {
    capabilities?: ModelCapabilities
    pricing?: ModelPricing
    enableLongContext?: boolean
    pricingTiersEnabled?: boolean
    preferContextWindowTier?: boolean
    contextWindowTiersEnabled?: boolean
    /** A handler may still need to merge reasoning or pricing into an already budgeted runtime selection. */
    limitSource?: "declaration" | "runtime"
}

/**
 * Merge provider override fields while dropping generated undefined values.
 *
 * @param base Existing provider override object.
 * @param updates Partial override update from the UI.
 * @returns Merged override object without undefined-valued keys.
 */
export function mergeDefined<T extends object>(base: T | undefined, updates: Partial<T>): Partial<T> {
    const baseEntries = Object.entries(base ?? {}).filter(([, value]) => value !== undefined)
    const updateEntries = Object.entries(updates).filter(([, value]) => value !== undefined)
    return Object.fromEntries([...baseEntries, ...updateEntries]) as Partial<T>
}

/**
 * Merge provider capability overrides without preserving undefined fields.
 *
 * @param base Existing provider capability overrides.
 * @param updates Partial capability updates.
 * @returns Merged capability overrides.
 */
export function mergeCapabilities(base: ModelCapabilities | undefined, updates: Partial<ModelCapabilities>): ModelCapabilities {
    const merged = mergeDefined(base, updates) as ModelCapabilities
    if (base?.thinking || updates.thinking) {
        const thinking = mergeDefined(base?.thinking, updates.thinking ?? {}) as NonNullable<ModelCapabilities["thinking"]>
        merged.thinking = {
            ...thinking,
            ...(thinking.effortLevels !== undefined ? { effortLevels: [...thinking.effortLevels] } : {}),
        }
    }
    return merged
}

/** Empty limit inputs remove the override. Catalog merges must still preserve explicit zeroes. */
export function editCapabilities(base: ModelCapabilities | undefined, edits: Partial<ModelCapabilities>): ModelCapabilities {
    const next = mergeCapabilities(base, edits)
    for (const field of ["contextWindow", "maxTokens"] as const) {
        if (edits[field] === 0) delete next[field]
    }
    return next
}

const LARGE_WINDOW = 1_000_000
const WINDOW_STEP = 1_000
const MIN_REDUCED_WINDOW = 400_000
const DEFAULT_OUTPUT_CEILING = 128_000

/** Derive working limits from a declaration, never from another working limit. */
export function defaultTokenLimits({ contextWindow, maxTokens }: ModelCapabilities = {}) {
    const reduced =
        contextWindow !== undefined && contextWindow >= LARGE_WINDOW
            ? Math.floor((contextWindow * 60) / 100 / WINDOW_STEP) * WINDOW_STEP
            : 0
    return {
        contextWindow: reduced >= MIN_REDUCED_WINDOW ? reduced : contextWindow,
        maxTokens: maxTokens === undefined ? undefined : Math.min(maxTokens, DEFAULT_OUTPUT_CEILING),
    }
}

/**
 * Replace a complete pricing declaration without merging mode oneofs.
 *
 * @param base Existing provider pricing overrides.
 * @param updates Partial pricing updates.
 * @returns Merged pricing overrides.
 */
export function mergePricing(_base: ModelPricing | undefined, updates: Partial<ModelPricing>): ModelPricing {
    return { ...updates } as ModelPricing
}

/**
 * Select the context tier represented by a provider configuration.
 *
 * @param capabilities Model capabilities containing selectable context tiers.
 * @param enableLongContext Whether the provider's long-context option is enabled.
 * @returns Selected context tier, or undefined when the model has no tiers.
 */
export function selectContextTier(
    capabilities: ModelCapabilities | undefined,
    enableLongContext: boolean | undefined,
): ContextWindowTier | undefined {
    const tiers = capabilities?.contextWindowTiers ?? []
    if (tiers.length === 0) {
        return undefined
    }

    if (enableLongContext === true) {
        return tiers.find((tier) => tier.id === "long") ?? [...tiers].sort((a, b) => b.contextWindow - a.contextWindow)[0]
    }

    return (
        tiers.find((tier) => tier.id === "standard") ??
        tiers.find((tier) => tier.contextWindow === capabilities?.contextWindow) ??
        [...tiers].sort((a, b) => a.contextWindow - b.contextWindow)[0]
    )
}

/** Update the selected context tier, or the direct window for models without tiers. */
export function updateSelectedContextWindow(
    baseCapabilities: ModelCapabilities | undefined,
    overrideCapabilities: ModelCapabilities | undefined,
    enableLongContext: boolean | undefined,
    contextWindow: number,
    contextWindowTiersEnabled = true,
): ModelCapabilities {
    if (!contextWindowTiersEnabled) {
        const { contextWindowTiers: _staleTiers, ...remainingOverrides } = overrideCapabilities ?? {}
        return editCapabilities(remainingOverrides, { contextWindow })
    }

    const tiers = overrideCapabilities?.contextWindowTiers ?? baseCapabilities?.contextWindowTiers ?? []
    if (tiers.length === 0) {
        return editCapabilities(overrideCapabilities, { contextWindow })
    }

    const selectedTier = selectContextTier(
        { ...baseCapabilities, ...overrideCapabilities, contextWindowTiers: tiers },
        enableLongContext,
    )
    const { contextWindow: _legacyContextWindow, ...remainingOverrides } = overrideCapabilities ?? {}
    const inherited = baseCapabilities?.contextWindowTiers?.find((tier) => tier.id === selectedTier?.id)
    const replacement = contextWindow || inherited?.contextWindow
    const next = tiers.map((tier) => (tier === selectedTier && replacement ? { ...tier, contextWindow: replacement } : tier))
    if (!contextWindow && inherited && JSON.stringify(next) === JSON.stringify(baseCapabilities?.contextWindowTiers)) {
        delete remainingOverrides.contextWindowTiers
        return remainingOverrides
    }
    return { ...remainingOverrides, contextWindowTiers: next }
}

/**
 * Drop a `tools` entry carried by provider overrides.
 *
 * `capabilities.tools` states what a model can do and is owned by the registry.
 * A profile only records the user's on/off switch, so letting an override reach
 * this merge would turn "switched off" into "this model has no such capability"
 * and delete the hosted route for good. Every consumer builds effective model
 * metadata here, so stripping once keeps handlers and UI on the same rule.
 */
function withoutServerToolDeclaration(capabilities: ModelCapabilities): ModelCapabilities {
    if (capabilities.tools === undefined) {
        return capabilities
    }
    const { tools: _profileSwitch, ...declarationFree } = capabilities
    return declarationFree as ModelCapabilities
}

/**
 * Select a complete model-owned pricing declaration. An absent override inherits
 * the catalog; an explicit declaration replaces it without interpreting rates.
 * Only an absent declaration inherits, regardless of the catalog pricing mode.
 */
function resolvePricingOverrides(base: ModelPricing | undefined, overrides: ProviderModelOverrides): ModelPricing | undefined {
    return overrides.pricing ?? base
}

/**
 * Build effective model metadata from registry metadata and provider overrides.
 *
 * @param modelId Selected model id, if any.
 * @param registryModel Model metadata loaded from provider registry.
 * @param overrides Provider-specific capability and pricing overrides.
 * @returns Effective model metadata for display and request handling.
 */
export function buildEffectiveModelInfo(
    modelId: string | undefined,
    registryModel: ModelInfo | undefined,
    overrides: ProviderModelOverrides,
): ModelInfo {
    const base: ModelInfo = registryModel ?? ({ id: modelId ?? "" } as ModelInfo)
    const capabilityOverrides = overrides.capabilities ? withoutServerToolDeclaration(overrides.capabilities) : undefined
    const mergedCapabilitiesValue = capabilityOverrides
        ? mergeCapabilities(base.capabilities, capabilityOverrides)
        : base.capabilities
    const mergedCapabilities =
        overrides.contextWindowTiersEnabled === false && mergedCapabilitiesValue
            ? ({ ...mergedCapabilitiesValue, contextWindowTiers: undefined } as ModelCapabilities)
            : mergedCapabilitiesValue
    const explicitContextWindow = capabilityOverrides?.contextWindow
    const contextTier =
        overrides.preferContextWindowTier === true || explicitContextWindow === undefined
            ? selectContextTier(mergedCapabilities, overrides.enableLongContext)
            : undefined
    const defaults =
        overrides.limitSource === "runtime"
            ? (base.capabilities ?? {})
            : defaultTokenLimits({
                  contextWindow: contextTier?.contextWindow ?? base.capabilities?.contextWindow,
                  maxTokens: base.capabilities?.maxTokens,
              })
    const configuredWindow = contextTier
        ? capabilityOverrides?.contextWindowTiers?.find((tier) => tier.id === contextTier.id)?.contextWindow
        : explicitContextWindow
    // This is the single place the product default lives. Every listing source
    // reports only what the vendor declared, so a silence reaching here means the
    // provider said nothing about caching; the catalog treats that as enabled
    // rather than as a denial, and no source has to invent the value.
    const capabilities = {
        ...mergedCapabilities,
        contextWindow: configuredWindow ?? defaults.contextWindow,
        maxTokens: capabilityOverrides?.maxTokens ?? defaults.maxTokens,
        supportsPromptCache: mergedCapabilities?.supportsPromptCache ?? true,
    } as ModelCapabilities
    const pricing = resolvePricingOverrides(base.pricing, overrides)

    return {
        ...base,
        id: modelId ?? base.id ?? "",
        capabilities,
        pricing,
    }
}
