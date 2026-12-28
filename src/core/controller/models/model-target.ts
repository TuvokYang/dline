import type { ProviderRemoteContext } from "@core/model-registry/remote/model-source"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { openAiCodexOAuthManager } from "@/integrations/openai-codex/oauth"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"
import { readApiProfilesFresh } from "../file/getApiProfiles"

/** Never substitute a similarly named Profile or the provider's first available key. */
export async function modelTarget(profileId: string): Promise<ApiProfile> {
    if (!profileId?.trim()) throw new Error("A Profile ID is required")
    const matches = (await readApiProfilesFresh()).filter((candidate) => candidate.id === profileId)
    if (matches.length !== 1 || !matches[0].provider) throw new Error("The requested model Profile is unavailable")
    return matches[0]
}

/** Account identity can be read locally. Obtaining a usable bearer token here could start an OAuth refresh. */
export async function modelConnection(profile: ApiProfile): Promise<ProviderRemoteContext | undefined> {
    const profileId = profile.id
    if (profile.provider === "openai-codex" || profile.provider === "xai-grok") {
        const manager = profile.provider === "openai-codex" ? openAiCodexOAuthManager : xaiGrokOAuthManager
        const account = await manager.getAccountIdentity(profileId)
        if (!account?.accountId) return undefined
        return { profileId, vendorCredentials: { accountId: account.accountId } }
    }
    return { profileId, baseUrl: profile.baseUrl || undefined, apiKey: profile.apiKey || undefined }
}
