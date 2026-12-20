import { type ModelListRefreshRequest, OpenRouterCompatibleModelInfo } from "@shared/proto/dline/models"
import { toProtobufModels } from "../../../shared/proto-conversions/models/typeConversion"
import type { Controller } from "../index"
import { refreshClineModels } from "./refreshClineModels"

/**
 * Refreshes Cline models and returns protobuf types for gRPC
 * @param controller The controller instance
 * @param request Refresh intent
 * @returns OpenRouterCompatibleModelInfo with protobuf types (reusing the same proto type)
 */
export async function refreshClineModelsRpc(
    controller: Controller,
    request: ModelListRefreshRequest,
): Promise<OpenRouterCompatibleModelInfo> {
    const models = await refreshClineModels(controller, request.forceRefresh)
    return OpenRouterCompatibleModelInfo.create({
        models: toProtobufModels(models),
    })
}
