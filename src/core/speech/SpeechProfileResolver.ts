import type { ApiProfile } from "@shared/proto/dline/profile"
import { SpeechError } from "./contracts"
import type { SpeechProviderRegistry } from "./SpeechProviderRegistry"

export interface ResolvedSpeechProfile {
    readonly profile: ApiProfile
    readonly profileId: string
    readonly profileName: string
    readonly providerId: string
    readonly apiKey: string
    readonly baseUrl?: string
}

/** Resolve an enabled Profile marked with the `speech` purpose whose provider has a speech handler. */
export class SpeechProfileResolver {
    constructor(private readonly registry: SpeechProviderRegistry) {}

    isUsable(profile: ApiProfile): boolean {
        return profile.enabled !== false && profile.usedFor.includes("speech") && this.registry.has(profile.provider)
    }

    listAvailable(profiles: readonly ApiProfile[]): ApiProfile[] {
        return profiles.filter((profile) => this.isUsable(profile))
    }

    resolveAvailable(profiles: readonly ApiProfile[], preferredProfileId?: string): ResolvedSpeechProfile | undefined {
        const available = this.listAvailable(profiles)
        if (available.length === 0) return undefined
        const selected =
            (preferredProfileId ? available.find((profile) => profile.id === preferredProfileId) : undefined) ?? available[0]
        return {
            profile: selected,
            profileId: selected.id,
            profileName: selected.name,
            providerId: selected.provider,
            apiKey: selected.apiKey ?? "",
            ...(selected.baseUrl === undefined ? {} : { baseUrl: selected.baseUrl }),
        }
    }

    resolve(profiles: readonly ApiProfile[], preferredProfileId?: string): ResolvedSpeechProfile {
        const resolved = this.resolveAvailable(profiles, preferredProfileId)
        if (resolved) return resolved
        throw new SpeechError({
            code: "profile_unavailable",
            message: "No enabled API Profile with the speech purpose and a registered speech provider is available.",
            retryable: false,
        })
    }
}
