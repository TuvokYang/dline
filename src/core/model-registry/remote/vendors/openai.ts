/**
 * OpenAI-compatible gateways.
 *
 * The endpoint is whatever the user typed, so the base class URL joining does
 * the real work here. Gateways rarely publish anything beyond model ids, which
 * is why discovery for this provider mainly feeds the settings dropdown.
 */

import { isOpenAIImageModelId } from "@shared/image-generation"
import type { ProviderModelReconciliationMode } from "../../provider-model-reconciliation"
import { isRecord, ModelListingSource } from "../model-listing-source"

export class OpenAiModelSource extends ModelListingSource {
    readonly providerId = "openai"
    readonly providerName = "OpenAI Compatible"
    /** Some self-hosted gateways list models without authentication. */
    override readonly requiresApiKey = false
    /** The listing supplements the curated OpenAI catalog and user-defined models. */
    override readonly reconciliation: ProviderModelReconciliationMode = "overlay-remote"
    protected override readonly defaultBaseUrl = "https://api.openai.com/v1"

    protected override readCapabilities(raw: unknown) {
        const capabilities = super.readCapabilities(raw)
        // Compatible gateways can list only the features they advertise. An omitted
        // name in a list is not an explicit denial; preserve boolean declarations.
        const features = isRecord(raw) ? (raw.supported_features ?? raw.supportedFeatures) : undefined
        if (!Array.isArray(features)) return capabilities
        return {
            ...capabilities,
            supportsTools: capabilities.supportsTools || undefined,
            supportsReasoning: capabilities.supportsReasoning || undefined,
        }
    }

    protected override isChatModel(raw: unknown): boolean {
        const modelId = this.readModelId(raw)
        return modelId !== undefined && !isOpenAIImageModelId(modelId) && super.isChatModel(raw)
    }
}

export const openAiModelSource = new OpenAiModelSource()
