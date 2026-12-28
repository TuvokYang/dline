import { resolveSavedCredentials } from "@core/model-registry/remote/model-credentials"
import * as SecretsManager from "@core/storage/secrets"
import { StringArray } from "@shared/proto/dline/common"
import { ProviderModelsRequest } from "@shared/proto/dline/models"
import { getProviderCatalog } from "@shared/providers/model-infos"
import { Logger } from "@shared/services/Logger"
import type { Controller } from ".."
import { refreshProfileListing } from "./profile-refresh"

/** Profile commands publish through state. Legacy explicit provider previews still return IDs. */
export async function refreshProviderModels(controller: Controller, request: ProviderModelsRequest): Promise<StringArray> {
    if (!request.providerId) {
        if (request.profileId && request.forceRefresh && !request.imageModelsOnly) {
            await refreshProfileListing(controller, request.profileId, true)
        }
        return StringArray.create({ values: [] })
    }

    const providerId = request.providerId
    const startedAt = Date.now()
    const profileScoped = Boolean(request.profileId)
    const codex = providerId === "openai-codex"
    const imageModelsOnly = request.imageModelsOnly === true
    if (imageModelsOnly && (!profileScoped || (providerId !== "openai" && !codex))) {
        return StringArray.create({ values: [] })
    }
    const logRefresh = request.forceRefresh ? Logger.info : Logger.debug
    const intent = request.forceRefresh ? "manual" : "automatic"
    logRefresh(`[ModelDiscovery] Dropdown refresh started provider=${providerId} intent=${intent} profileScoped=${profileScoped}`)

    try {
        // The form omits a field it does not own: the API key lives in secrets and
        // never reaches the profile object the picker reads. Merging per field
        // keeps an edited base URL from discarding the stored key, and vice versa.
        // Profile-scoped providers receive only the non-sensitive Profile identity;
        // their source owns credential resolution and refresh.
        const saved = request.profileId
            ? { apiKey: SecretsManager.getApiKey(request.profileId), baseUrl: undefined }
            : resolveSavedCredentials(providerId)
        const ownerId = getProviderCatalog(providerId)?.provider.provider ?? providerId
        // Explicit refresh must distinguish an unavailable endpoint from a
        // successful listing. Automatic checks may still serve the last good list.
        const manualListing =
            request.forceRefresh === true &&
            (ownerId === "openai" || ownerId === "moonshot" || ownerId === "xai" || ownerId === "xai-grok")
        const throwOnError = !imageModelsOnly && (codex || manualListing)
        const models = await refreshProfileListing(controller, request.profileId, request.forceRefresh, {
            providerId,
            connection: {
                profileId: request.profileId || undefined,
                baseUrl: request.baseUrl || saved.baseUrl,
                apiKey: request.apiKey || saved.apiKey,
                imageModelsOnly,
            },
            throwOnError,
        })
        const values = Object.keys(models)
        logRefresh(
            `[ModelDiscovery] Dropdown refresh completed provider=${providerId} intent=${intent} models=${values.length} durationMs=${Date.now() - startedAt}`,
        )
        return StringArray.create({ values })
    } catch (error) {
        Logger.warn(
            `[ModelDiscovery] Dropdown refresh failed provider=${providerId} intent=${intent} durationMs=${Date.now() - startedAt} error=${error instanceof Error ? error.name : "unknown"}`,
        )
        throw error
    }
}
