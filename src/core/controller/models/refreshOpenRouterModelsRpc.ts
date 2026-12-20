import { type ModelListRefreshRequest, OpenRouterCompatibleModelInfo } from "@shared/proto/dline/models"
import { toProtobufModels } from "../../../shared/proto-conversions/models/typeConversion"
import type { Controller } from "../index"
import { refreshOpenRouterModels } from "./refreshOpenRouterModels"

/**
 * Refreshes OpenRouter models and returns protobuf types for gRPC
 * @param controller The controller instance
 * @param request Refresh intent
 * @returns OpenRouterCompatibleModelInfo with protobuf types
 */
export async function refreshOpenRouterModelsRpc(
    controller: Controller,
    request: ModelListRefreshRequest,
): Promise<OpenRouterCompatibleModelInfo> {
    const models = await refreshOpenRouterModels(controller, request.forceRefresh)
    return OpenRouterCompatibleModelInfo.create({
        models: toProtobufModels(models),
    })
}
