import { type ApiProfile, ImageGenerationSource } from "@shared/proto/dline/profile"
import { mergeCapabilities } from "@shared/providers/effective-model-info"
import { exactModel, type ModelMetadataSnapshot, resolveDeclaration } from "@shared/providers/model-declaration"
import { resolveProfileCatalogKey, resolveProfileModelId } from "@shared/providers/profile-model-info"
import type { ModelInfo, ProviderModelsConfig } from "@shared/providers/types"
import { filterOpenRouterModelIds } from "@shared/utils/model-filters"
import { ModelRegistry } from "./ModelRegistry"
import { isDeferredProvider } from "./provider-catalog-policy"
import { currentListing, listingActivity, readListingSnapshot } from "./remote/model-refresh"
import type { ProviderRemoteContext } from "./remote/model-source"

/** The provider's order is part of the result. Consumers must not rebuild it from object keys. */
export interface ProfileChoices {
    catalogKey: string
    providerName: string
    models: ModelInfo[]
    listedIds: string[]
    customIds: string[]
    defaultModelId?: string
    fetchedAt?: number
    refreshing?: boolean
    refreshFailed?: boolean
    catalog?: ProviderModelsConfig
    subscriptionImages?: ModelInfo[]
}

const autocomplete = new Set(["openai", "openai-codex", "anthropic", "deepseek", "moonshot", "qwen", "zai", "xai", "xai-grok"])

function candidateIds(profile: ApiProfile, local: string[], listed: string[], favorites: readonly string[]) {
    const provider = profile.provider
    const selected = resolveProfileModelId(profile)
    if (provider === "asksage") {
        const available = new Set(listed)
        const matches = local.filter((id) => available.has(id))
        return matches.length ? matches : local
    }
    if (provider === "ollama" || provider === "lmstudio") {
        // Keep a listed selection: its connection-scoped declaration is not in the global catalog.
        return listed.sort()
    }
    if (provider === "openrouter" || provider === "cline") {
        const ids = filterOpenRouterModelIds([...new Set([...local, ...listed])], provider)
        const pinned = new Set(favorites)
        return ids.sort((a, b) => Number(pinned.has(b)) - Number(pinned.has(a)) || a.localeCompare(b))
    }
    if (provider === "litellm") return listed.sort((a, b) => a.localeCompare(b))
    const endpointOnly = (provider === "openai" || provider === "anthropic") && Boolean(profile.baseUrl?.trim())
    const ids = new Set(listed)
    if (!endpointOnly) {
        for (const id of local) ids.add(id)
        if (selected && (autocomplete.has(provider) || provider === "opencode" || provider === "antigravity")) ids.add(selected)
    }
    return autocomplete.has(provider) ? [...ids].sort((a, b) => a.localeCompare(b)) : [...ids]
}

function composeChoices(
    profile: ApiProfile,
    catalog: ProviderModelsConfig | undefined,
    discovered: Record<string, ModelInfo>,
    favorites: readonly string[],
    metadata?: ModelMetadataSnapshot,
) {
    const local = catalog?.models ?? {}
    const ids = candidateIds(profile, Object.keys(local), Object.keys(discovered), favorites)
    const listedIds: string[] = []
    const customIds: string[] = []
    const catalogKey = resolveProfileCatalogKey(profile)
    const models = ids.map((id): ModelInfo => {
        const known = exactModel(local, id)
        const listed = exactModel(discovered, id)
        if (!known) (listed ? listedIds : customIds).push(id)
        const model = resolveDeclaration(catalogKey, id, { catalog: known, listed, selected: profile.modelInfo, metadata })
        if (!model) return { id }
        if (profile.provider !== "openai-codex") return model
        // Never infer account-only Persistent access from seed or producer metadata.
        const { thinking, supportsReasoning } = listed?.capabilities ?? {}
        const capabilities = mergeCapabilities(model.capabilities, { thinking, supportsReasoning })
        if (capabilities.thinking) capabilities.thinking.persistentSupported = thinking?.persistentSupported === true
        return { ...model, capabilities }
    })
    return { models, listedIds, customIds }
}

/** Runtime selection may be absent from the picker. A manual ID must not change the shared suggestions. */
export function runtimeCatalog(profile: ApiProfile, id = resolveProfileModelId(profile)) {
    const registry = ModelRegistry.getInstance()
    const key = resolveProfileCatalogKey(profile)
    const catalog = registry.getProviderCatalog(key)
    if (!id) return catalog
    // Account snapshots require their authenticated identity; a Profile ID alone cannot prove it here.
    const listing =
        profile.id && profile.provider !== "openai-codex" && profile.provider !== "xai-grok"
            ? currentListing(key, { profileId: profile.id, apiKey: profile.apiKey, baseUrl: profile.baseUrl })
            : undefined
    const known = exactModel(catalog?.models, id)
    const listed = exactModel(listing, id)
    if (!listed && !registry.modelMetadata) return catalog
    const declaration = resolveDeclaration(key, id, {
        catalog: known,
        listed,
        selected: profile.modelInfo,
        metadata: registry.modelMetadata,
    })
    if (!declaration || declaration === known) return catalog
    return { models: { ...catalog?.models, [id]: declaration }, defaultModelId: catalog?.defaultModelId }
}

export function usesImageListing(profile: ApiProfile): boolean {
    return (
        profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION &&
        (profile.provider === "openai" || profile.provider === "openai-codex")
    )
}

/** A committed Profile and its local credential identity are sufficient, even in offline mode. */
export async function readProfileModels(
    profile: ApiProfile,
    connection: ProviderRemoteContext | undefined,
    favorites: readonly string[] = [],
): Promise<ProfileChoices> {
    if (!profile.id || !profile.provider) throw new Error("A configured Profile is required")
    if (connection && (connection.profileId !== profile.id || connection.imageModelsOnly)) {
        throw new Error("Unexpected model listing identity")
    }
    const registry = ModelRegistry.getInstance()
    const catalogKey = resolveProfileCatalogKey(profile)
    if (isDeferredProvider(profile.provider)) await registry.waitForDeferredProviders()
    const listing = connection ? await readListingSnapshot(catalogKey, connection) : undefined
    const images =
        connection && usesImageListing(profile)
            ? await readListingSnapshot(catalogKey, { ...connection, imageModelsOnly: true })
            : undefined
    const catalog = registry.getProviderCatalog(catalogKey)
    return {
        catalogKey,
        catalog,
        providerName: catalog?.providerName ?? profile.provider,
        defaultModelId: catalog?.defaultModelId ?? Object.keys(catalog?.models ?? {})[0],
        fetchedAt: listing?.fetchedAt,
        subscriptionImages: images && Object.keys(images.models).length ? Object.values(images.models) : undefined,
        ...(connection && listingActivity(catalogKey, connection)),
        ...composeChoices(profile, catalog, listing?.models ?? {}, favorites, registry.modelMetadata),
    }
}
