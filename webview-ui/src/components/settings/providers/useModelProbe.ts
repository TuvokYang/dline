import type { ModelInfo } from "@shared/proto/dline/models"
import { useMemo } from "react"
import type { ModelRefresh } from "../common/ModelRefreshButton"
import { useModelRefresh } from "./useModelRefresh"

export interface ModelProbeOptions {
    /**
     * Fetches model IDs or declared metadata from the configured endpoint.
     *
     * The hook always calls the newest function it received, so the callback
     * does not need a stable identity; `credentialsKey` decides when previously
     * discovered IDs stop describing the configured endpoint.
     */
    probe: (force: boolean) => Promise<readonly (string | ModelInfo)[]>
    /**
     * Identifies the endpoint the probe reads.
     *
     * Discovered IDs are dropped when this changes. Deriving it from the
     * credentials rather than the callback identity keeps a probe issued in the
     * same render as a credential edit from being discarded as stale.
     */
    credentialsKey?: string
    openKey?: string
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
 * Discovers models from a user-configured endpoint. A listing that returns only
 * IDs stays identity-only; an account listing may provide its own metadata.
 */
export function useModelProbe({ probe, credentialsKey, openKey, enabled, selectedModelId }: ModelProbeOptions): ModelProbeResult {
    const {
        modelRefresh,
        manual,
        error,
        value: discovered,
    } = useModelRefresh({ key: credentialsKey, openKey, enabled, load: probe, ttlMs: 0 })
    const models = useMemo<Record<string, ModelInfo>>(() => {
        const result: Record<string, ModelInfo> = Object.fromEntries(
            (discovered ?? [])
                .filter(Boolean)
                .map<[string, ModelInfo]>((item) =>
                    typeof item === "string" ? [item, { id: item, name: item, userDefined: true }] : [item.id, item],
                ),
        )
        if (selectedModelId && !result[selectedModelId]) {
            result[selectedModelId] = { id: selectedModelId, name: selectedModelId, userDefined: true }
        }
        return result
    }, [discovered, selectedModelId])

    const result: ModelRefresh["result"] =
        !manual || modelRefresh.refreshing
            ? undefined
            : error
              ? { status: "failed" }
              : { status: "listed", count: discovered?.length ?? 0 }
    return { models, modelRefresh: { ...modelRefresh, result }, error }
}
