import { runtimeCatalog } from "@core/model-registry/profile-models"
import type { ModelInfo } from "@shared/api"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { withTaskModel } from "@shared/providers/task-model"

/**
 * Resolve effective model metadata for a profile using the runtime registry.
 *
 * @param profile ApiProfile containing provider, model selection, and overrides.
 * @returns Effective model metadata merged from registry and provider overrides.
 */
export function getProfileModelInfo(profile: ApiProfile): ModelInfo {
    return resolveProfileModelInfo(profile, runtimeCatalog(profile))
}

/**
 * Resolve the runtime-only Profile clone for one task-local model override.
 *
 * The catalog is loaded here so configured capability overrides are clamped to
 * what the borrowed model declares instead of falling back to stale metadata.
 *
 * @param profile Bound Profile the task runs on.
 * @param modelId Temporary task model ID, or empty when inheriting.
 * @returns Profile clone for the borrowed model, or the original when inheriting.
 */
export function resolveTaskProfile(profile: ApiProfile, modelId: string | undefined): ApiProfile {
    if (!modelId || profile.modelId === modelId) return profile
    return withTaskModel(profile, modelId, runtimeCatalog(profile, modelId))
}
