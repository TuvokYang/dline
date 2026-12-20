/**
 * Vercel AI Gateway `GET /v1/models`.
 *
 * Declared fields are authoritative and overlay the stored model metadata.
 * Reasoning tags declare coarse support only; absent mode, effort and budget
 * metadata is not a declaration and must not erase existing fields.
 */
import { flatMeteredPricing } from "@shared/providers/pricing-shape"
import type { ModelCapabilities, ModelInfo, ModelPricing } from "@shared/providers/types"
import type { ProviderModelReconciliationMode } from "../../provider-model-reconciliation"
import { isRecord, ModelListingSource, readPerMillionPrice, readPositiveNumber, readString } from "../model-listing-source"
import type { ProviderRemoteContext } from "../model-source"

function readTags(raw: unknown): string[] {
    if (!isRecord(raw) || !Array.isArray(raw.tags)) {
        return []
    }
    return raw.tags.filter((value): value is string => typeof value === "string")
}

export class VercelAiGatewayModelSource extends ModelListingSource {
    readonly providerId = "vercel-ai-gateway"
    readonly providerName = "Vercel AI Gateway"
    /** The gateway lists its catalog publicly. */
    override readonly requiresApiKey = false
    readonly publicCatalog = true
    override readonly reconciliation: ProviderModelReconciliationMode = "overlay-remote"
    protected override readonly defaultBaseUrl = "https://ai-gateway.vercel.sh/v1"

    /** `include_mappings` makes the gateway report the upstream model ids. */
    protected override buildListingUrl(context: ProviderRemoteContext): string {
        return `${super.buildListingUrl(context)}?include_mappings=true`
    }

    protected override isChatModel(raw: unknown): boolean {
        if (!isRecord(raw) || raw.type === "embedding") {
            return false
        }
        return typeof raw.id === "string" && raw.id.length > 0
    }

    protected override toModelInfo(raw: unknown, modelId: string): ModelInfo {
        return { ...super.toModelInfo(raw, modelId), name: readString(raw, "name") }
    }

    protected override readDescription(raw: unknown): string | undefined {
        return readString(raw, "description")
    }

    protected override readContextWindow(raw: unknown): number | undefined {
        return readPositiveNumber(raw, "context_window")
    }

    protected override readMaxTokens(raw: unknown): number | undefined {
        return readPositiveNumber(raw, "max_tokens")
    }

    protected override readCapabilities(raw: unknown): ModelCapabilities {
        const supportsReasoning = isRecord(raw) && Array.isArray(raw.tags) ? readTags(raw).includes("reasoning") : undefined

        return {
            maxTokens: this.readMaxTokens(raw),
            contextWindow: this.readContextWindow(raw),
            // The gateway does not declare image support. Preserve the stored capability.
            // A published cache rate is a price, not a capability flag, so the
            // capability stays unresolved here; `readPricing` still reads every rate.
            supportsReasoning,
        }
    }

    protected override readPricing(raw: unknown): ModelPricing | undefined {
        const input = readPerMillionPrice(raw, "pricing.input")
        const output = readPerMillionPrice(raw, "pricing.output")
        const cacheWrite = readPerMillionPrice(raw, "pricing.input_cache_write")
        const cacheRead = readPerMillionPrice(raw, "pricing.input_cache_read")
        if ([input, output, cacheWrite, cacheRead].every((rate) => rate === undefined)) return undefined
        return flatMeteredPricing(input, output, cacheWrite, cacheRead)
    }
}

export const vercelAiGatewayModelSource = new VercelAiGatewayModelSource()
