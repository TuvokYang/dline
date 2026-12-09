import type {
    AccountUsageData,
    AccountUsageLocalData,
    AccountUsageQuotaData,
    AccountUsageResetCreditData,
} from "@shared/ExtensionMessage"
import type {
    AccountUsage as ProtoAccountUsage,
    AccountUsageLocal as ProtoAccountUsageLocal,
    AccountUsageResetCredit as ProtoAccountUsageResetCredit,
    UsageQuota as ProtoUsageQuota,
} from "@shared/proto/dline/state"

/**
 * Convert a single proto UsageQuota to shared AccountUsageQuotaData.
 */
function protoToQuota(proto?: ProtoUsageQuota): AccountUsageQuotaData | undefined {
    if (!proto) {
        return undefined
    }
    return {
        type: proto.type,
        label: proto.label,
        used: proto.used,
        limit: proto.limit,
        windowSeconds: proto.windowSeconds ?? undefined,
        resetAt: proto.resetAt ?? undefined,
        resetLabel: proto.resetLabel ?? undefined,
        shortLabel: proto.shortLabel || undefined,
    }
}

/**
 * Convert shared AccountUsageQuotaData to proto UsageQuota.
 */
function quotaToProto(data?: AccountUsageQuotaData): ProtoUsageQuota | undefined {
    if (!data) {
        return undefined
    }
    return {
        type: data.type,
        label: data.label,
        used: data.used,
        limit: data.limit,
        windowSeconds: data.windowSeconds,
        resetAt: data.resetAt,
        resetLabel: data.resetLabel,
        shortLabel: data.shortLabel,
    }
}

function protoToResetCredit(proto?: ProtoAccountUsageResetCredit): AccountUsageResetCreditData | undefined {
    if (!proto?.id) return undefined
    return {
        id: proto.id,
        grantedAt: proto.grantedAt ?? undefined,
        expiresAt: proto.expiresAt ?? undefined,
    }
}

function resetCreditToProto(data?: AccountUsageResetCreditData): ProtoAccountUsageResetCredit | undefined {
    if (!data?.id) return undefined
    return {
        id: data.id,
        grantedAt: data.grantedAt,
        expiresAt: data.expiresAt,
    }
}

/**
 * Convert proto AccountUsage to shared AccountUsageData.
 * Returns undefined when proto is undefined (not fetched yet).
 */
export function protoToAccountUsage(proto?: ProtoAccountUsage): AccountUsageData | undefined {
    if (!proto) {
        return undefined
    }
    return {
        profileId: proto.profileId ?? undefined,
        providerId: proto.providerId ?? undefined,
        currency: proto.currency,
        remainingBalance: proto.remainingBalance ?? undefined,
        toppedUpBalance: proto.toppedUpBalance ?? undefined,
        grantedBalance: proto.grantedBalance ?? undefined,
        planType: proto.planType ?? undefined,
        allowed: proto.allowed ?? undefined,
        limitReached: proto.limitReached ?? undefined,
        quotas: proto.quotas?.map(protoToQuota).filter(Boolean) as AccountUsageQuotaData[] | undefined,
        ...decodeResetCreditSupport(proto),
        // The snapshot is held until refreshed, so its read time must survive
        // the transport or every surface loses the "Updated … ago" line.
        retrievedAt: proto.retrievedAt || undefined,
        isAvailable: proto.isAvailable ?? undefined,
        dailyInputTokens: proto.dailyInputTokens ?? undefined,
        dailyOutputTokens: proto.dailyOutputTokens ?? undefined,
        dailyCacheHitTokens: proto.dailyCacheHitTokens ?? undefined,
        dailyCacheMissTokens: proto.dailyCacheMissTokens ?? undefined,
        local: protoToLocalUsage(proto.local),
        // A failed read is carried with the snapshot it did not replace.
        lastError: proto.lastError || undefined,
        lastAttemptAt: proto.lastAttemptAt || undefined,
    }
}

/**
 * Decode locally measured usage, keeping "absent" distinct from "measured zero".
 *
 * `usageReported` already carries the difference for the token counts, and the optional
 * fields stay undefined when the transport never carried them, so a surface can say
 * "not reported" instead of drawing a zero.
 */
function protoToLocalUsage(proto?: ProtoAccountUsageLocal): AccountUsageLocalData | undefined {
    if (!proto) return undefined
    return {
        inputTokens: proto.inputTokens,
        outputTokens: proto.outputTokens,
        thoughtsTokens: proto.thoughtsTokens ?? undefined,
        cacheWriteTokens: proto.cacheWriteTokens ?? undefined,
        cacheReadTokens: proto.cacheReadTokens ?? undefined,
        cacheHitTokens: proto.cacheHitTokens ?? undefined,
        cacheMissTokens: proto.cacheMissTokens ?? undefined,
        usageReported: proto.usageReported,
        legacyInputTokens: proto.legacyInputTokens ?? undefined,
        legacyPartial: proto.legacyPartial || undefined,
        degraded: proto.degraded || undefined,
        retrievedAt: proto.retrievedAt || undefined,
    }
}

function localUsageToProto(data?: AccountUsageLocalData): ProtoAccountUsageLocal | undefined {
    if (!data) return undefined
    return {
        inputTokens: data.inputTokens,
        outputTokens: data.outputTokens,
        thoughtsTokens: data.thoughtsTokens,
        cacheWriteTokens: data.cacheWriteTokens,
        cacheReadTokens: data.cacheReadTokens,
        cacheHitTokens: data.cacheHitTokens,
        cacheMissTokens: data.cacheMissTokens,
        usageReported: data.usageReported,
        legacyInputTokens: data.legacyInputTokens,
        legacyPartial: data.legacyPartial ?? false,
        degraded: data.degraded ?? false,
        retrievedAt: data.retrievedAt,
    }
}

/**
 * Restore reset-credit presence, which Proto3 scalars and repeated fields drop.
 *
 * A repeated field always decodes to `[]` and an `int32` always decodes to `0`,
 * so a provider that never reports reset credits is indistinguishable from one
 * that reports zero of them. Consumers use `undefined` to mean "this provider
 * has no reset-credit capability" and hide the section entirely, so collapsing
 * the empty encoding back to `undefined` keeps that distinction intact.
 *
 * A provider that genuinely supports reset credits but currently has none still
 * sends a positive count or a non-empty list at least once, and an explicit zero
 * alongside a known credit list stays visible through the list itself.
 */
function decodeResetCreditSupport(proto: ProtoAccountUsage): {
    resetCredits?: AccountUsageResetCreditData[]
    resetCreditsAvailableCount?: number
} {
    const credits = proto.resetCredits?.map(protoToResetCredit).filter(Boolean) as AccountUsageResetCreditData[] | undefined
    const count = proto.resetCreditsAvailableCount
    if (!credits?.length && !count) return {}
    return { resetCredits: credits, resetCreditsAvailableCount: count }
}

/**
 * Convert proto AccountUsage to shared AccountUsageData.
 * Returns undefined when proto is undefined (not fetched yet).
 */
export function accountUsageToProto(data?: AccountUsageData): ProtoAccountUsage | undefined {
    if (!data) {
        return undefined
    }
    return {
        profileId: data.profileId,
        providerId: data.providerId,
        currency: data.currency,
        remainingBalance: data.remainingBalance,
        toppedUpBalance: data.toppedUpBalance,
        grantedBalance: data.grantedBalance,
        planType: data.planType,
        allowed: data.allowed,
        limitReached: data.limitReached,
        quotas: (data.quotas?.map(quotaToProto).filter(Boolean) as ProtoUsageQuota[] | undefined) ?? [],
        resetCredits:
            (data.resetCredits?.map(resetCreditToProto).filter(Boolean) as ProtoAccountUsageResetCredit[] | undefined) ?? [],
        resetCreditsAvailableCount: data.resetCreditsAvailableCount,
        retrievedAt: data.retrievedAt,
        isAvailable: data.isAvailable,
        dailyInputTokens: data.dailyInputTokens,
        dailyOutputTokens: data.dailyOutputTokens,
        dailyCacheHitTokens: data.dailyCacheHitTokens,
        dailyCacheMissTokens: data.dailyCacheMissTokens,
        local: localUsageToProto(data.local),
        lastError: data.lastError,
        lastAttemptAt: data.lastAttemptAt,
    }
}
