import { type AvailableModelsResponse, ModelInfo } from "@shared/proto/dline/models"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveProfileCatalogKey } from "@shared/providers/profile-model-info"
import { useContext, useEffect, useMemo, useSyncExternalStore } from "react"
import { ExtensionStateContext } from "@/context/ExtensionStateContext"
import { profileCatalog, refreshModelList } from "@/services/model-catalog"
import type { ModelRefresh } from "../common/ModelRefreshButton"

export type ModelOptionOrigin = "catalog" | "remote"

/** Index for metadata lookup only. The server's array remains the sole presentation order. */
function indexChoices(response?: AvailableModelsResponse) {
    const group = response?.providers[0]
    const options = group?.models ?? []
    const models = Object.fromEntries(options.map((model) => [model.id, model]))
    const defaultModelId = group?.defaultModelId || options[0]?.id || ""
    const listed = new Set(response?.status?.listedIds)
    const custom = new Set(response?.status?.customIds)
    const optionOrigins: Record<string, ModelOptionOrigin> = Object.create(null)
    for (const { id } of options) {
        if (!custom.has(id)) optionOrigins[id] = listed.has(id) ? "remote" : "catalog"
    }
    return {
        options,
        models,
        optionOrigins,
        defaultModelId,
        modelInfoSaneDefaults: models[defaultModelId] ?? options[0] ?? ModelInfo.create(),
        imageModels: group?.imageModels ?? [],
        defaultImageModelId: group?.defaultImageModelId ?? "",
    }
}

/** Subscribing or changing versions can only read. The command is exclusively a button handler. */
export function useProviderModelOptions(profile?: ApiProfile, command?: () => Promise<unknown>) {
    const state = useContext(ExtensionStateContext)
    const profileId = profile?.provider ? profile.id : ""
    const key = profile && resolveProfileCatalogKey(profile)
    const catalog = profileCatalog(profileId, state?.profileCatalogRevision ?? 0)
    const version = state?.providersVersion ?? 0
    const favorites = JSON.stringify(state?.favoritedModelIds ?? [])
    const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
    useEffect(() => {
        void catalog.read(version, favorites)
    }, [catalog, version, favorites])
    const response = snapshot.response?.providers[0]?.provider === key ? snapshot.response : undefined
    const choices = useMemo(() => indexChoices(response), [response])
    const failed = Boolean(snapshot.error || response?.status?.refreshFailed)
    const modelRefresh: ModelRefresh = {
        refreshing: Boolean(snapshot.manual || response?.status?.refreshing),
        result: failed ? { status: "failed" } : undefined,
        onRefresh: async () => {
            if (!profileId || catalog.getSnapshot().manual) return
            catalog.update({ manual: true, error: undefined })
            try {
                if (command) await command()
                else await refreshModelList(profileId)
                await catalog.read(undefined, undefined, true)
            } catch (error) {
                catalog.update({ error: error instanceof Error ? error : new Error("Model refresh failed") })
            } finally {
                catalog.update({ manual: false })
            }
        },
    }
    return { ...choices, modelRefresh, status: response?.status, error: snapshot.error, loading: !response && !failed }
}
