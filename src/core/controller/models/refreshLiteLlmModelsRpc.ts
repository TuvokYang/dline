import { type ModelListRefreshRequest, OpenRouterCompatibleModelInfo } from "@shared/proto/dline/models"
import { toProtobufModels } from "../../../shared/proto-conversions/models/typeConversion"
import type { Controller } from "../index"
import { refreshLiteLlmModels } from "./refreshLiteLlmModels"

/**
 * Refreshes LiteLLM models and returns protobuf types for gRPC
 * @param controller The controller instance
 * @param request Empty request (unused but required for gRPC signature)
 * @returns OpenRouterCompatibleModelInfo with protobuf types
 */
export async function refreshLiteLlmModelsRpc(
    _controller: Controller,
    request: ModelListRefreshRequest,
): Promise<OpenRouterCompatibleModelInfo> {
    const models = await refreshLiteLlmModels(request.forceRefresh)
    return OpenRouterCompatibleModelInfo.create({
        models: toProtobufModels(models),
    })
}
