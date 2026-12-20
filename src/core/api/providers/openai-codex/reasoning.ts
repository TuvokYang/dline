import type { ModelCapabilities } from "@shared/proto/dline/models/metadata"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import { PERSISTENT_REASONING_EFFORT } from "@shared/providers/openai-thinking-mode"
import { encodeOpenAIResponsesReasoning, resolveOpenAIReasoning } from "../openai/reasoning"

/** Codex may declare ultra independently of the API-key endpoint's legal efforts. */
export function resolveCodexReasoning(
    capabilities: ModelCapabilities | undefined,
    config: ReasoningConfig | undefined,
    persistent = false,
) {
    // Codex normalizes its local Persistent preset to this distinct wire value.
    if (persistent) return { enabled: true, reasoning: { effort: "disabled" as const } }
    const standard =
        config?.effort === PERSISTENT_REASONING_EFFORT ? undefined : config && { ...config, persistentDeadline: undefined }
    const resolved = resolveOpenAIReasoning(capabilities, standard)
    const enabled = resolved.mode === "effort" && resolved.enabled
    const candidate = standard?.effort?.trim().toLowerCase() || capabilities?.thinking?.defaultEffort
    const declaredUltra = enabled && candidate === "ultra" && capabilities?.thinking?.effortLevels?.includes("ultra")
    return {
        enabled,
        reasoning: declaredUltra ? { effort: "ultra", summary: "auto" } : encodeOpenAIResponsesReasoning(capabilities, standard),
    }
}
