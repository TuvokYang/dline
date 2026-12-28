import type { ModelInfo } from "@shared/proto/dline/models"
import { mergeCapabilities, mergeDefined } from "./effective-model-info"
import { getProviderCatalog, getProviderSeedConfig } from "./model-infos"

/** Already published data only. Keys are exact catalog keys and model IDs, never credentials or URLs. */
export type ModelMetadataSnapshot = ReadonlyMap<string, ReadonlyMap<string, ModelInfo>>

export function exactModel(models: Readonly<Record<string, ModelInfo>> | undefined, id: string): ModelInfo | undefined {
    const model = models && Object.hasOwn(models, id) ? models[id] : undefined
    return model?.id === id ? model : undefined
}

/** Fill holes without merging pricing strategies or mixing different reasoning modes. */
function fill(primary: ModelInfo | undefined, fallback: ModelInfo | undefined): ModelInfo | undefined {
    if (!primary || !fallback) return primary ?? fallback
    const mode = primary.capabilities?.thinking?.mode
    const otherMode = fallback.capabilities?.thinking?.mode
    const base =
        mode && otherMode && mode !== otherMode ? { ...fallback.capabilities, thinking: undefined } : fallback.capabilities
    return {
        ...mergeDefined(fallback, primary),
        id: primary.id,
        name: primary.name && primary.name !== primary.id ? primary.name : (fallback.name ?? primary.name),
        apiFormats: primary.apiFormats?.length ? primary.apiFormats : fallback.apiFormats,
        capabilities: base || primary.capabilities ? mergeCapabilities(base, primary.capabilities ?? {}) : undefined,
        pricing: primary.pricing ?? fallback.pricing,
    }
}

/** Only explicit producer/model names identify a producer. Never infer a route from a substring or a default. */
function producerFacts(catalogKey: string, id: string, metadata?: ModelMetadataSnapshot): ModelInfo | undefined {
    if (!id.includes("/")) return undefined
    const parts = id.split("/")
    if (parts.length !== 2 || !parts[0] || !parts[1]) return undefined
    const [producer, modelId] = parts
    const reference = metadata?.get(producer)?.get(modelId)
    const seed = exactModel(getProviderSeedConfig(producer)?.models, modelId)
    const match = fill(reference?.id === modelId ? reference : undefined, seed)
    if (!match || match.userDefined) return undefined
    if (producer === catalogKey) return { ...match, id }
    // A reseller's prices, API formats, hosted tools and account permissions are not the producer's.
    const { contextWindow, maxTokens, supportsImages, inputMediaTypes } = match.capabilities ?? {}
    return { id, name: match.name, capabilities: { contextWindow, maxTokens, supportsImages, inputMediaTypes } }
}

interface Declarations {
    catalog?: ModelInfo
    listed?: ModelInfo
    selected?: ModelInfo
    metadata?: ModelMetadataSnapshot
}

/** Resolve one ID without adding a candidate. Profile configuration overrides are applied afterwards. */
export function resolveDeclaration(catalogKey: string, id: string, sources: Declarations): ModelInfo | undefined {
    if (!id) return undefined
    const { catalog, listed, selected, metadata } = sources
    const local = catalog?.id === id ? catalog : undefined
    if (local?.userDefined) return local
    const saved = selected?.id === id ? selected : undefined
    const remote = listed?.id === id ? listed : undefined
    const extra = metadata?.get(catalogKey)?.get(id)
    const supplement = extra?.id === id ? extra : undefined
    // An exact provider declaration outranks a qualified producer fallback. Never correlate unrelated bare IDs.
    const exact = fill(fill(local, saved), remote)
    return fill(fill(exact, supplement), producerFacts(catalogKey, id, metadata))
}

/** A hidden local model may still match a manually entered ID. Never expose the seed as another option list. */
export function selectedDeclaration(
    catalogKey: string,
    id: string,
    models: Readonly<Record<string, ModelInfo>> | undefined,
    selected?: ModelInfo,
): ModelInfo | undefined {
    if (!id || !catalogKey) return undefined
    const catalog = exactModel(models, id)
    const saved = selected?.id === id ? selected : undefined
    const seed = !catalog ? exactModel(getProviderCatalog(catalogKey)?.catalog.models, id) : undefined
    return resolveDeclaration(catalogKey, id, { catalog, selected: saved, listed: seed })
}
