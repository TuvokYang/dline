import type { ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat, type ModelCapabilities, type ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { mergeDefined } from "./effective-model-info"

export const ANTIGRAVITY_DEFAULT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh"] as const
export const ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW = 1_000_000
export const ANTIGRAVITY_DEFAULT_MAX_TOKENS = 65_536

export function resolveDefaultAntigravityEffortLevels(modelId: string): string[] {
    if (/^(claude-|gemini-4-carbon\b)/i.test(modelId.trim())) {
        return ["low", "medium", "high"]
    }
    return [...ANTIGRAVITY_DEFAULT_EFFORT_LEVELS]
}

function resolveAntigravityThinking(modelId: string, thinking: ThinkingConfig | undefined): ThinkingConfig {
    if (thinking?.supported === false) {
        return {
            ...thinking,
            effortLevels: thinking.effortLevels ? [...thinking.effortLevels] : [],
        }
    }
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
            effortLevels: resolveDefaultAntigravityEffortLevels(modelId),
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
    const reasoningDisabled = baseCaps?.supportsReasoning === false || baseCaps?.thinking?.supported === false
    const capabilities = mergeDefined<ModelCapabilities>(
        {
            supportsTools: false,
            supportsReasoning: !reasoningDisabled,
            supportsImages: true,
            supportsPromptCache: true,
            contextWindow: ANTIGRAVITY_DEFAULT_CONTEXT_WINDOW,
            maxTokens: ANTIGRAVITY_DEFAULT_MAX_TOKENS,
        },
        baseCaps ?? {},
    ) as ModelCapabilities

    const effectiveId = modelId || base?.id || "default"
    if (reasoningDisabled) {
        capabilities.supportsReasoning = false
        if (baseCaps?.thinking) {
            capabilities.thinking = resolveAntigravityThinking(effectiveId, {
                ...baseCaps.thinking,
                supported: false,
            })
        }
    } else {
        capabilities.thinking = resolveAntigravityThinking(effectiveId, baseCaps?.thinking)
        capabilities.supportsReasoning ??= capabilities.thinking.supported
    }

    return {
        ...base,
        id: effectiveId,
        name: base?.name || (modelId ? modelId : "Antigravity Default"),
        apiFormats: base?.apiFormats?.length ? [...base.apiFormats] : [ApiFormat.ACP],
        capabilities,
    }
}
