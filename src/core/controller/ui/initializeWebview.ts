import { getProfileCatalogRepository } from "@core/profiles/profile-catalog-runtime"
import { Empty, EmptyRequest } from "@shared/proto/dline/common"
import { OpenRouterCompatibleModelInfo } from "@shared/proto/dline/models"
import { toProtobufModelInfo } from "@shared/proto-conversions/models/typeConversion"
import { readMcpMarketplaceCatalogFromCache } from "@/core/storage/disk"
import { getTelemetryService } from "@/services/telemetry"
import { Logger } from "@/shared/services/Logger"
import type { Controller } from "../index"
import { sendMcpMarketplaceCatalogEvent } from "../mcp/subscribeToMcpMarketplaceCatalog"
import { sendOpenRouterModelsEvent } from "../models/subscribeToOpenRouterModels"

/**
 * Initialize webview when it launches
 * @param controller The controller instance
 * @param request The empty request
 * @returns Empty response
 */
export async function initializeWebview(controller: Controller, _request: EmptyRequest): Promise<Empty> {
    try {
        // Start cross-process Catalog reconciliation even when this window only reads Profiles.
        await getProfileCatalogRepository()

        // Load the persisted OpenRouter catalog in the background so Webview initialization never waits for a large JSON file.
        void controller
            .readOpenRouterModels()
            .then((lastCachedModels) => {
                if (!lastCachedModels) return
                const models = Object.fromEntries(
                    Object.entries(lastCachedModels).map(([modelId, modelInfo]) => [modelId, toProtobufModelInfo(modelInfo)]),
                )
                void sendOpenRouterModelsEvent(OpenRouterCompatibleModelInfo.create({ models }))
            })
            .catch((error) => Logger.error("Failed to load cached OpenRouter models:", error))

        // Model discovery belongs to the Controller's confirmed binding, not Webview initialization.
        // Send stored MCP marketplace catalog if available
        const mcpMarketplaceCatalog = await readMcpMarketplaceCatalogFromCache()
        if (mcpMarketplaceCatalog) {
            sendMcpMarketplaceCatalogEvent(controller, mcpMarketplaceCatalog)
        }

        // Silently refresh MCP marketplace catalog
        controller.refreshMcpMarketplace(true /* sendCatalogEvent */)

        // Ensure providers and host identity are attached now that the webview is live.
        // Usage reporting is on by default, so a host that turned telemetry off is
        // respected silently here; only an explicit opt-in warns about it.
        void getTelemetryService()

        return Empty.create({})
    } catch (error) {
        Logger.error("Failed to initialize webview:", error)
        return Empty.create({})
    }
}
