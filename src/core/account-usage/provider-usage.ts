import { createHash } from "node:crypto"
import type { AccountUsage, ApiHandler } from "@core/api"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { OpenCodeMode } from "@shared/proto/dline/provider/opencode"
import type { UsageRefreshPolicy } from "./UsageSchedule"

export type UsageHandler = Pick<ApiHandler, "getAccountUsage" | "abort" | "supportsAccountUsagePolling">
export interface UsageTarget {
    readonly profile: ApiProfile
    readonly workspaceId: string
    readonly credentialRevision?: number
    readonly policy?: Partial<UsageRefreshPolicy>
    readonly buildHandler: () => UsageHandler
}

export type UsageReading =
    | { kind: "success"; usage: AccountUsage }
    | { kind: "unsupported" | "unavailable"; message?: string }
    | { kind: "failed"; message: string }

export function usageKey(target: UsageTarget): string {
    return JSON.stringify([target.workspaceId, target.profile.id])
}

/** Revisions invalidate a slot; they never create another instance for the same identity. */
export function usageRevision(target: UsageTarget): string {
    const { name: _displayName, ...configuration } = target.profile
    return createHash("sha256")
        .update(JSON.stringify([configuration, target.credentialRevision, target.policy]))
        .digest("hex")
}

const subscriptions = new Set([
    OpenCodeMode.OPEN_CODE_MODE_GO,
    OpenCodeMode.OPEN_CODE_MODE_GO_PLUS,
    OpenCodeMode.OPEN_CODE_MODE_GO_TEAMS,
])

export function usagePolicy({ profile, policy }: UsageTarget): Partial<UsageRefreshPolicy> {
    if (profile.enabled === false) return { mode: "disabled" }
    switch (profile.provider) {
        case "claude-code":
            return { ...policy, mode: policy?.mode === "disabled" ? "disabled" : "manual" }
        case "opencode":
            if (!subscriptions.has(profile.opencode?.mode ?? OpenCodeMode.OPEN_CODE_MODE_UNSPECIFIED)) return { mode: "disabled" }
            return policy ?? {}
        case "antigravity":
        case "deepseek":
        case "moonshot":
        case "openai-codex":
        case "xai-grok":
            return policy ?? {}
        default:
            return { mode: "disabled" }
    }
}

function failureReason(error: unknown): string {
    const message = error instanceof Error ? error.message : "Usage read failed"
    const safe = message
        .replace(/\b(Bearer|Basic)\s+\S+/gi, "$1 [redacted]")
        .replace(/\b(sk|pk|ghp|glpat)-[A-Za-z0-9_-]{8,}/gi, "[redacted]")
        .replace(/\b([\w-]*(?:token|key|secret|password|authorization))["']?\s*[:=]\s*["']?[^\s&,]+/gi, "$1=[redacted]")
        .replace(/https?:\/\/\S+/gi, "[url]")
        .replace(/\s+/g, " ")
        .trim()
    return safe.slice(0, 200) || "Usage read failed"
}

/** Own exactly one provider read. Never start an authentication or billing operation here. */
export async function readUsage(target: UsageTarget, signal: AbortSignal): Promise<UsageReading> {
    const { profile } = target
    if (["opencode", "deepseek", "moonshot"].includes(profile.provider) && !profile.apiKey?.trim()) {
        return { kind: "unavailable" }
    }
    let handler: UsageHandler | undefined
    const release = () => {
        const current = handler
        handler = undefined
        current?.abort?.()
    }
    try {
        signal.throwIfAborted()
        handler = target.buildHandler()
        if (!handler.getAccountUsage) return { kind: "unsupported" }
        signal.addEventListener("abort", release, { once: true })
        const value = await handler.getAccountUsage()
        if (!value) {
            if (["openai-codex", "xai-grok", "moonshot"].includes(profile.provider)) return { kind: "unavailable" }
            return { kind: "failed", message: "Provider returned no usage reading" }
        }
        const unavailable = value.isAvailable === false && value.remainingBalance === undefined && !value.quotas?.length
        if (value.lastError) {
            return { kind: unavailable ? "unavailable" : "failed", message: failureReason(new Error(value.lastError)) }
        }
        if (unavailable) return { kind: "unavailable" }
        if (value.remainingBalance !== undefined && !Number.isFinite(value.remainingBalance)) {
            return { kind: "failed", message: "Invalid account balance" }
        }
        return { kind: "success", usage: decorateProviderAccountUsage(profile, value) }
    } catch (error) {
        return { kind: "failed", message: failureReason(error) }
    } finally {
        signal.removeEventListener("abort", release)
        release()
    }
}

/**
 * Attach the Profile identity and read time owned by the service boundary.
 *
 * The timestamp is stamped here because every read passes through this
 * function, and a snapshot that is held until the user refreshes it has to be
 * able to state its own age. A provider that reports its own retrieval time
 * keeps it.
 */
export function decorateProviderAccountUsage(profile: ApiProfile, usage: AccountUsage): AccountUsage
export function decorateProviderAccountUsage(profile: ApiProfile, usage: AccountUsage | undefined): AccountUsage | undefined
export function decorateProviderAccountUsage(profile: ApiProfile, usage: AccountUsage | undefined): AccountUsage | undefined {
    if (!usage) return undefined
    return {
        ...usage,
        profileId: profile.id,
        providerId: profile.provider,
        retrievedAt: usage.retrievedAt ?? new Date().toISOString(),
    }
}
