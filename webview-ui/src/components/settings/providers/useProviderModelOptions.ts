import { type AvailableModelsResponse, ModelInfo } from "@shared/proto/dline/models"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveProfileCatalogKey, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { withTaskModel } from "@shared/providers/task-model"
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

/** Passive rows can observe a mounted editor's snapshot without issuing a catalog RPC per Profile. */
function useProfileCatalog(profile: ApiProfile | undefined, intent: "observe" | "read") {
    const state = useContext(ExtensionStateContext)
    const profileId = profile?.provider ? profile.id : ""
    const key = profile && resolveProfileCatalogKey(profile)
    const catalog = profileCatalog(profileId, state?.profileCatalogRevision ?? 0)
    const version = state?.providersVersion ?? 0
    const favorites = JSON.stringify(state?.favoritedModelIds ?? [])
    const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
    useEffect(() => {
        if (intent === "read") void catalog.read(version, favorites)
    }, [catalog, version, favorites, intent])
    const response = snapshot.response?.providers[0]?.provider === key ? snapshot.response : undefined
    return { catalog, snapshot, response, profileId }
}

/** Only an explicit temporary model needs a catalog read independent of the active picker. */
export function useSelectedModel(profile: ApiProfile | undefined, modelId?: string) {
    const borrowed = modelId && modelId !== profile?.modelId
    const { response } = useProfileCatalog(profile, borrowed ? "read" : "observe")
    const options = response?.providers[0]?.models
    return useMemo(() => {
        if (!profile) return undefined
        if (borrowed) {
            const { models, defaultModelId } = indexChoices(response)
            const catalog = { models, defaultModelId }
            return resolveProfileModelInfo(withTaskModel(profile, modelId, catalog), catalog)
        }
        const declared = options?.find((model) => model.id === profile.modelId)
        return resolveProfileModelInfo(profile, declared ? { models: { [declared.id]: declared } } : undefined)
    }, [profile, borrowed, modelId, options, response])
}

/** Subscribing or changing versions can only read. The command is exclusively a button handler. */
export function useProviderModelOptions(profile?: ApiProfile, command?: () => Promise<unknown>) {
    const { catalog, snapshot, response, profileId } = useProfileCatalog(profile, "read")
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
