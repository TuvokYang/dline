import { type AvailableModelsResponse, GetAvailableModelsRequest, ProviderModelsRequest } from "@shared/proto/dline/models"
import { ModelsServiceClient } from "./grpc-client"

interface Snapshot {
    response?: AvailableModelsResponse
    error?: Error
    manual?: boolean
}

/** A read generation belongs to one saved Profile, never to the provider as a whole. */
export class ProfileCatalog {
    private listeners = new Set<() => void>()
    private snapshot: Snapshot = {}
    private generation = 0
    private version = -1
    private favorites = ""

    constructor(readonly profileId: string) {}

    getSnapshot = () => this.snapshot
    subscribe = (listener: () => void) => {
        this.listeners.add(listener)
        return () => {
            this.listeners.delete(listener)
            queueMicrotask(() => {
                if (!this.listeners.size && catalogs.get(this.profileId)?.catalog === this) catalogs.delete(this.profileId)
            })
        }
    }

    update(patch: Snapshot) {
        this.snapshot = { ...this.snapshot, ...patch }
        for (const listener of this.listeners) listener()
    }

    async read(version = this.version, favorites = this.favorites, reload = false) {
        if (!this.profileId || version < this.version) return
        if (!reload && this.version === version && this.favorites === favorites) return
        this.version = version
        this.favorites = favorites
        const generation = ++this.generation
        try {
            const response = await readModelCatalog(this.profileId)
            if (generation === this.generation) this.update({ response, error: undefined })
        } catch (error) {
            if (generation === this.generation) {
                this.update({ error: error instanceof Error ? error : new Error("Model read failed") })
            }
        }
    }
}

const catalogs = new Map<string, { revision: number; catalog: ProfileCatalog }>()

export function profileCatalog(profileId: string, revision: number) {
    const existing = catalogs.get(profileId)
    if (existing && existing.revision >= revision) return existing.catalog
    const catalog = new ProfileCatalog(profileId)
    catalogs.set(profileId, { revision, catalog })
    return catalog
}

export async function readModelCatalog(profileId: string) {
    const response = await ModelsServiceClient.getAvailableModels(GetAvailableModelsRequest.create({ profileId }))
    if (response.status?.profileId !== profileId || response.providers.length !== 1) {
        throw new Error("Unexpected Profile model response")
    }
    return response
}

export async function refreshModelList(profileId: string) {
    await ModelsServiceClient.refreshProviderModels(ProviderModelsRequest.create({ profileId, forceRefresh: true }))
}
