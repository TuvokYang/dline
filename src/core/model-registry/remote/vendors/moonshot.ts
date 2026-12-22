/**
 * Moonshot / Kimi `GET /v1/models`.
 *
 * Verified against https://platform.kimi.com/docs/api/list-models (2026-12-22):
 * the listing returns `id`, `context_length`, `supports_image_in`,
 * `supports_video_in` and `supports_reasoning`. It omits the output limit,
 * tool/cache flags, thinking levels and prices, so a missing capability falls
 * back to this provider's catalog declaration for the same model (or its
 * closest declared family member) and never to a guessed boolean.
 * `supports_video_in` has no consumer in Dline and is ignored.
 */
import { moonshotModels } from "@core/api/providers/models/moonshot"
import type { ModelCapabilities, ModelInfo } from "@shared/providers/types"
import type { ProviderModelReconciliationMode } from "../../provider-model-reconciliation"
import { isRecord, joinListingPath, ModelListingSource, readString } from "../model-listing-source"
import type { ProviderRemoteContext } from "../model-source"

const MOONSHOT_DEFAULT_BASE_URL = "https://api.moonshot.ai/v1"
const MOONSHOT_MAINLAND_BASE_URL = "https://api.moonshot.cn/v1"

/** The mainland host selected by the Profile's region option, never by a base URL. */
const MOONSHOT_CATALOG_BASE_URLS: Readonly<Record<string, string>> = {
    "moonshot-cn": MOONSHOT_MAINLAND_BASE_URL,
}

function readBoolean(raw: unknown, key: string): boolean | undefined {
    if (!isRecord(raw)) return undefined
    const value = raw[key]
    return typeof value === "boolean" ? value : undefined
}

/** Find the declaration a discovered id descends from; a suffix follows the vendor's family naming. */
function findAncestor(modelId: string): ModelInfo | undefined {
    let best: ModelInfo | undefined
    for (const [declaredId, declared] of Object.entries(moonshotModels)) {
        if (declaredId === modelId || !modelId.startsWith(`${declaredId}-`)) continue
        if (!best || declaredId.length > best.id.length) best = declared
    }
    return best
}

export class MoonshotModelSource extends ModelListingSource {
    readonly providerId = "moonshot"
    readonly providerName = "Moonshot"
    override readonly reconciliation: ProviderModelReconciliationMode = "overlay-remote"
    protected override readonly defaultBaseUrl = MOONSHOT_DEFAULT_BASE_URL

    protected override buildListingUrl(context: ProviderRemoteContext): string {
        const regionalDefault = context.catalogKey ? MOONSHOT_CATALOG_BASE_URLS[context.catalogKey] : undefined
        return joinListingPath(context.baseUrl || regionalDefault || this.defaultBaseUrl)
    }

    protected override readModelName(raw: unknown, modelId: string): string {
        return readString(raw, "name") ?? this.readDeclaredSource(raw)?.name ?? modelId
    }

    protected override readCapabilities(raw: unknown): ModelCapabilities {
        const declared = this.readDeclaredSource(raw)?.capabilities
        const listed = super.readCapabilities(raw)
        return {
            ...declared,
            contextWindow: listed.contextWindow ?? declared?.contextWindow,
            maxTokens: listed.maxTokens ?? declared?.maxTokens,
            supportsTools: listed.supportsTools ?? declared?.supportsTools,
            supportsReasoning: readBoolean(raw, "supports_reasoning") ?? listed.supportsReasoning ?? declared?.supportsReasoning,
            supportsImages: readBoolean(raw, "supports_image_in") ?? declared?.supportsImages,
        }
    }

    /** The model's own declaration when the catalog has one, else its family's. */
    private readDeclaredSource(raw: unknown): ModelInfo | undefined {
        const modelId = this.readModelId(raw)
        if (!modelId) return undefined
        return moonshotModels[modelId] ?? findAncestor(modelId)
    }
}

export const moonshotModelSource = new MoonshotModelSource()
