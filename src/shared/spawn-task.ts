import type { UiAskSpawnTask } from "./ExtensionMessage"
import type { ModelInfo } from "./proto/dline/models"
import type { ApiProfile } from "./proto/dline/profile"
import { isOpenAiServiceTier, type OpenAiServiceTier } from "./storage/types"
import { resolveProfileServiceTier } from "./task-provider-overrides"
import { resolveProfileReasoningConfig, resolveTaskThinkingConfig } from "./task-reasoning"

/** Older history may have a plain task description and no startup mode. */
export function readSpawnTask(text = ""): Partial<UiAskSpawnTask> {
    try {
        const value = JSON.parse(text) as Partial<UiAskSpawnTask>
        if (typeof value?.task === "string") {
            return {
                ...value,
                mode: value.mode === "plan" || value.mode === "act" ? value.mode : undefined,
                approved: readSpawnSelection(value.approved),
            }
        }
    } catch {
        // Keep plain-text rows readable.
    }
    return { task: text }
}

/** A stored selection is shown only when it carries the identity of what was approved. */
function readSpawnSelection(value: unknown): SpawnSelection | undefined {
    if (value === null || typeof value !== "object") return undefined
    const selection = value as Partial<SpawnSelection>
    if (typeof selection.name !== "string" || typeof selection.model !== "string") return undefined
    return {
        name: selection.name,
        model: selection.model,
        ...(typeof selection.level === "string" ? { level: selection.level } : {}),
        ...(typeof selection.budget === "number" ? { budget: selection.budget } : {}),
        ...(isOpenAiServiceTier(selection.tier) ? { tier: selection.tier } : {}),
    }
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
    const overridesReasoning = overrides.effort !== undefined || overrides.budgetTokens !== undefined
    // A Profile can disable reasoning explicitly; its default effort is then not in effect.
    const disabled = !overridesReasoning && reasoning?.enableThinking === false && thinking?.canDisable !== false
    const effort = overrides.effort ?? (disabled ? undefined : reasoning?.effort)
    const level = disabled
        ? thinking?.effortLevels?.includes("none")
            ? "none"
            : undefined
        : effort && thinking?.effortLevels?.includes(effort)
          ? effort
          : thinking?.defaultEffort
    return {
        name: profile.name || `${profile.provider}:${profile.modelId}`,
        model: model.id,
        level: thinking?.mode === "effort" ? level : undefined,
        budget: thinking?.mode === "budget" ? (disabled ? 0 : (overrides.budgetTokens ?? reasoning?.thinkingBudget)) : undefined,
        tier: overrides.serviceTier ?? resolveProfileServiceTier(profile),
    }
}
