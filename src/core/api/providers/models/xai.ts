/**
 * xAI provider model definitions.
 *
 * Metadata authority: local catalog + remote `/v1/models` listing (`overlay-remote`).
 * Verified against official xAI documentation on 2026-12-25:
 * - https://docs.x.ai/developers/models
 * - https://docs.x.ai/developers/model-capabilities/text/reasoning
 * - https://docs.x.ai/developers/model-capabilities/text/multi-agent
 * - https://docs.x.ai/developers/rest-api-reference/inference/models
 * - https://docs.x.ai/developers/migration/may-15-retirement
 *
 * Earlier Grok 2 / Grok 3 / Grok 4 (0709, fast, 4.1 fast) and grok-code-fast-1 models
 * were retired on May 15, 2026. The `/v1/models` listing publishes `context_length`,
 * `capabilities.reasoning_effort`, `capabilities.default_reasoning_effort` and banded
 * token prices, while omitting output limits, tool/server-tool declarations and API
 * formats; this catalog supplies those facts and remote discovery overlays live changes.
 */
import type { ModelInfo } from "@shared/api"
import { ApiFormat, ServerTool, type ThinkingConfig } from "@shared/proto/dline/models/metadata"
import { band, bandedPricing } from "./pricing"

/** Default output limit documented by xAI when max_output_tokens / max_completion_tokens is unset. */
const XAI_DEFAULT_MAX_OUTPUT_TOKENS = 128_000

/** Prompt token threshold at which xAI's long-context rates apply. */
const XAI_LONG_CONTEXT_THRESHOLD = 200_000

/** Responses API is xAI's recommended protocol; Chat Completions remains selectable for compatibility. */
export const XAI_STANDARD_API_FORMATS: readonly ApiFormat[] = [ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT]

/** Flagship Grok 4.5+ reasoning models require reasoning and accept low / medium / high / xhigh (default high). */
const GROK_FLAGSHIP_THINKING: ThinkingConfig = {
    supported: true,
    mode: "effort",
    effortLevels: ["low", "medium", "high", "xhigh"],
    defaultEffort: "high",
    defaultEnabled: true,
    canDisable: false,
}

/** Grok 4.3 supports optional reasoning with effort "none" to disable thinking (default low). */
const GROK_4_3_THINKING: ThinkingConfig = {
    supported: true,
    mode: "effort",
    effortLevels: ["none", "low", "medium", "high", "xhigh"],
    defaultEffort: "low",
    defaultEnabled: true,
    canDisable: true,
}

/** Grok 4.20 Multi-Agent maps reasoning.effort to agent count (4 or 16) and cannot disable reasoning. */
const GROK_MULTI_AGENT_THINKING: ThinkingConfig = {
    supported: true,
    mode: "effort",
    effortLevels: ["low", "medium", "high", "xhigh"],
    defaultEffort: "low",
    defaultEnabled: true,
    canDisable: false,
}

function longContextPricing(
    input: number,
    output: number,
    cacheRead: number,
    longInput: number,
    longOutput: number,
    longCacheRead: number,
) {
    return bandedPricing([
        band(XAI_LONG_CONTEXT_THRESHOLD, input, output, undefined, cacheRead),
        band(undefined, longInput, longOutput, undefined, longCacheRead),
    ])
}

export const xaiModels: Record<string, ModelInfo> = {
    "grok-4.7": {
        id: "grok-4.7",
        name: "Grok 4.7",
        description: "xAI's flagship model for coding, agentic tasks, and knowledge work with 500K context.",
        apiFormats: [...XAI_STANDARD_API_FORMATS],
        capabilities: {
            contextWindow: 500_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: { ...GROK_FLAGSHIP_THINKING, effortLevels: [...GROK_FLAGSHIP_THINKING.effortLevels!] },
        },
        pricing: longContextPricing(2.0, 6.0, 0.5, 4.0, 12.0, 1.0),
    },
    "grok-4.6": {
        id: "grok-4.6",
        name: "Grok 4.6",
        description: "xAI's frontier model for coding, agentic tasks, and knowledge work with 500K context.",
        apiFormats: [...XAI_STANDARD_API_FORMATS],
        capabilities: {
            contextWindow: 500_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: { ...GROK_FLAGSHIP_THINKING, effortLevels: [...GROK_FLAGSHIP_THINKING.effortLevels!] },
        },
        pricing: longContextPricing(2.0, 6.0, 0.5, 4.0, 12.0, 1.0),
    },
    "grok-4.5": {
        id: "grok-4.5",
        name: "Grok 4.5",
        description: "xAI's coding model for agentic software engineering and workflow tasks with 500K context.",
        apiFormats: [...XAI_STANDARD_API_FORMATS],
        capabilities: {
            contextWindow: 500_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: { ...GROK_FLAGSHIP_THINKING, effortLevels: [...GROK_FLAGSHIP_THINKING.effortLevels!] },
        },
        pricing: longContextPricing(2.0, 6.0, 0.3, 4.0, 12.0, 0.6),
    },
    "grok-4.3": {
        id: "grok-4.3",
        name: "Grok 4.3",
        description: "Fast 1M-context Grok model with configurable reasoning that can be disabled.",
        apiFormats: [...XAI_STANDARD_API_FORMATS],
        capabilities: {
            contextWindow: 1_000_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: { ...GROK_4_3_THINKING, effortLevels: [...GROK_4_3_THINKING.effortLevels!] },
        },
        pricing: longContextPricing(1.25, 2.5, 0.2, 2.5, 5.0, 0.4),
    },
    "grok-4.20-0309-reasoning": {
        id: "grok-4.20-0309-reasoning",
        name: "Grok 4.20 Reasoning",
        description: "High-performance 1M-context reasoning model with agentic tool calling.",
        apiFormats: [...XAI_STANDARD_API_FORMATS],
        capabilities: {
            contextWindow: 1_000_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
        },
        pricing: longContextPricing(1.25, 2.5, 0.2, 2.5, 5.0, 0.4),
    },
    "grok-4.20-0309-non-reasoning": {
        id: "grok-4.20-0309-non-reasoning",
        name: "Grok 4.20 Non-Reasoning",
        description: "High-performance 1M-context direct-response model with agentic tool calling.",
        apiFormats: [...XAI_STANDARD_API_FORMATS],
        capabilities: {
            contextWindow: 1_000_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: true,
            supportsReasoning: false,
            tools: [ServerTool.WEB_SEARCH],
        },
        pricing: longContextPricing(1.25, 2.5, 0.2, 2.5, 5.0, 0.4),
    },
    "grok-4.20-multi-agent-0309": {
        id: "grok-4.20-multi-agent-0309",
        name: "Grok 4.20 Multi-Agent",
        description: "Multi-agent deep research model (Responses API only; client-side function calling unsupported).",
        apiFormats: [ApiFormat.OPENAI_RESPONSES],
        capabilities: {
            contextWindow: 1_000_000,
            maxTokens: XAI_DEFAULT_MAX_OUTPUT_TOKENS,
            supportsImages: true,
            supportsPromptCache: true,
            supportsTools: false,
            supportsReasoning: true,
            tools: [ServerTool.WEB_SEARCH],
            thinking: { ...GROK_MULTI_AGENT_THINKING, effortLevels: [...GROK_MULTI_AGENT_THINKING.effortLevels!] },
        },
        pricing: longContextPricing(1.25, 2.5, 0.2, 2.5, 5.0, 0.4),
    },
}

/** Default model ID for xAI provider */
export const xaiDefaultModelId = "grok-4.7"

/**
 * Subscription view of the xAI model catalog.
 *
 * Shares model identities, context windows, formats and thinking declarations
 * with {@link xaiModels} while omitting pay-as-you-go token USD pricing.
 */
export const xaiGrokModels: Record<string, ModelInfo> = Object.fromEntries(
    Object.entries(xaiModels).map(([id, model]) => {
        const { pricing: _pricing, ...subscriptionModel } = model
        return [id, subscriptionModel]
    }),
)

/** Default model ID for xAI Grok Subscription provider */
export const xaiGrokDefaultModelId = xaiDefaultModelId
