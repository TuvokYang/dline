import path from "node:path"

const PROFILE_AUTH_FILE_PATTERN = /^xai_grok_oauth_(?:[A-Za-z0-9._~-]|%[A-F0-9]{2})+\.json$/

function requireProfileId(profileId: string): string {
    if (typeof profileId !== "string" || profileId.length === 0) {
        throw new Error("Grok Subscription OAuth credential requires a non-empty profile ID.")
    }
    return profileId
}

/**
 * Escape a Profile ID into a deterministic, traversal-safe file-name suffix.
 *
 * `encodeURIComponent` leaves a few sub-delimiters unescaped, so they are
 * percent-encoded explicitly to keep the produced name inside the pattern the
 * garbage collector matches.
 */
function encodeProfileId(profileId: string): string {
    return encodeURIComponent(requireProfileId(profileId)).replace(
        /[!'()*]/g,
        (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
    )
}

export function getXaiGrokAuthFileName(profileId: string): string {
    return `xai_grok_oauth_${encodeProfileId(profileId)}.json`
}

export function getXaiGrokAuthPath(secretsDir: string, profileId: string): string {
    return path.join(path.resolve(secretsDir), getXaiGrokAuthFileName(profileId))
}

export function isXaiGrokAuthFileName(fileName: string): boolean {
    return PROFILE_AUTH_FILE_PATTERN.test(fileName)
}
