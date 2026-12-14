/**
 * Moonshot AI Studio provider model definitions.
 * Extracted from api.ts moonshotModels (lines 4388-4452).
 */
import type { ModelInfo } from "@shared/api"
import type { ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { flatPricing } from "./pricing"

// K3 reasons on every request and the API declares no effort or budget control.
const KIMI_K3_THINKING: ThinkingConfig = {
    supported: true,
    mode: "effort",
    effortLevels: [],
    defaultEnabled: true,
    canDisable: false,
}

export const moonshotModels: Record<string, ModelInfo> = {
    // K3 raised the context window to 1M and made reasoning always-on, so the
    // thinking declaration reflects the provider rather than a selectable effort.
    "kimi-k3.1-pro": {
        id: "kimi-k3.1-pro",
        name: "kimi-k3.1-pro",
        capabilities: {
            maxTokens: 128_000,
            contextWindow: 1_048_576,
            supportsImages: true,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: KIMI_K3_THINKING,
        },
        pricing: flatPricing(0.6, 3.0, undefined, 0.1),
    },
    "kimi-k3.1-pro-highspeed": {
        id: "kimi-k3.1-pro-highspeed",
        name: "kimi-k3.1-pro-highspeed",
        capabilities: {
            maxTokens: 128_000,
            contextWindow: 1_048_576,
            supportsImages: true,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: KIMI_K3_THINKING,
        },
        pricing: flatPricing(2.4, 10),
    },
    "kimi-k3": {
        id: "kimi-k3",
        name: "kimi-k3",
        capabilities: {
            maxTokens: 128_000,
            contextWindow: 1_048_576,
            supportsImages: true,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: KIMI_K3_THINKING,
        },
        pricing: flatPricing(0.6, 3.0, undefined, 0.1),
    },
    "kimi-k2.5": {
        id: "kimi-k2.5",
        name: "kimi-k2.5",

        capabilities: {
            maxTokens: 32_000,
            contextWindow: 262_144,
            supportsImages: true,
            supportsPromptCache: true,
        },
        pricing: flatPricing(0.6, 3.0, undefined, 0.1),
    },
    "kimi-k2-0905-preview": {
        id: "kimi-k2-0905-preview",
        name: "kimi-k2-0905-preview",
        // temperature: 0.6,
        capabilities: {
            maxTokens: 16384,
            contextWindow: 262144,
            supportsImages: false,
            supportsPromptCache: false,
        },
        pricing: flatPricing(0.6, 2.5),
    },
    "kimi-k2-0711-preview": {
        id: "kimi-k2-0711-preview",
        name: "kimi-k2-0711-preview",
        // temperature: 0.6,
        capabilities: {
            maxTokens: 32_000,
            contextWindow: 131_072,
            supportsImages: false,
            supportsPromptCache: false,
        },
        pricing: flatPricing(0.6, 2.5),
    },
    "kimi-k2-turbo-preview": {
        id: "kimi-k2-turbo-preview",
        name: "kimi-k2-turbo-preview",
        // temperature: 0.6,
        capabilities: {
            maxTokens: 32_000,
            contextWindow: 262_144,
            supportsImages: false,
            supportsPromptCache: false,
        },
        pricing: flatPricing(2.4, 10),
    },
    "kimi-k2-thinking": {
        id: "kimi-k2-thinking",
        name: "kimi-k2-thinking",

        capabilities: {
            maxTokens: 32_000,
            contextWindow: 262_144,
            supportsImages: false,
            supportsPromptCache: false,
        },
        pricing: flatPricing(0.6, 2.5),
    },
    "kimi-k2-thinking-turbo": {
        id: "kimi-k2-thinking-turbo",
        name: "kimi-k2-thinking-turbo",

        capabilities: {
            maxTokens: 32_000,
            contextWindow: 262_144,
            supportsImages: false,
            supportsPromptCache: false,
        },
        pricing: flatPricing(2.4, 10),
    },
}

/** Default model ID for Moonshot provider */
export const moonshotDefaultModelId = "kimi-k3.1-pro"
