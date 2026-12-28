import { askSageDefaultURL } from "@core/api/providers/models/asksage"
import { isRecord, ModelListingSource } from "../model-listing-source"
import type { ProviderRemoteContext } from "../model-source"

/** AskSage lists names anonymously at the configured endpoint; the local catalog owns metadata. */
class AskSageModelSource extends ModelListingSource {
    readonly providerId = "asksage"
    readonly providerName = "AskSage"
    override readonly requiresApiKey = false
    override readonly reconciliation = "fill-missing"
    protected override readonly defaultBaseUrl = askSageDefaultURL

    protected override buildListingUrl(context: ProviderRemoteContext): string {
        return `${(context.baseUrl || this.defaultBaseUrl).replace(/\/+$/, "")}/get-models`
    }

    protected override buildHeaders(): Record<string, string> {
        return {}
    }

    protected override readPageEntries(payload: unknown): unknown[] {
        if (!isRecord(payload) || !Array.isArray(payload.response)) throw new Error("Invalid AskSage model listing")
        return payload.response.filter((id) => typeof id === "string" && id.length > 0).map((id) => ({ id }))
    }
}

export const askSageModelSource = new AskSageModelSource()
