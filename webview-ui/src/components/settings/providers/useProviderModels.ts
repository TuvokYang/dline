import type { ApiProfile } from "./ProviderProfile"
import { useProviderModelOptions } from "./useProviderModelOptions"

/** Adapter for selectors that display metadata by ID rather than autocomplete suggestions. */
export function useProviderModels(profile?: ApiProfile, command?: () => Promise<unknown>) {
    const { modelRefresh, ...catalog } = useProviderModelOptions(profile, command)
    return { ...catalog, catalogRefresh: modelRefresh }
}
