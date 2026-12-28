import type { ApiProfile } from "@shared/proto/dline/profile"

type MoonshotProfile = Pick<ApiProfile, "baseUrl" | "moonshot">

const mainland = "https://api.moonshot.cn"
const international = "https://api.moonshot.ai"

/** Inference accepts custom gateways; an explicit base URL takes precedence over the region selector. */
export function moonshotBaseUrl(profile: MoonshotProfile): string {
    const origin = profile.moonshot?.moonshotApiLine === "china" ? mainland : international
    return profile.baseUrl || `${origin}/v1`
}

/** Only query billing on the official endpoint this Profile already targets. Never try the other region. */
export function moonshotBilling(profile: MoonshotProfile) {
    const origin = moonshotBaseUrl(profile)
        .replace(/\/+$/, "")
        .replace(/\/(?:v1|anthropic)$/, "")
    if (origin !== mainland && origin !== international) return undefined
    return { url: `${origin}/v1/users/me/balance`, currency: origin === mainland ? "CNY" : "USD" }
}
