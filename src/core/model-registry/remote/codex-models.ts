import type { ModelInfo } from "@shared/providers/types"
import type { OpenAiCodexCredentialContext } from "@/integrations/openai-codex/oauth"
import { type DiscoverProviderModelsOptions, discoverProviderModels } from "./model-refresh"

/** Account-owned presets use the listing cache, never the shared provider catalog. */
export function discoverCodexModels(
    profileId: string,
    credential: OpenAiCodexCredentialContext,
    options?: Pick<DiscoverProviderModelsOptions, "forceRefresh" | "signal">,
): Promise<Record<string, ModelInfo>> {
    return discoverProviderModels(
        "openai-codex",
        {
            profileId,
            ...(credential.accountId
                ? { vendorCredentials: { accountId: credential.accountId } }
                : { apiKey: credential.accessToken }),
        },
        { ...options, throwOnError: true },
    )
}
