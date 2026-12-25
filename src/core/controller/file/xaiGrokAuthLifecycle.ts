import type { ApiProfile } from "@shared/proto/dline/profile"
import { xaiGrokOAuthManager } from "@/integrations/xai-grok/oauth"

export interface XaiGrokAuthLifecycleDeps {
    clearCredentials(profileId: string): Promise<void>
    collectGarbage(profiles: readonly ApiProfile[]): Promise<unknown>
}

function defaultDeps(): XaiGrokAuthLifecycleDeps {
    return {
        clearCredentials: (profileId) => xaiGrokOAuthManager.clearCredentials(profileId),
        collectGarbage: (profiles) => xaiGrokOAuthManager.sessions.repository.collectGarbage(profiles),
    }
}

/** Reconcile Grok Subscription OAuth ownership after a Profile Catalog commit. */
export async function reconcileXaiGrokAuth(
    previous: readonly ApiProfile[],
    profiles: readonly ApiProfile[],
    deps: XaiGrokAuthLifecycleDeps = defaultDeps(),
): Promise<void> {
    const retainedProfileIds = new Set(profiles.filter((profile) => profile.provider === "xai-grok").map((profile) => profile.id))
    const removedProfileIds = previous
        .filter((profile) => profile.provider === "xai-grok" && !retainedProfileIds.has(profile.id))
        .map((profile) => profile.id)

    for (const profileId of removedProfileIds) {
        await deps.clearCredentials(profileId)
    }
    await deps.collectGarbage(profiles)
}
