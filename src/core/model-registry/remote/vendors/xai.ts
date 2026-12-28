/**
 * xAI `GET /v1/models`.
 *
 * Verified against https://docs.x.ai/developers/rest-api-reference/inference/models (2026-12-25):
 * the listing returns `id`, `aliases`, `context_length`, `capabilities.reasoning_effort`,
 * `capabilities.default_reasoning_effort`, and token prices in USD cents per 100M tokens
 * (`value / 10_000` = USD per 1M tokens) plus optional `long_context_threshold` and
 * `*_long_context` rates. It omits output limits, function-calling/server-tool flags and
 * API formats, so those fall back to the local catalog entry (or its closest declared
 * family member) while live listing values always override published facts.
 */
import { xaiDefaultModelId, xaiModels } from "@core/api/providers/models/xai"
import { ApiFormat, type ModelCapabilities, type ModelPricing, type ThinkingConfig } from "@shared/proto/dline/models/metadata"
import type { ModelInfo } from "@shared/providers/types"
import { band, bandedPricing, flatPricing } from "../../../api/providers/models/pricing"
import type { ProviderModelReconciliationMode } from "../../provider-model-reconciliation"
import {
    isRecord,
    ModelListingSource,
    readNonNegativeNumber,
    readPositiveNumber,
    readString,
    readSupportedFeature,
} from "../model-listing-source"

/** xAI reports token prices in USD cents per 100 million tokens (10_000 units = $1 / 1M tokens). */
const XAI_PRICE_UNITS_PER_USD_PER_MILLION = 10_000

/** Model id prefixes that belong to xAI's non-chat image, video or audio APIs. */
const XAI_NON_CHAT_PREFIXES = ["grok-imagine-", "grok-voice-", "grok-tts"]

function readXaiPricePerMillion(raw: unknown, key: string): number | undefined {
    const value = readNonNegativeNumber(raw, key)
    return value === undefined ? undefined : value / XAI_PRICE_UNITS_PER_USD_PER_MILLION
}

function readPositiveXaiPricePerMillion(raw: unknown, key: string): number | undefined {
    const value = readPositiveNumber(raw, key)
    return value === undefined ? undefined : value / XAI_PRICE_UNITS_PER_USD_PER_MILLION
}

function readStringArray(raw: unknown, ...path: string[]): string[] | undefined {
    let current: unknown = raw
    for (const segment of path) {
        if (!isRecord(current)) return undefined
        current = current[segment]
    }
    if (!Array.isArray(current)) return undefined
    return current.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
}

function readSupportsImages(raw: unknown): boolean | undefined {
    const inputModalities = readStringArray(raw, "input_modalities")
    if (inputModalities) {
        return inputModalities.some((modality) => modality.toLowerCase().startsWith("image"))
    }
    // Positive image token price explicitly proves vision input; 0 or absent does not deny it.
    if (readPositiveNumber(raw, "prompt_image_token_price") !== undefined) {
        return true
    }
    return undefined
}

function readReasoningEfforts(raw: unknown): { levels: string[]; defaultEffort?: string } | undefined {
    if (!isRecord(raw) || !isRecord(raw.capabilities)) return undefined
    const rawLevels = raw.capabilities.reasoning_effort
    if (!Array.isArray(rawLevels)) return undefined
    const levels = rawLevels
        .filter((level): level is string => typeof level === "string")
        .map((level) => level.trim().toLowerCase())
        .filter((level) => level.length > 0)
    const rawDefault = readString(raw.capabilities, "default_reasoning_effort")?.trim().toLowerCase()
    const defaultEffort = rawDefault && levels.includes(rawDefault) ? rawDefault : undefined
    return { levels, defaultEffort }
}

/** Find a declared catalog entry by exact id, listing alias, or longest family prefix. */
function findDeclaredModel(modelId: string, aliases: readonly string[] = []): ModelInfo | undefined {
    if (xaiModels[modelId]) return xaiModels[modelId]
    for (const alias of aliases) {
        if (xaiModels[alias]) return xaiModels[alias]
    }
    let best: ModelInfo | undefined
    for (const [declaredId, declared] of Object.entries(xaiModels)) {
        if (!modelId.startsWith(`${declaredId}-`)) continue
        if (!best || declaredId.length > best.id.length) best = declared
    }
    return best
}

export class XaiModelSource extends ModelListingSource {
    readonly providerId: string = "xai"
    readonly providerName: string = "xAI"
    override readonly requiresApiKey: boolean = true
    override readonly reconciliation: ProviderModelReconciliationMode = "overlay-remote"
    override readonly preferredDefaultModelId: string = xaiDefaultModelId
    protected override readonly defaultBaseUrl: string = "https://api.x.ai/v1"

    protected override isChatModel(raw: unknown): boolean {
        if (!super.isChatModel(raw)) return false
        const modelId = this.readModelId(raw)?.toLowerCase()
        if (!modelId) return false
        if (XAI_NON_CHAT_PREFIXES.some((prefix) => modelId.startsWith(prefix))) return false
        if (isRecord(raw)) {
            if (raw.image_price != null || Array.isArray(raw.pricing)) return false
            const outputModalities = readStringArray(raw, "output_modalities")
            if (outputModalities && !outputModalities.some((modality) => modality.toLowerCase() === "text")) {
                return false
            }
        }
        return true
    }

    protected override readModelName(raw: unknown, modelId: string): string {
        return readString(raw, "name") ?? this.readDeclaredSource(raw)?.name ?? modelId
    }

    protected override readPricing(raw: unknown): ModelPricing | undefined {
        const input = readXaiPricePerMillion(raw, "prompt_text_token_price")
        const output = readXaiPricePerMillion(raw, "completion_text_token_price")
        if (input === undefined || output === undefined) return undefined

        const cacheRead = readXaiPricePerMillion(raw, "cached_prompt_text_token_price")
        const threshold = readPositiveNumber(raw, "long_context_threshold")
        const longInput = readPositiveXaiPricePerMillion(raw, "prompt_text_token_price_long_context")
        const longOutput = readPositiveXaiPricePerMillion(raw, "completion_text_token_price_long_context")
        const longCacheRead = readPositiveXaiPricePerMillion(raw, "cached_prompt_text_token_price_long_context")

        if (threshold !== undefined && (longInput !== undefined || longOutput !== undefined || longCacheRead !== undefined)) {
            return bandedPricing(
                [
                    band(threshold, input, output, undefined, cacheRead),
                    band(undefined, longInput ?? input, longOutput ?? output, undefined, longCacheRead ?? cacheRead),
                ],
                "USD",
            )
        }
        return flatPricing(input, output, undefined, cacheRead, "USD")
    }

    protected override readCapabilities(raw: unknown): ModelCapabilities {
        const declared = this.readDeclaredSource(raw)?.capabilities
        const listed = super.readCapabilities(raw)
        const effortSpec = readReasoningEfforts(raw)
        const thinking = this.resolveThinking(effortSpec, declared?.thinking)
        const supportsReasoning =
            effortSpec !== undefined && effortSpec.levels.length > 0
                ? true
                : (listed.supportsReasoning ?? declared?.supportsReasoning)

        return {
            ...declared,
            contextWindow: listed.contextWindow ?? declared?.contextWindow,
            maxTokens: listed.maxTokens ?? declared?.maxTokens,
            supportsImages: readSupportsImages(raw) ?? declared?.supportsImages,
            supportsTools: listed.supportsTools ?? readSupportedFeature(raw, "tools") ?? declared?.supportsTools,
            supportsReasoning,
            thinking,
        }
    }

    protected override toModelInfo(raw: unknown, modelId: string): ModelInfo {
        const info = super.toModelInfo(raw, modelId)
        const declared = this.readDeclaredSource(raw)
        const apiFormats: ApiFormat[] | undefined = declared?.apiFormats ? [...declared.apiFormats] : undefined
        return apiFormats ? { ...info, apiFormats } : info
    }

    private resolveThinking(
        effortSpec: { levels: string[]; defaultEffort?: string } | undefined,
        declaredThinking: ThinkingConfig | undefined,
    ): ThinkingConfig | undefined {
        if (effortSpec === undefined) return declaredThinking
        if (effortSpec.levels.length === 0) return undefined
        const canDisable = effortSpec.levels.includes("none")
        const defaultEffort = effortSpec.defaultEffort
        const defaultEnabled = defaultEffort !== undefined ? defaultEffort !== "none" : !canDisable
        return {
            supported: true,
            mode: "effort",
            effortLevels: [...effortSpec.levels],
            defaultEnabled,
            canDisable,
            ...(defaultEffort ? { defaultEffort } : {}),
        }
    }

    private readDeclaredSource(raw: unknown): ModelInfo | undefined {
        const modelId = this.readModelId(raw)
        if (!modelId) return undefined
        const aliases = readStringArray(raw, "aliases") ?? []
        return findDeclaredModel(modelId, aliases)
    }
}

export const xAiModelSource = new XaiModelSource()
