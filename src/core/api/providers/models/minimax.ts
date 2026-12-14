/**
 * Minimax provider model definitions.
 * Extracted from api.ts minimaxModels (lines 4980-5062).
 */
import type { ModelInfo } from "@shared/api"
import type { ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { flatPricing } from "./pricing"

// M2.x thinking is always active; the Anthropic-compatible API has no budget control.
const M2_THINKING: ThinkingConfig = { supported: true, mode: "effort", effortLevels: [], defaultEnabled: true, canDisable: false }

// M4 exposes explicit effort levels, defaults to high, and cannot disable thinking.
const M4_THINKING: ThinkingConfig = {
    supported: true,
    mode: "effort",
    effortLevels: ["low", "medium", "high", "xhigh", "max"],
    defaultEffort: "high",
    defaultEnabled: true,
    canDisable: false,
}

export const minimaxModels: Record<string, ModelInfo> = {
    // M4 widened the context to 1M, raised the output ceiling to 262,144 and added
    // five selectable effort levels; the API rejects a request that disables thinking.
    "MiniMax-M4": {
        id: "MiniMax-M4",
        name: "MiniMax-M4",
        description: "Multimodal flagship with a 1M context window and selectable effort",
        capabilities: {
            supportsTools: true,
            supportsImages: true,
            maxTokens: 262_144,
            contextWindow: 1_000_000,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M4_THINKING },
        },
        pricing: flatPricing(0.8, 3.1, undefined, 0.05),
    },
    "MiniMax-M4-highspeed": {
        id: "MiniMax-M4-highspeed",
        name: "MiniMax-M4-highspeed",
        description: "High-speed version of M4 for low-latency scenarios",
        capabilities: {
            supportsTools: true,
            supportsImages: true,
            maxTokens: 262_144,
            contextWindow: 1_000_000,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M4_THINKING },
        },
        pricing: flatPricing(1.6, 6.2, undefined, 0.1),
    },
    "MiniMax-M2.7": {
        id: "MiniMax-M2.7",
        name: "MiniMax-M2.7",
        description: "Latest flagship model with enhanced reasoning and coding",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M2_THINKING },
        },
        pricing: flatPricing(0.3, 1.2, 0.375, 0.06),
    },
    "MiniMax-M2.7-highspeed": {
        id: "MiniMax-M2.7-highspeed",
        name: "MiniMax-M2.7-highspeed",
        description: "High-speed version of M2.7 for low-latency scenarios",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M2_THINKING },
        },
        pricing: flatPricing(0.6, 2.4, 0.375, 0.06),
    },
    "MiniMax-M2.5": {
        id: "MiniMax-M2.5",
        name: "MiniMax-M2.5",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M2_THINKING },
        },
        pricing: flatPricing(0.3, 1.2, 0.375, 0.03),
    },
    "MiniMax-M2.5-highspeed": {
        id: "MiniMax-M2.5-highspeed",
        name: "MiniMax-M2.5-highspeed",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M2_THINKING },
        },
        pricing: flatPricing(0.6, 2.4, 0.375, 0.03),
    },
    "MiniMax-M2.1": {
        id: "MiniMax-M2.1",
        name: "MiniMax-M2.1",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: true,
            supportsReasoning: true,
            thinking: { ...M2_THINKING },
        },
        pricing: flatPricing(0.3, 1.2, 0.375, 0.03),
    },
    "MiniMax-M2.1-lightning": {
        id: "MiniMax-M2.1-lightning",
        name: "MiniMax-M2.1-lightning",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: true,
        },
        pricing: flatPricing(0.6, 2.4, 0.375, 0.03),
    },
    "MiniMax-M2": {
        id: "MiniMax-M2",
        name: "MiniMax-M2",
        capabilities: {
            supportsTools: true,
            maxTokens: 128_000,
            contextWindow: 192_000,
            supportsImages: false,
            supportsPromptCache: false,
            supportsReasoning: true,
            thinking: { ...M2_THINKING },
        },
        pricing: flatPricing(0.3, 1.2, 0, 0),
    },
}

/** Default model ID for MiniMax provider */
export const minimaxDefaultModelId = "MiniMax-M4"
