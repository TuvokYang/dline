import { type ModelListRefreshRequest, OpenRouterCompatibleModelInfo } from "@shared/proto/dline/models"
import { toProtobufModels } from "../../../shared/proto-conversions/models/typeConversion"
import { Controller } from ".."
import { refreshVercelAiGatewayModels } from "./refreshVercelAiGatewayModels"

/**
 * Handles protobuf conversion for gRPC service
 * @param controller The controller instance
 * @param request Refresh intent
 * @returns Response containing Vercel AI Gateway models (protobuf types)
 */
export async function refreshVercelAiGatewayModelsRpc(
    controller: Controller,
    request: ModelListRefreshRequest,
): Promise<OpenRouterCompatibleModelInfo> {
    const models = await refreshVercelAiGatewayModels(controller, request.forceRefresh)
    return OpenRouterCompatibleModelInfo.create({ models: toProtobufModels(models) })
}
