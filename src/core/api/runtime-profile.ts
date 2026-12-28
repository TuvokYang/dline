import type { ApiConfiguration } from "@shared/api"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { taskModelId } from "@shared/providers/task-model"
import type { Mode } from "@shared/storage/types"
import { applyTaskServiceTierOverride, validateTaskServiceTierOverride } from "@shared/task-provider-overrides"
import { applyTaskReasoningOverride, resolveTaskThinkingConfig, validateTaskReasoningOverride } from "@shared/task-reasoning"
import { getProfileModelInfo, resolveTaskProfile } from "./model-info"

/**
 * Apply mode-scoped Task overrides to a runtime-only Profile clone.
 *
 * The Catalog Profile remains unchanged. Overrides are revalidated at the
 * request-handler boundary against the selected model; a stored reasoning
 * override the selected model does not support is skipped, not rewritten or
 * thrown, so switching models never discards the user's saved choice.
 */
export function applyTaskRuntimeOverrides(profile: ApiProfile, configuration: ApiConfiguration, mode: Mode): ApiProfile {
    const reasoningOverride = mode === "plan" ? configuration.planModeReasoningOverride : configuration.actModeReasoningOverride
    const serviceTierOverride =
        mode === "plan" ? configuration.planModeServiceTierOverride : configuration.actModeServiceTierOverride

    const selected = resolveTaskProfile(profile, taskModelId(configuration, mode))
    const modelInfo = getProfileModelInfo(selected)
    let runtimeProfile: ApiProfile = { ...selected, modelInfo }
    if (reasoningOverride) {
        const validation = validateTaskReasoningOverride(reasoningOverride, resolveTaskThinkingConfig(modelInfo.capabilities))
        if (validation.valid) {
            runtimeProfile = applyTaskReasoningOverride(runtimeProfile, validation.override)
        }
    }

    if (serviceTierOverride) {
        const validation = validateTaskServiceTierOverride(serviceTierOverride, profile.provider)
        if (!validation.valid) throw new Error(validation.message)
        runtimeProfile = applyTaskServiceTierOverride(runtimeProfile, validation.override)
    }

    return runtimeProfile
}
