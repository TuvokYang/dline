/**
 * Moonshot AI provider model definitions.
 *
 * Verified against https://platform.kimi.com/docs/models.md (2026-12-22):
 * only the K3 series is still served; the K2 models previously listed here
 * are retired. The `/v1/models` listing publishes context length plus
 * image/reasoning flags, but not the output limit, tool/cache support,
 * thinking levels or prices, so this catalog owns those facts and remote
 * discovery overlays them.
 * @see https://platform.kimi.com/docs/api/list-models
 */
import type { ModelInfo } from "@shared/api"
import { ApiFormat, type ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { flatPricing } from "./pricing"

// Kimi K3 serves the same models over Chat Completions, Responses and Anthropic Messages.
const KIMI_K3_API_FORMATS = [ApiFormat.OPENAI_CHAT, ApiFormat.OPENAI_RESPONSES, ApiFormat.ANTHROPIC_CHAT]

// K3 reasons on every request; top-level `reasoning_effort` accepts low/high/max, default max.
const KIMI_K3_THINKING: ThinkingConfig = {
    supported: true,
    mode: "effort",
    effortLevels: ["low", "high", "max"],
    defaultEnabled: true,
    defaultEffort: "max",
    canDisable: false,
}

// K3 raised the context window to 1M and keeps reasoning always-on, so the
// thinking declaration reflects the provider rather than a selectable mode.
export const moonshotModels: Record<string, ModelInfo> = {
    "kimi-k3.1-pro": {
        id: "kimi-k3.1-pro",
        name: "kimi-k3.1-pro",
        apiFormats: KIMI_K3_API_FORMATS,
        capabilities: {
            maxTokens: 128_000,
            contextWindow: 1_048_576,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            thinking: KIMI_K3_THINKING,
        },
        pricing: flatPricing(0.6, 3.0, undefined, 0.1),
    },
    "kimi-k3.1-pro-highspeed": {
        id: "kimi-k3.1-pro-highspeed",
        name: "kimi-k3.1-pro-highspeed",
        apiFormats: KIMI_K3_API_FORMATS,
        capabilities: {
            maxTokens: 128_000,
            contextWindow: 1_048_576,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            thinking: KIMI_K3_THINKING,
        },
        pricing: flatPricing(2.4, 10),
    },
    "kimi-k3": {
        id: "kimi-k3",
        name: "kimi-k3",
        apiFormats: KIMI_K3_API_FORMATS,
        capabilities: {
            maxTokens: 128_000,
            contextWindow: 1_048_576,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            thinking: KIMI_K3_THINKING,
        },
        pricing: flatPricing(0.6, 3.0, undefined, 0.1),
    },
}

/** Default model ID for Moonshot provider */
export const moonshotDefaultModelId = "kimi-k3.1-pro"
