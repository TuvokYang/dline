import { ModelRegistry } from "@core/model-registry/ModelRegistry"
import { readProfileModels } from "@core/model-registry/profile-models"
import { AvailableModelsResponse, type GetAvailableModelsRequest } from "@shared/proto/dline/models"
import { ImageGenerationSource } from "@shared/proto/dline/profile"
import { MODEL_LIST_TTL_MS } from "@shared/providers/model-list-ttl"
import { resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import type { Controller } from ".."
import { readImageGenerationProfiles } from "../file/imageGenerationProfiles"
import { modelConnection, modelTarget } from "./model-target"

/** Only reads the requested Profile's existing candidates. A missing snapshot is not a refresh intent. */
export async function getAvailableModels(
    controller: Controller,
    request: GetAvailableModelsRequest,
): Promise<AvailableModelsResponse> {
    const profile = await modelTarget(request.profileId)
    const connection = await modelConnection(profile)
    const favorites = controller.stateManager.getGlobalStateKey("favoritedModelIds")
    const choices = await readProfileModels(profile, connection, favorites)
    const { catalogKey, models, defaultModelId, providerName, fetchedAt, listedIds, customIds } = choices
    let images = choices.catalog
    if (profile.imageSource === ImageGenerationSource.IMAGE_GENERATION_SOURCE_INDEPENDENT) {
        const target = readImageGenerationProfiles().find((item) => item.enabled && item.id === profile.imageProfileId)
        images = target ? ModelRegistry.getInstance().getProviderCatalog(resolvePrimaryCatalogKey(target.provider)) : undefined
    } else if (profile.provider === "azure-openai") {
        images = ModelRegistry.getInstance().getProviderCatalog("openai")
    }
    return AvailableModelsResponse.create({
        providers: [
            {
                provider: catalogKey,
                providerName,
                defaultModelId,
                models,
                imageModels: choices.subscriptionImages ?? Object.values(images?.imageModels ?? {}),
                defaultImageModelId: choices.subscriptionImages ? undefined : images?.defaultImageModelId,
            },
        ],
        status: {
            profileId: profile.id,
            listedIds,
            customIds,
            refreshing: choices.refreshing,
            refreshFailed: choices.refreshFailed,
            hasSnapshot: fetchedAt !== undefined,
            stale: fetchedAt !== undefined && Date.now() - fetchedAt >= MODEL_LIST_TTL_MS,
        },
    })
}
