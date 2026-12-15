import type { ModelInfo } from "@shared/proto/dline/models"
import type { ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { OPENAI_COMPATIBLE_REASONING_EFFORT_OPTIONS } from "@shared/storage/types"
import { mergeDefined } from "./effective-model-info"
import { inheritModelInfo } from "./model-inheritance"

/** Product compatibility choices, not a claim that every gateway accepts every effort. */
function compatibleThinking(thinking: ThinkingConfig | undefined): ThinkingConfig {
    if (thinking?.mode && (thinking.mode !== "effort" || thinking.effortLevels !== undefined)) {
        return { ...thinking, ...(thinking.effortLevels ? { effortLevels: [...thinking.effortLevels] } : {}) }
    }
    return mergeDefined<ThinkingConfig>(
        {
            supported: true,
            mode: "effort",
            effortLevels: [...OPENAI_COMPATIBLE_REASONING_EFFORT_OPTIONS],
            defaultEnabled: true,
            canDisable: true,
        },
        thinking ?? {},
    )
}

/**
 * Fill effective OpenAI metadata before Profile overrides are applied.
 *
 * GPT minor versions inherit missing compatibility capabilities from the same
 * variant. Identity, rates, limits and protocols remain the selected model's own.
 * Explicit false values and empty effort lists survive; an unselected effort
 * stays absent so enabling compatibility never fabricates a medium preference.
 */
export function resolveOpenAIModel(
    modelId: string,
    base: ModelInfo | undefined,
    models: Readonly<Record<string, ModelInfo>> = {},
    preferredEffort?: string,
): ModelInfo {
    const inherited = inheritModelInfo(modelId, base, models, "gpt")
    const capabilities = inherited.capabilities
    const declared = capabilities.thinking
    if (capabilities.supportsReasoning !== false && declared?.supported !== false) {
        capabilities.thinking = compatibleThinking(declared)
        // Compatibility choices are tentative and do not establish support for a default effort.
        if (preferredEffort && declared?.mode === "effort" && declared.effortLevels?.includes(preferredEffort)) {
            capabilities.thinking.defaultEffort = preferredEffort
        }
        capabilities.supportsReasoning ??= capabilities.thinking.supported
    }
    return { ...inherited, capabilities }
}

/** Use the OpenAI API-key provider's effort preference without changing Codex or compatible providers. */
export function resolveOpenAIProviderModel(
    modelId: string,
    base: ModelInfo | undefined,
    models: Readonly<Record<string, ModelInfo>>,
): ModelInfo {
    return resolveOpenAIModel(modelId, base, models, "xhigh")
}
