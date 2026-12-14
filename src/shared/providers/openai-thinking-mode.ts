import type { ModelCapabilities } from "@shared/proto/dline/models/metadata"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"

/** The only deadline the Responses API accepts for persistent reasoning. */
export const PERSISTENT_REASONING_DEADLINE = "24h"

/**
 * Thinking controls an OpenAI Profile can select.
 *
 * `none` disables reasoning, `effort` picks a reasoning level, and `persistent`
 * spends a time budget across repeated attempts instead of a fixed level.
 */
export type ThinkingMode = "none" | "effort" | "persistent"

/**
 * The facts that decide which thinking controls exist, independent of how they
 * travelled: model metadata declares them, and a Profile override may refine them.
 */
export interface ThinkingModeFacts {
    persistentSupported?: boolean
    canDisable?: boolean
}

/** Read the mode facts from a model declaration; absence keeps the legacy controls. */
export function thinkingModeFacts(capabilities: ModelCapabilities | undefined): ThinkingModeFacts {
    if (capabilities?.supportsReasoning === false || capabilities?.thinking?.supported !== true) return {}
    return {
        ...(capabilities.thinking.persistentSupported !== undefined
            ? { persistentSupported: capabilities.thinking.persistentSupported }
            : {}),
        ...(capabilities.thinking.canDisable !== undefined ? { canDisable: capabilities.thinking.canDisable } : {}),
    }
}

/**
 * The modes this model may offer, in display order.
 *
 * An empty result keeps the legacy thinking controls: the model either declares
 * no reasoning or does not declare persistent reasoning. `none` is absent when
 * the model declares that thinking cannot be disabled, because the provider
 * would reject the resulting request.
 */
export function selectableThinkingModes(facts: ThinkingModeFacts | undefined): ThinkingMode[] {
    if (facts?.persistentSupported !== true) return []
    return facts.canDisable === false ? ["effort", "persistent"] : ["none", "effort", "persistent"]
}

/** Project the stored preference onto one of the offered modes. */
export function resolveThinkingMode(reasoning: ReasoningConfig | undefined, facts: ThinkingModeFacts | undefined): ThinkingMode {
    const modes = selectableThinkingModes(facts)
    if (modes.includes("persistent") && reasoning?.persistentDeadline?.trim()) return "persistent"
    if (!modes.includes("none")) return "effort"
    const disabled = reasoning?.enableThinking === false || reasoning?.effort?.trim().toLowerCase() === "none"
    return disabled ? "none" : "effort"
}

/**
 * Build the preference for one mode.
 *
 * The modes are mutually exclusive at the provider, so selecting one clears the
 * fields that belong to the others. The reasoning display choice is orthogonal
 * and is carried through.
 */
export function applyThinkingMode(mode: ThinkingMode, current: ReasoningConfig | undefined, effort?: string): ReasoningConfig {
    const display = current?.display
    switch (mode) {
        case "persistent":
            return {
                enableThinking: true,
                effort: undefined,
                thinkingBudget: undefined,
                persistentDeadline: PERSISTENT_REASONING_DEADLINE,
                display,
            }
        case "none":
            return {
                enableThinking: false,
                effort: undefined,
                thinkingBudget: undefined,
                persistentDeadline: undefined,
                display,
            }
        case "effort":
            return {
                enableThinking: true,
                effort: effort || undefined,
                thinkingBudget: undefined,
                persistentDeadline: undefined,
                display,
            }
    }
}

/**
 * The persistent deadline to send, or undefined when this model must use the
 * standard effort control.
 */
export function resolvePersistentDeadline(
    reasoning: ReasoningConfig | undefined,
    facts: ThinkingModeFacts | undefined,
): string | undefined {
    if (!selectableThinkingModes(facts).includes("persistent")) return undefined
    const deadline = reasoning?.persistentDeadline?.trim()
    return deadline ? deadline : undefined
}
