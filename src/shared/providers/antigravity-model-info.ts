import type { ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat, type ModelCapabilities, type ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { mergeDefined } from "./effective-model-info"

export const ANTIGRAVITY_DEFAULT_EFFORT_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const
export const ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 1_000_000
export const ANTIGRAVITY_DEFAULT_MAX_TOKENS = 65_536

function resolveAntigravityThinking(thinking: ThinkingConfig | undefined): ThinkingConfig {
    if (thinking?.mode && (thinking.mode !== "effort" || (thinking.effortLevels?.length ?? 0) > 0)) {
        return {
            ...thinking,
            ...(thinking.effortLevels ? { effortLevels: [...thinking.effortLevels] } : {}),
        }
    }
    return mergeDefined<ThinkingConfig>(
        {
            supported: true,
            mode: "effort",
            effortLevels: [...ANTIGRAVITY_DEFAULT_EFFORT_LEVELS],
            defaultEnabled: true,
            canDisable: true,
        },
        thinking ?? {},
    ) as ThinkingConfig
}

/**
 * Fill default Antigravity ACP capabilities and thinking metadata before applying Profile overrides.
 */
export function resolveAntigravityModel(modelId: string, base: ModelInfo | undefined): ModelInfo {
    const baseCaps = base?.capabilities
    const capabilities = mergeDefined<ModelCapabilities>(
        {
            supportsTools: false,
            supportsReasoning: true,
            supportsImages: true,
            supportsPromptCache: true,
            contextWindow: ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
            maxTokens: ANTIGRAVITY_DEFAULT_MAX_TOKENS,
        },
        baseCaps ?? {},
    ) as ModelCapabilities

    if (capabilities.supportsReasoning !== false && capabilities.thinking?.supported !== false) {
        capabilities.thinking = resolveAntigravityThinking(baseCaps?.thinking)
        capabilities.supportsReasoning ??= capabilities.thinking.supported
    }

    const effectiveId = modelId || base?.id || "default"
    return {
        ...base,
        id: effectiveId,
        name: base?.name || (modelId ? modelId : "Antigravity Default"),
        apiFormats: base?.apiFormats?.length ? [...base.apiFormats] : [ApiFormat.ACP],
        capabilities,
    }
}
