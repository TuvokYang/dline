/**
 * The single entry point for pulling a model catalog from a vendor.
 *
 * Profile editors request a freshness check on open. Callers that own a
 * catalog also request persistence so its metadata reaches the registry.
 *
 * Every listing is also cached under `~/.dline/cache/model-listings/` for
 * MODEL_LIST_TTL_MS, so a restart or another window reuses the last listing
 * until it expires or the user refreshes it explicitly.
 */
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import type { ModelInfo } from "@shared/providers/types"
import { Logger } from "@shared/services/Logger"
import { ModelRegistry } from "../ModelRegistry"
import { persistProviderCatalog } from "../provider-catalog-storage"
import { listingCacheKey, readCachedListing, writeCachedListing } from "./listing-cache"
import { resolveSavedCredentials } from "./model-credentials"
import type { ProviderRemoteContext } from "./model-source"
import { getModelSource } from "./vendors"

export interface DiscoverProviderModelsOptions {
    /** Write the result to the provider catalog and reload the registry entry. */
    readonly persist?: boolean
    readonly signal?: AbortSignal
    /** Preserve the provider error for callers that must distinguish failure from an empty catalog. */
    readonly throwOnError?: boolean
    readonly forceRefresh?: boolean
}

interface CatalogFetch {
    fetchedAt?: number
    request: Promise<Record<string, ModelInfo>>
}
/** Fetch state follows the registry lifetime and is never written into provider configuration. */
const catalogFetches = new WeakMap<ModelRegistry, Map<string, CatalogFetch>>()

export async function discoverProviderModels(
    providerId: string,
    credentials?: ProviderRemoteContext,
    options?: DiscoverProviderModelsOptions,
): Promise<Record<string, ModelInfo>> {
    const source = getModelSource(providerId)
    if (!source) {
        return {}
    }

    // A public plan listing must not receive credentials from an unrelated inference endpoint.
    const resolved: ProviderRemoteContext = source.publicCatalog
        ? { imageModelsOnly: credentials?.imageModelsOnly }
        : (credentials ?? resolveSavedCredentials(providerId))
    if (source.requiresApiKey && !resolved.apiKey) {
        return {}
    }

    const catalogKey = resolvePrimaryCatalogKey(providerId)
    const registry = ModelRegistry.getInstance()
    let cache = catalogFetches.get(registry)
    if (!cache) {
        cache = new Map()
        catalogFetches.set(registry, cache)
    }
    // Connection identity separates private catalogs; persistence is not a network identity.
    const key = listingCacheKey({
        catalogKey,
        profileId: resolved.profileId,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        vendorCredentials: resolved.vendorCredentials,
        imageModelsOnly: resolved.imageModelsOnly,
    })
    const forceRefresh = options?.forceRefresh === true
    try {
        // A new process starts from the on-disk listing, so a restart does not ask
        // the vendor again until its entry expires or a refresh is requested.
        let fetched = cache.get(key)
        const stale = fetched?.fetchedAt !== undefined && (forceRefresh || Date.now() - fetched.fetchedAt >= MODEL_LIST_TTL_MS)
        if (!fetched || stale) {
            const entries = cache
            const previous = fetched
            const lookup: CatalogFetch = { request: Promise.resolve({}) }
            // Register before the first await so a concurrent caller joins this
            // request instead of starting a second one.
            lookup.request = (async () => {
                const cached = previous ? undefined : await readCachedListing(key).catch(() => undefined)
                if (cached && !forceRefresh && Date.now() - cached.fetchedAt < MODEL_LIST_TTL_MS) {
                    lookup.fetchedAt = cached.fetchedAt
                    return cached.models
                }
                try {
                    const models = await source.fetchModels({ ...resolved, catalogKey, signal: options?.signal })
                    // An empty public plan cannot replace a good listing. A private list may legitimately be empty.
                    const hasModels = Object.keys(models).length > 0
                    if (source.publicCatalog && !hasModels) {
                        if (previous) entries.set(key, previous)
                        else entries.delete(key)
                        return previous ? previous.request : (cached?.models ?? models)
                    }
                    const fetchedAt = Date.now()
                    lookup.fetchedAt = fetchedAt
                    if (hasModels) {
                        await writeCachedListing(key, catalogKey, { fetchedAt, models }).catch((error: unknown) =>
                            Logger.warn(
                                `[${providerId}] Failed to cache model listing: ${error instanceof Error ? error.message : String(error)}`,
                            ),
                        )
                    }
                    return models
                } catch (error) {
                    if (previous) {
                        entries.set(key, previous)
                        throw error
                    }
                    entries.delete(key)
                    // An unreachable vendor still answers from the last persisted listing,
                    // unless the caller asked to observe the failure.
                    if (cached && options?.throwOnError !== true) {
                        lookup.fetchedAt = cached.fetchedAt
                        return cached.models
                    }
                    throw error
                }
            })()
            entries.set(key, lookup)
            fetched = lookup
        }
        const models = await fetched.request
        const persist = options?.persist === true && !resolved.imageModelsOnly && fetched.fetchedAt !== undefined
        if (persist && Object.keys(models).length > 0) {
            await persistProviderCatalog({
                providerId: catalogKey,
                providerName: source.providerName,
                baseUrl: resolved.baseUrl,
                billingMode: source.billingMode,
                models,
                preferredDefaultModelId: source.preferredDefaultModelId,
                reconciliationMode: source.reconciliation,
            })
        }
        return models
    } catch (error) {
        Logger.warn(`[${providerId}] Model discovery failed: ${error instanceof Error ? error.message : String(error)}`)
        if (options?.throwOnError) throw error
        // The last good listing answers while the vendor is unreachable; it was
        // loaded from disk above, so this covers a restart as well as a retry.
        const fallback = cache.get(key)
        return fallback?.fetchedAt !== undefined ? await fallback.request : {}
    }
}
