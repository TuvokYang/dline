import { ModelRegistry } from "@core/model-registry/ModelRegistry"
import { usesImageListing } from "@core/model-registry/profile-models"
import { discoverProviderModels } from "@core/model-registry/remote/model-refresh"
import type { ProviderRemoteContext } from "@core/model-registry/remote/model-source"
import { getModelSource } from "@core/model-registry/remote/vendors"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { getProviderCatalog } from "@shared/providers/model-infos"
import { resolveProfileCatalogKey } from "@shared/providers/profile-model-info"
import { Logger } from "@shared/services/Logger"
import type { Controller } from ".."
import { modelConnection, modelTarget } from "./model-target"
import { refreshOpenRouterModels } from "./refreshOpenRouterModels"
import { refreshVercelAiGatewayModels } from "./refreshVercelAiGatewayModels"

const persisted = new Set(["opencode", "antigravity", "moonshot", "xai", "xai-grok"])
const panels = new Set<Controller>()
let listingRevision = 0

export function attachModelPanel(controller: Controller): void {
    panels.add(controller)
}

export function detachModelPanel(controller: Controller): void {
    panels.delete(controller)
}

export function modelRevision(): number {
    return listingRevision
}

/** Notify with a revision only. Each panel reads its own saved Profile, never another panel's data. */
function publishChange(): void {
    listingRevision++
    for (const panel of panels) {
        if (!panel.isUiAttached()) continue
        void panel.postStateToWebview().catch(() => Logger.warn("[ModelDiscovery] State notification failed"))
    }
}

interface Preview {
    providerId: string
    connection: ProviderRemoteContext
    throwOnError: boolean
}

interface Schedule {
    current: (profile: ApiProfile) => boolean
    expires: (timestamp: number) => void
}

/** A UI refresh and the lifecycle scheduler use the same confirmed connection and registry. */
export async function refreshProfileListing(
    controller: Controller,
    profileId: string,
    forceRefresh: boolean,
    context?: Preview | Schedule,
) {
    const preview = context && "connection" in context ? context : undefined
    const schedule = context && "current" in context ? context : undefined
    const profile = preview ? undefined : await modelTarget(profileId)
    if (profile?.enabled === false) throw new Error("The requested model Profile is disabled")
    const providerId = profile ? resolveProfileCatalogKey(profile) : preview?.providerId
    if (!providerId) throw new Error("A model provider is required")
    const connection = profile ? await modelConnection(profile) : preview?.connection
    if (!connection) throw new Error("No authenticated model connection is available")
    const owner = getProviderCatalog(providerId)?.provider.provider ?? providerId
    const registry = ModelRegistry.getInstance()
    const source = getModelSource(providerId)
    if (profile && schedule && !schedule.current(profile)) return {}
    if (!source) {
        if (profile && forceRefresh) {
            await registry.reload({ includeProviderIds: new Set([owner]) })
            publishChange()
        }
        return {}
    }
    const events = { onChange: profile ? publishChange : undefined, onExpiry: schedule?.expires }
    if (profile && providerId === "openrouter") return refreshOpenRouterModels(controller, forceRefresh, events)
    if (profile && providerId === "vercel-ai-gateway") return refreshVercelAiGatewayModels(controller, forceRefresh, events)
    const persist = !connection.imageModelsOnly && (preview ? persisted.has(owner) : source.publicCatalog === true)
    const version = registry.version
    const models = await discoverProviderModels(providerId, connection, {
        persist,
        forceRefresh,
        throwOnError: preview?.throwOnError ?? true,
        ...events,
    })
    if (persist && registry.version !== version && Object.keys(models).length) {
        if (profile) publishChange()
        else await controller.postStateToWebview()
    }
    if (profile && usesImageListing(profile) && (!schedule || schedule.current(profile))) {
        await discoverProviderModels(providerId, { ...connection, imageModelsOnly: true }, { forceRefresh, ...events })
    }
    return models
}
