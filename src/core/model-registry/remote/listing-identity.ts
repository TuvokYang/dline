import { resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import { listingCacheKey } from "./listing-cache"
import { resolveSavedCredentials } from "./model-credentials"
import type { ProviderRemoteContext } from "./model-source"
import { getModelSource } from "./vendors"

/** Reads always supply a connection. Only legacy, provider-wide refreshes may omit it. */
export function listingIdentity(providerId: string, credentials: ProviderRemoteContext | undefined) {
    const source = getModelSource(providerId)
    if (!source) return undefined
    const catalogKey = resolvePrimaryCatalogKey(providerId)
    const resolved: ProviderRemoteContext = source.publicCatalog
        ? { imageModelsOnly: credentials?.imageModelsOnly }
        : (credentials ?? resolveSavedCredentials(providerId))
    const key = listingCacheKey({
        catalogKey,
        profileId: resolved.profileId,
        baseUrl: resolved.baseUrl,
        apiKey: resolved.apiKey,
        vendorCredentials: resolved.vendorCredentials,
        imageModelsOnly: resolved.imageModelsOnly,
    })
    return { source, resolved, catalogKey, key }
}
