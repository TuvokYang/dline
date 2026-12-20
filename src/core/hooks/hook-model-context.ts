import type { ApiHandler } from "@core/api/ApiHandler"
import { resolveProviderFromProfile } from "@core/api/provider-resolution"
import type { StateManager } from "@core/storage/StateManager"
import type { ApiProvider } from "@shared/api"
import type { HookModelInputContext } from "./hook-factory"

export type ResolvedHookModelContext = Required<HookModelInputContext>

/**
 * Resolve the active provider/model pair used for hook payload metadata.
 */
export function getHookModelContext(api: ApiHandler, stateManager: StateManager, taskId: string): ResolvedHookModelContext {
    // The hook describes one Task's request, so its mode and Profile are that
    // Task's, never the shared global fallback.
    const mode = stateManager.getSettingsKeyForTask("mode", taskId)
    const resolvedMode = mode === "plan" ? "plan" : "act"
    const apiConfig = stateManager.resolveApiConfiguration(taskId).configuration
    // `api` is the handler for the currently resolved mode, so its model is the
    // one the hook describes; the provider comes from that mode's profile.
    const provider = (
        resolvedMode === "plan"
            ? resolveProviderFromProfile(apiConfig.planModeProfile)
            : resolveProviderFromProfile(apiConfig.actModeProfile)
    ) as ApiProvider | undefined
    const slug = api.getModel().id

    return {
        provider: provider || "unknown",
        slug: slug || "unknown",
    }
}
