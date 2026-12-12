import type { ModelInfo } from "@shared/proto/dline/models"
import { useMemo } from "react"
import type { ModelRefresh } from "../common/ModelRefreshButton"
import { useModelRefresh } from "./useModelRefresh"

export interface ModelProbeOptions {
    /**
     * Fetches the model IDs the configured endpoint currently exposes.
     *
     * The hook always calls the newest function it received, so the callback
     * does not need a stable identity; `credentialsKey` decides when previously
     * discovered IDs stop describing the configured endpoint.
     */
    probe: (force: boolean) => Promise<string[]>
    /**
     * Identifies the endpoint the probe reads.
     *
     * Discovered IDs are dropped when this changes. Deriving it from the
     * credentials rather than the callback identity keeps a probe issued in the
     * same render as a credential edit from being discarded as stale.
     */
    credentialsKey?: string
    /** Skips probing while the endpoint credentials are incomplete. */
    enabled: boolean
    /** Kept in the list so the current selection stays visible before a probe returns. */
    selectedModelId?: string
}

export interface ModelProbeResult {
    /** Discovered IDs plus the current selection, as autocomplete entries. */
    models: Record<string, ModelInfo>
    modelRefresh: ModelRefresh
    error?: Error
}

/**
 * Discovers model IDs from a user-configured endpoint.
 *
 * Endpoints reached this way report identities only. Mark discovered entries
 * `userDefined` without borrowing another model's capabilities or prices;
 * complete catalog metadata comes from `useProviderModels` instead.
 */
export function useModelProbe({ probe, credentialsKey, enabled, selectedModelId }: ModelProbeOptions): ModelProbeResult {
    const { modelRefresh, error, value: discoveredIds } = useModelRefresh({ key: credentialsKey, enabled, load: probe, ttlMs: 0 })
    const models = useMemo<Record<string, ModelInfo>>(() => {
        const ids = new Set(discoveredIds?.filter(Boolean))
        if (selectedModelId) {
            ids.add(selectedModelId)
        }
        return Object.fromEntries(Array.from(ids).map((id) => [id, { id, name: id, userDefined: true }]))
    }, [discoveredIds, selectedModelId])

    return { models, modelRefresh, error }
}
