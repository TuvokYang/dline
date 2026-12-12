import { ModelRegistry } from "@core/model-registry/ModelRegistry"
import { resolveSavedCredentials } from "@core/model-registry/remote/model-credentials"
import { discoverProviderModels } from "@core/model-registry/remote/model-refresh"
import { getModelSource } from "@core/model-registry/remote/vendors"
import type { Empty } from "@shared/proto/dline/common"
import type { ModelCatalogRequest } from "@shared/proto/dline/models"
import type { Controller } from ".."

export async function refreshModelCatalog(_controller: Controller, request: ModelCatalogRequest): Promise<Empty> {
    const { providerId, forceRefresh } = request
    const registry = ModelRegistry.getInstance()
    // SAP deployments need the dedicated credential-aware RPC, not an API key lookup.
    if (providerId !== "sapaicore" && getModelSource(providerId)) {
        await discoverProviderModels(providerId, resolveSavedCredentials(providerId), {
            persist: true,
            forceRefresh,
            throwOnError: true,
        })
    } else {
        await registry.reload({ includeProviderIds: new Set([providerId]) })
    }
    return {}
}
