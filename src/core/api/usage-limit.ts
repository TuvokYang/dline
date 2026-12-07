import type { AccountUsageData, AccountUsageQuotaData } from "@shared/ExtensionMessage"

/**
 * A quota window an account has used up, as the Provider itself states it.
 *
 * The window identity is Provider-owned: `5hour` and `weekly` are shared by the
 * subscription Providers, and any other value is reported verbatim.
 */
export interface UsageLimitExhaustion {
    /** Provider window identity, such as `5hour`, `weekly` or `monthly`. */
    readonly quotaType: string
    /** Display label owned by the Provider, such as `Antigravity 5h`. */
    readonly label: string
    /** When the exhausted window resets, as ISO 8601. */
    readonly resetAt?: string
    /** Window length; lets a 5-hour window qualify even without a reset time. */
    readonly windowSeconds?: number
    /** Sanitized Provider text, shown verbatim to the user. */
    readonly message: string
}

/**
 * A quota is worth holding only while its reset is inside this horizon.
 *
 * A 5-hour window always qualifies. A weekly or monthly window qualifies only
 * near its reset; a longer wait keeps the task running without a useful end.
 */
export const USAGE_LIMIT_HOLD_MS = 5 * 60 * 60 * 1000

/** Recheck cadence while a held quota has not reset yet. */
export const USAGE_LIMIT_RECHECK_MS = 15 * 60 * 1000

/**
 * Clock, rounding and subprocess allowance when comparing one reset reading
 * against another. The two observations are taken at different moments, so
 * their difference can be at most one query interval.
 */
export const USAGE_LIMIT_SLACK_MS = 60 * 1000

/** Hard stop after the reset was probed once and the account is still limited. */
export const MAX_USAGE_LIMIT_CHECKS = 21

/** When a held quota is probed again, and the reset it is waiting for. */
export interface UsageLimitWait {
    readonly resetAtMs?: number
    readonly nextCheckAtMs: number
}

/** What one turn already spent on a held quota. Mutated by the planning functions. */
export interface UsageLimitWaitState {
    checks: number
    /** The reset time has been reached, so the ordinary retry path owns the request. */
    pastReset: boolean
    /** The ordinary retry sequence granted right after the reset was spent. */
    resetRearmed: boolean
    /** The final ordinary retry granted 15 minutes after that sequence failed. */
    finalRearmed: boolean
}

/** A Provider refused the request because an account quota window is exhausted. */
export class UsageLimitError extends Error {
    constructor(readonly limit: UsageLimitExhaustion) {
        super(limit.message)
        this.name = "UsageLimitError"
    }
}

/** Whether a value carries the fields a usage-limit card needs. */
export function isUsageLimitExhaustion(value: unknown): value is UsageLimitExhaustion {
    if (!value || typeof value !== "object") return false
    const record = value as Record<string, unknown>
    return typeof record.quotaType === "string" && typeof record.label === "string" && typeof record.message === "string"
}

/**
 * Quotas a usage snapshot reports at or over their limit.
 *
 * A reading without a positive limit is unreadable, not exhausted, so it is
 * skipped rather than treated as full.
 */
export function exhaustedQuotas(usage: AccountUsageData | undefined): AccountUsageQuotaData[] {
    if (!usage) return []
    return (usage.quotas ?? []).filter(
        (quota) => Number.isFinite(quota.used) && Number.isFinite(quota.limit) && quota.limit > 0 && quota.used >= quota.limit,
    )
}

/** Describe one exhausted quota in the shared shape a Provider hands upward. */
export function usageLimitFromQuota(quota: AccountUsageQuotaData, message: string): UsageLimitExhaustion {
    return {
        quotaType: quota.type,
        label: quota.label,
        ...(quota.resetAt ? { resetAt: quota.resetAt } : {}),
        ...(quota.windowSeconds !== undefined ? { windowSeconds: quota.windowSeconds } : {}),
        message,
    }
}

/**
 * The exhausted window that blocks the request soonest.
 *
 * A held window wins over one that only the ordinary failure path can report,
 * because the user sees the reset they can actually wait for. Without a held
 * window the first exhausted one is still the failure to describe.
 */
export function blockingUsageQuota(usage: AccountUsageData | undefined, now: number): AccountUsageQuotaData | undefined {
    const candidates = exhaustedQuotas(usage)
    if (candidates.length === 0) return undefined
    const held = candidates
        .map((quota) => ({ quota, wait: planUsageLimitWait(usageLimitFromQuota(quota, ""), now) }))
        .filter((entry): entry is { quota: AccountUsageQuotaData; wait: UsageLimitWait } => entry.wait !== undefined)
        .sort((left, right) => left.wait.nextCheckAtMs - right.wait.nextCheckAtMs)
    return held[0]?.quota ?? candidates[0]
}

/**
 * Decide whether waiting can outlast an exhaustion, and when to probe next.
 *
 * @param limit The exhausted window a Provider recognized.
 * @param now Observation time in milliseconds.
 * @returns The next probe, or undefined when this limit must take the ordinary
 *   failure path instead of holding the task.
 */
export function planUsageLimitWait(limit: UsageLimitExhaustion, now: number): UsageLimitWait | undefined {
    const resetAtMs = limit.resetAt ? Date.parse(limit.resetAt) : Number.NaN
    if (Number.isFinite(resetAtMs)) {
        const remainingMs = resetAtMs - now
        // A reset further out than the hold horizon is not this task's to wait
        // for; the user decides whether to switch Profile instead.
        if (remainingMs > USAGE_LIMIT_HOLD_MS) return undefined
        // A reset that already passed gets one immediate probe; the caller
        // stops the hold when that probe still reports the window exhausted.
        if (remainingMs <= 0) return { resetAtMs, nextCheckAtMs: now }
        return { resetAtMs, nextCheckAtMs: Math.min(now + USAGE_LIMIT_RECHECK_MS, resetAtMs) }
    }
    // Without an absolute reset, only a window no longer than the hold horizon
    // can be waited out by rechecking. A weekly or monthly window that states
    // no reset is not something this task should sit on.
    const windowSeconds = limit.windowSeconds
    const holdsByWindow =
        limit.quotaType.toLowerCase() === "5hour" ||
        (windowSeconds !== undefined &&
            Number.isFinite(windowSeconds) &&
            windowSeconds > 0 &&
            windowSeconds * 1000 <= USAGE_LIMIT_HOLD_MS)
    if (!holdsByWindow) return undefined
    return { nextCheckAtMs: now + USAGE_LIMIT_RECHECK_MS }
}

/**
 * Advance one turn's quota wait after a Provider reported the same window again.
 *
 * The wait belongs to the turn rather than to a retry budget: refreshing a
 * prompt or making room for it are not attempts at the held window. A window
 * whose reset is beyond the hold horizon, a spent check allowance, and a probe
 * at or after the reset that still reported the window take the ordinary
 * failure path instead, so the task stops instead of waiting forever.
 *
 * @param limit The window the Provider just reported as exhausted.
 * @param now Observation time in milliseconds.
 * @param state The turn's spent checks; updated when a wait is returned.
 * @returns The wait to show and its one-based check number, or undefined.
 */
export function advanceUsageLimitWait(
    limit: UsageLimitExhaustion,
    now: number,
    state: UsageLimitWaitState,
): (UsageLimitWait & { readonly check: number }) | undefined {
    const wait = planUsageLimitWait(limit, now)
    if (!wait) return undefined
    if (state.checks >= MAX_USAGE_LIMIT_CHECKS) return undefined
    // Reaching the reset ends the quota card: the request now takes the
    // ordinary retry path, even if the window is still reported exhausted.
    if (wait.resetAtMs !== undefined && now >= wait.resetAtMs) {
        state.pastReset = true
        return undefined
    }
    state.checks += 1
    return { ...wait, check: state.checks }
}

/** One post-reset grant: how long to wait, and whether it starts a fresh attempt budget. */
export interface QuotaResetRetryPlan {
    readonly delayMs: number
    /** True for the single retry granted after the ordinary budget was spent. */
    readonly final: boolean
    /** True when the grant starts a new ordinary budget, so the caller must reset its counter. */
    readonly resetAttempts: boolean
}

/**
 * Grant the ordinary retries a quota turn is still entitled to after its reset.
 *
 * Once the reset is reached, the provider is retried like any other failure: a
 * full ordinary budget right away, then — only after every attempt of that
 * budget failed — one final retry 15 minutes later. Sponsoring the final grant
 * earlier would skip the retries the turn is still entitled to. Each grant is
 * spent once, so the turn never loops.
 *
 * @param state The turn's spent quota state; updated when a grant is returned.
 * @param budget The turn's ordinary attempt counter, read but never written here.
 * @returns The wait before that retry, or undefined when none remains.
 */
export function planQuotaResetRetry(
    state: UsageLimitWaitState,
    budget: { readonly attempts: number; readonly maxAttempts: number },
): QuotaResetRetryPlan | undefined {
    if (state.checks === 0 || !state.pastReset) return undefined
    if (!state.resetRearmed) {
        state.resetRearmed = true
        return { delayMs: 0, final: false, resetAttempts: true }
    }
    // The final grant belongs to an exhausted ordinary budget; a single failure
    // right after the reset is still the ordinary path's to retry.
    if (budget.attempts < budget.maxAttempts) return undefined
    if (!state.finalRearmed) {
        state.finalRearmed = true
        return { delayMs: USAGE_LIMIT_RECHECK_MS, final: true, resetAttempts: false }
    }
    return undefined
}
