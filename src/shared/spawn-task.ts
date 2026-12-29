import type { UiAskSpawnTask } from "./ExtensionMessage"
import type { ModelInfo } from "./proto/dline/models"
import type { ApiProfile } from "./proto/dline/profile"
import type { OpenAiServiceTier } from "./storage/types"
import { resolveProfileServiceTier } from "./task-provider-overrides"
import { resolveProfileReasoningConfig, resolveTaskThinkingConfig } from "./task-reasoning"

/** Older history may have a plain task description and no startup mode. */
export function readSpawnTask(text = ""): Partial<UiAskSpawnTask> {
    try {
        const value = JSON.parse(text) as UiAskSpawnTask
        if (typeof value?.task === "string") {
            return { ...value, mode: value.mode === "plan" || value.mode === "act" ? value.mode : undefined }
        }
    } catch {
        // Keep plain-text rows readable.
    }
    return { task: text }
}

/** Only these task-local fields may change on the requested startup mode. */
export interface SpawnOverrides {
    readonly modelId?: string
    readonly effort?: string
    readonly budgetTokens?: number
    readonly serviceTier?: OpenAiServiceTier
}

/** Read-only UI facts, captured once so renaming a Profile cannot rewrite history. */
export interface SpawnSelection {
    readonly name: string
    readonly model: string
    readonly level?: string
    readonly budget?: number
    readonly tier?: OpenAiServiceTier
}

export function spawnSelection(profile: ApiProfile, model: ModelInfo, overrides: SpawnOverrides): SpawnSelection {
    const thinking = resolveTaskThinkingConfig(model.capabilities)
    const reasoning = resolveProfileReasoningConfig(profile, model.capabilities)
    const effort = overrides.effort ?? reasoning?.effort
    const level = effort && thinking?.effortLevels?.includes(effort) ? effort : thinking?.defaultEffort
    return {
        name: profile.name || `${profile.provider}:${profile.modelId}`,
        model: model.id,
        level: thinking?.mode === "effort" ? level : undefined,
        budget: thinking?.mode === "budget" ? (overrides.budgetTokens ?? reasoning?.thinkingBudget) : undefined,
        tier: overrides.serviceTier ?? resolveProfileServiceTier(profile),
    }
}
