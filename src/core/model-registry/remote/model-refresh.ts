/**
 * The single entry point for pulling a model catalog from a vendor.
 *
 * Only refreshes contact the model source. Snapshot readers never wait for
 * refreshes and can use stale results while an update is pending.
 *
 * Every listing is also cached under `~/.dline/cache/model-listings/` for
 * MODEL_LIST_TTL_MS, so a restart or another window reuses the last listing
 * until it expires or the user refreshes it explicitly.
 */
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import type { ModelInfo } from "@shared/providers/types"
import { Logger } from "@shared/services/Logger"
import { ModelRegistry } from "../ModelRegistry"
import { persistProviderCatalog } from "../provider-catalog-storage"
import { type CachedListing, readCachedListing, writeCachedListing } from "./listing-cache"
import { listingIdentity } from "./listing-identity"
import type { ProviderRemoteContext } from "./model-source"

export interface DiscoverProviderModelsOptions {
    /** Write the result to the provider catalog and reload the registry entry. */
    readonly persist?: boolean
    readonly signal?: AbortSignal
    /** Preserve the provider error for callers that must distinguish failure from an empty catalog. */
    readonly throwOnError?: boolean
    readonly forceRefresh?: boolean
    /** Notify attached panels only when an actual source operation begins or settles. */
    readonly onChange?: () => void
    /** Let lifecycle owners wake at the original expiry, including after restart. */
    readonly onExpiry?: (timestamp: number) => void
}

interface ListingEntry {
    snapshot?: CachedListing
    refreshing?: boolean
    failed?: boolean
    restoring?: Promise<CachedListing | undefined>
    pending?: { forceRefresh: boolean; request: Promise<CachedListing | undefined> }
    catalogWrite?: Promise<void>
}

const listings = new WeakMap<ModelRegistry, Map<string, ListingEntry>>()

function listingEntry(key: string): ListingEntry {
    const registry = ModelRegistry.getInstance()
    let cache = listings.get(registry)
    if (!cache) {
        cache = new Map()
        listings.set(registry, cache)
    }
    let entry = cache.get(key)
    if (!entry) {
        entry = {}
        cache.set(key, entry)
    }
    return entry
}

/** Only the disk read can be shared with a reader. Never return the pending vendor promise here. */
async function restoreListing(entry: ListingEntry, key: string): Promise<CachedListing | undefined> {
    if (entry.snapshot) return entry.snapshot
    entry.restoring ??= readCachedListing(key)
        .then((stored) => (entry.snapshot ??= stored))
        .finally(() => {
            entry.restoring = undefined
        })
    return entry.restoring
}

export async function readListingSnapshot(providerId: string, credentials: ProviderRemoteContext) {
    const identity = listingIdentity(providerId, credentials)
    if (!identity || (identity.source.requiresApiKey && !identity.resolved.apiKey)) return undefined
    return restoreListing(listingEntry(identity.key), identity.key)
}

/** Synchronous runtime consumers may use a restored result but never initiate restoration or discovery. */
export function currentListing(providerId: string, credentials: ProviderRemoteContext) {
    const identity = listingIdentity(providerId, credentials)
    if (!identity || (identity.source.requiresApiKey && !identity.resolved.apiKey)) return undefined
    return listings.get(ModelRegistry.getInstance())?.get(identity.key)?.snapshot?.models
}

export function listingActivity(providerId: string, credentials: ProviderRemoteContext) {
    const identity = listingIdentity(providerId, credentials)
    const entry = identity && listings.get(ModelRegistry.getInstance())?.get(identity.key)
    return { refreshing: entry?.refreshing === true, refreshFailed: entry?.failed === true }
}

type Identity = NonNullable<ReturnType<typeof listingIdentity>>

function updateListing(entry: ListingEntry, identity: Identity, options?: DiscoverProviderModelsOptions) {
    const { source, resolved, catalogKey, key } = identity
    const forceRefresh = options?.forceRefresh === true
    if (entry.pending) {
        // A button press can upgrade a disk lookup but must join an actual vendor request.
        entry.pending.forceRefresh ||= forceRefresh
        return entry.pending.request
    }
    const request = restoreListing(entry, key)
        .then(async (previous) => {
            if (previous && !entry.pending?.forceRefresh && Date.now() - previous.fetchedAt < MODEL_LIST_TTL_MS) {
                Logger.debug(`[ModelDiscovery] Cache hit provider=${catalogKey}`)
                return previous
            }
            options?.signal?.throwIfAborted()
            entry.refreshing = true
            entry.failed = false
            options?.onChange?.()
            const models = await source.fetchModels({ ...resolved, catalogKey, signal: options?.signal })
            options?.signal?.throwIfAborted()
            // A skipped credential or CLI probe is not a successful empty inventory.
            const skipped = ["openai-codex", "xai-grok", "antigravity", "claude-code"].includes(source.providerId)
            if ((source.publicCatalog || skipped) && !Object.keys(models).length && !resolved.imageModelsOnly) {
                entry.failed = true
                return previous
            }
            const snapshot = { fetchedAt: Date.now(), models }
            entry.snapshot = snapshot
            entry.catalogWrite = undefined
            await writeCachedListing(key, catalogKey, snapshot).catch(() => {
                Logger.warn(`[${catalogKey}] Failed to cache model listing`)
            })
            return snapshot
        })
        .catch((error: unknown) => {
            if (!options?.signal?.aborted) entry.failed = true
            throw error
        })
        .finally(() => {
            entry.pending = undefined
            if (entry.refreshing) {
                entry.refreshing = false
                options?.onChange?.()
            }
        })
    entry.pending = { forceRefresh, request }
    return request
}

async function persistListing(entry: ListingEntry, identity: Identity, snapshot: CachedListing): Promise<void> {
    if (entry.snapshot !== snapshot || !Object.keys(snapshot.models).length) return
    const { source, resolved, catalogKey } = identity
    // A preview can precede a persistent consumer. Publish a given snapshot at most once.
    entry.catalogWrite ??= persistProviderCatalog({
        providerId: catalogKey,
        providerName: source.providerName,
        baseUrl: resolved.baseUrl,
        billingMode: source.billingMode,
        models: snapshot.models,
        preferredDefaultModelId: source.preferredDefaultModelId,
        reconciliationMode: source.reconciliation,
    }).then(
        () => undefined,
        (error) => {
            if (entry.snapshot === snapshot) entry.catalogWrite = undefined
            throw error
        },
    )
    await entry.catalogWrite
}

export async function discoverProviderModels(
    providerId: string,
    credentials?: ProviderRemoteContext,
    options?: DiscoverProviderModelsOptions,
): Promise<Record<string, ModelInfo>> {
    const identity = listingIdentity(providerId, credentials)
    if (!identity) return {}
    const { source, resolved, key } = identity
    if (source.requiresApiKey && !resolved.apiKey) {
        if (options?.throwOnError) throw new Error(`${source.providerName} model listing requires an API key`)
        return {}
    }
    const entry = listingEntry(key)
    try {
        const snapshot = await updateListing(entry, identity, options)
        if (snapshot) options?.onExpiry?.(snapshot.fetchedAt + MODEL_LIST_TTL_MS)
        if (snapshot && options?.persist && !resolved.imageModelsOnly) await persistListing(entry, identity, snapshot)
        return snapshot?.models ?? {}
    } catch (error) {
        if (options?.signal?.aborted) throw error
        Logger.warn(`[${providerId}] Model discovery failed: ${error instanceof Error ? error.name : "unknown"}`)
        if (options?.throwOnError) throw error
        return entry.snapshot?.models ?? {}
    }
}
