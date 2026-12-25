import { resolveSavedCredentials } from "@core/model-registry/remote/model-credentials"
import { discoverProviderModels } from "@core/model-registry/remote/model-refresh"
import * as SecretsManager from "@core/storage/secrets"
import { StringArray } from "@shared/proto/dline/common"
import { ProviderModelsRequest } from "@shared/proto/dline/models"
import { getProviderCatalog } from "@shared/providers/model-infos"
import { Logger } from "@shared/services/Logger"
import { Controller } from ".."

/**
 * Catalogs whose discovery result is written to disk.
 *
 * OpenCode publishes every limit, cache flag and thinking level the settings
 * page needs, but the catalog that page reads is built from local declarations,
 * so a preview-only listing would leave those facts unreachable. Moonshot's
 * listing publishes limits and reasoning/image flags that its source completes
 * from the declared family when omitted, so that metadata also has to reach the
 * registry catalog for discovered ids to be usable. Other providers keep the
 * preview behaviour: their listings either omit metadata or already have a
 * persisted writer.
 */
const PERSISTED_DISCOVERY_PROVIDER_IDS: ReadonlySet<string> = new Set(["opencode", "antigravity", "moonshot", "xai", "xai-grok"])

/**
 * List the model ids a provider currently exposes.
 *
 * The settings form calls this while the user is still editing a profile, so
 * unsaved credentials travel with the request.
 *
 * @param request Provider id plus the optional base URL and API key in the form
 * @returns Array of model ids, empty when the provider cannot be listed
 */
export async function refreshProviderModels(controller: Controller, request: ProviderModelsRequest): Promise<StringArray> {
    if (!request.providerId) {
        Logger.debug("[ModelDiscovery] Dropdown refresh skipped: provider is missing")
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
        const persist = !imageModelsOnly && PERSISTED_DISCOVERY_PROVIDER_IDS.has(ownerId)
        // Explicit refresh must distinguish an unavailable endpoint from a
        // successful listing. Automatic checks may still serve the last good list.
        const manualListing =
            request.forceRefresh &&
            (ownerId === "openai" || ownerId === "moonshot" || ownerId === "xai" || ownerId === "xai-grok")
        const throwOnError = !imageModelsOnly && (codex || manualListing)
        const models = await discoverProviderModels(
            providerId,
            {
                profileId: request.profileId || undefined,
                baseUrl: request.baseUrl || saved.baseUrl,
                apiKey: request.apiKey || saved.apiKey,
                imageModelsOnly,
            },
            // A listing carrier persists what it discovers so the catalog the
            // settings page actually reads can answer with the vendor's limits
            // and capabilities. Other providers keep the preview-only behaviour.
            { persist, throwOnError, forceRefresh: request.forceRefresh },
        )
        // A persisted catalog is what the settings page reads its limits and
        // capabilities from, so the write has to reach the Webview. The writer
        // refreshes the registry entry without publishing, and the file watcher's
        // publication is debounced behind its stability window; posting here
        // makes the refreshed catalog visible as soon as this call returns.
        const values = Object.keys(models)
        if (persist && values.length > 0) {
            Logger.debug(`[ModelDiscovery] Publishing catalog provider=${providerId} intent=${intent}`)
            await controller.postStateToWebview()
        }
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
