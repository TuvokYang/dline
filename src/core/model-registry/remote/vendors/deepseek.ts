/**
 * DeepSeek `GET /models`.
 *
 * The listing publishes per-model metadata alongside the id: `name`,
 * `context_window`, `max_output_tokens`, `input_modalities` and the thinking
 * `effort.supported_levels`/`default_level` levels. Those fields are read from
 * the response; the constants below are only the fallback for a payload that
 * omits them (an older endpoint or a gateway that relays ids only).
 *
 * DeepSeek publishes no prices in this endpoint, which keeps stored pricing
 * intact. Tool and reasoning support also stay undeclared by the response, so
 * this source keeps the seeded function-calling and effort-mode defaults
 * instead of leaving a discovered model less capable than a seeded one.
 * @see https://api-docs.deepseek.com/zh-cn/api/list-models/
 */
import type { ModelCapabilities, ThinkingConfig } from "@shared/providers/types"
import type { ProviderModelReconciliationMode } from "../../provider-model-reconciliation"
import { isRecord, ModelListingSource, readString, readSupportedFeature } from "../model-listing-source"
import type { ProviderRemoteContext } from "../model-source"

/** Documented platform defaults; used only when the listing omits the field. */
const DEEPSEEK_CONTEXT_WINDOW = 1_048_576
const DEEPSEEK_MAX_OUTPUT_TOKENS = 393_216

/** Effort levels DeepSeek documented before the listing published them per model. */
const DEEPSEEK_REASONING_EFFORT_OPTIONS = ["low", "high", "max"] as const

/** Declared thinking contract for a discovered DeepSeek model. */
const DEEPSEEK_THINKING: ThinkingConfig = Object.freeze({
    supported: true,
    mode: "effort",
    effortLevels: [...DEEPSEEK_REASONING_EFFORT_OPTIONS],
    defaultEnabled: true,
    canDisable: true,
    defaultEffort: "high",
})

/** `effort.supported_levels`: the levels the model accepts, as the vendor orders them. */
function readSupportedEfforts(raw: unknown): string[] {
    if (!isRecord(raw) || !isRecord(raw.effort) || !Array.isArray(raw.effort.supported_levels)) {
        return []
    }
    return raw.effort.supported_levels.filter((level): level is string => typeof level === "string" && level.length > 0)
}

/** `effort.default_level`, accepted only when it names one of the supported levels. */
function readDefaultEffort(raw: unknown, levels: readonly string[]): string | undefined {
    const candidate = isRecord(raw) && isRecord(raw.effort) ? readString(raw.effort, "default_level") : undefined
    return candidate && levels.includes(candidate) ? candidate : undefined
}

/** `input_modalities` lists text/image; absent means the payload does not state it. */
function readSupportsImages(raw: unknown): boolean | undefined {
    if (!isRecord(raw) || !Array.isArray(raw.input_modalities)) {
        return undefined
    }
    return raw.input_modalities.some((modality) => typeof modality === "string" && modality.toLowerCase().startsWith("image"))
}

export class DeepSeekModelSource extends ModelListingSource {
    readonly providerId = "deepseek"
    readonly providerName = "DeepSeek"
    override readonly requiresApiKey = true
    /** The listing carries no prices, so stored pricing must survive. */
    override readonly reconciliation: ProviderModelReconciliationMode = "overlay-remote"
    protected override readonly defaultBaseUrl = "https://api.deepseek.com"

    protected override readModelName(raw: unknown, modelId: string): string {
        return readString(raw, "name") ?? modelId
    }

    /**
     * DeepSeek documents the listing as `GET /models`, unlike the OpenAI-style
     * `/v1/models` the base class assumes. A base URL that already ends in a
     * version segment is left alone so the compatibility path keeps working.
     */
    protected override buildListingUrl(context: ProviderRemoteContext): string {
        const url = new URL(context.baseUrl || this.defaultBaseUrl)
        const pathName = url.pathname.replace(/\/+$/, "")
        url.pathname = /\/models$/i.test(pathName) ? pathName : `${pathName}/models`
        url.search = ""
        url.hash = ""
        return url.toString()
    }

    /**
     * Default native tool calling and thinking on for discovered DeepSeek models.
     *
     * Native tool calling needs `supportsTools === true` and thinking needs a
     * declared `mode`, so a bare `supportsReasoning` flag would enable neither.
     * A capability the listing states explicitly still wins over the default.
     */
    protected override readCapabilities(raw: unknown): ModelCapabilities {
        const claimedEfforts = readSupportedEfforts(raw)
        const listedDefaultEffort = readDefaultEffort(raw, claimedEfforts)
        const thinking: ThinkingConfig =
            claimedEfforts.length > 0
                ? {
                      supported: true,
                      mode: "effort",
                      defaultEnabled: true,
                      canDisable: true,
                      effortLevels: claimedEfforts,
                      ...(listedDefaultEffort ? { defaultEffort: listedDefaultEffort } : {}),
                  }
                : { ...DEEPSEEK_THINKING, effortLevels: [...DEEPSEEK_REASONING_EFFORT_OPTIONS] }
        return {
            contextWindow: this.readContextWindow(raw) ?? DEEPSEEK_CONTEXT_WINDOW,
            maxTokens: this.readMaxTokens(raw) ?? DEEPSEEK_MAX_OUTPUT_TOKENS,
            supportsTools: readSupportedFeature(raw, "tools") ?? true,
            supportsReasoning: readSupportedFeature(raw, "reasoning", "reasoning_effort") ?? true,
            supportsImages: readSupportsImages(raw),
            thinking,
        }
    }
}

export const deepSeekModelSource = new DeepSeekModelSource()
