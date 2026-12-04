import { DEFAULT_LOCAL_SEARCH_ENGINE, type LocalSearchEngineId } from "@shared/web-search"
import { browserFetchDescriptor } from "../web-fetch/browser-fetch-descriptor"
import type { LocalWebFetchProvider } from "../web-fetch/LocalWebFetchProvider"
import { type LocalSearchProviderDescriptor, localSearchDescriptors } from "../web-search/LocalSearchProvider"

/** Prompt assembly consumes capabilities declared by the selected local executors. */
export interface LocalWebToolCapabilities {
    readonly search: Pick<LocalSearchProviderDescriptor, "supportsPrompt">
    readonly fetch: Pick<LocalWebFetchProvider, "supportsPrompt">
}

/** Read metadata only; no executor is instantiated and no retrieval is performed. */
export function resolveLocalWebToolCapabilities(
    searchEngine: LocalSearchEngineId = DEFAULT_LOCAL_SEARCH_ENGINE,
): LocalWebToolCapabilities {
    return {
        search: localSearchDescriptors[searchEngine],
        fetch: { supportsPrompt: browserFetchDescriptor.supportsPrompt },
    }
}
