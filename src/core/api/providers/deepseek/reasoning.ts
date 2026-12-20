import type { ModelCapabilities, ThinkingConfig } from "@shared/proto/dline/models/metadata"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"

export interface DeepSeekReasoning {
    supported: boolean
    enabled: boolean
    effort?: string
}

/** Any level the model declares is acceptable; the declaration is the only authority on its range. */
function declaredEffort(value: string | undefined, thinking: ThinkingConfig): string | undefined {
    if (!value || !thinking.effortLevels?.includes(value)) return undefined
    return value
}

/** Encode DeepSeek aliases and defaults only inside a declared effort-mode capability. */
export function resolveDeepSeekReasoning(
    capabilities: ModelCapabilities | undefined,
    reasoning: ReasoningConfig | undefined,
): DeepSeekReasoning {
    const thinking = capabilities?.thinking
    if (capabilities?.supportsReasoning === false || thinking?.supported !== true || thinking.mode !== "effort") {
        return { supported: false, enabled: false }
    }
    let preference = reasoning?.effort?.trim().toLowerCase()
    const disabled = reasoning?.enableThinking === false || preference === "none"
    if ((preference === "xhigh" || preference === "ultra") && thinking.effortLevels?.includes("max")) preference = "max"
    const explicitEffort = declaredEffort(preference, thinking)
    // An explicit empty legacy config leaves thinking off; an absent config follows the declaration.
    const requested = reasoning?.enableThinking ?? (reasoning ? explicitEffort !== undefined : thinking.defaultEnabled === true)
    const enabled = thinking.canDisable === false || (!disabled && requested)
    if (!enabled) return { supported: true, enabled: false }

    const effort = explicitEffort ?? declaredEffort(thinking.defaultEffort, thinking)
    return { supported: true, enabled: true, effort }
}
