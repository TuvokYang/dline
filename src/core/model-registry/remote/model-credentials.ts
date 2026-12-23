/**
 * Resolve the saved credentials for a provider.
 *
 * Discovery is normally driven by the settings form, which supplies its own
 * unsaved values. This fallback covers the compatibility handlers that still
 * refresh from whatever profile is already configured.
 *
 * `findEnabledProfiles` lives under the controller tree but is a plain profile
 * query with no entry-point behaviour, so reading it here keeps the credential
 * lookup in one place instead of repeating it per vendor.
 */
import { findEnabledProfiles } from "@core/controller/file/getApiProfiles"
import * as SecretsManager from "@core/storage/secrets"
import { getProviderCatalog } from "@shared/providers/model-infos"
import { resolveProfileCatalogKey } from "@shared/providers/profile-model-info"
import { resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import type { ProviderRemoteContext } from "./model-source"

export function resolveSavedCredentials(providerId: string): ProviderRemoteContext {
    // A regional or plan catalog key still belongs to the selectable provider
    // profiles store. Match the catalog key the profile itself selects so a
    // mainland key is never sent to an international endpoint (or vice versa).
    const ownerId = getProviderCatalog(providerId)?.provider.provider ?? providerId
    const catalogKey = resolvePrimaryCatalogKey(providerId)
    const profiles = findEnabledProfiles(ownerId).filter((profile) => resolveProfileCatalogKey(profile) === catalogKey)
    for (const profile of profiles) {
        const apiKey = SecretsManager.getApiKey(profile.id)
        if (apiKey) {
            return { apiKey, baseUrl: profile.baseUrl || undefined }
        }
    }

    const [firstProfile] = profiles
    return { baseUrl: firstProfile?.baseUrl || undefined }
}
