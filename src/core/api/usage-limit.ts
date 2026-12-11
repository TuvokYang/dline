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

/**
 * How many probes one turn may send at a held window.
 *
 * Derived from the hold horizon so the last probe lands on the edge of the
 * window rather than past it.
 */
export const MAX_USAGE_LIMIT_CHECKS = Math.ceil(USAGE_LIMIT_HOLD_MS / USAGE_LIMIT_RECHECK_MS)

/** When a held quota is probed again, and the reset it is waiting for. */
export interface UsageLimitWait {
    readonly resetAtMs?: number
    readonly nextCheckAtMs: number
}

/** What one turn already spent on a held quota. Mutated by the planning functions. */
export interface UsageLimitWaitState {
    checks: number
    /** Last send granted after the reset for this turn. */
    resetAttempt?: "probe" | "final"
}

/** One step of a turn's quota hold. */
export type UsageLimitWaitStep =
    | (UsageLimitWait & { readonly kind: "wait"; readonly check: number })
    | { readonly kind: "probe" }
    | { readonly kind: "final"; readonly delayMs: number }
    | { readonly kind: "stop" }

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

/** The warning an ACP agent writes as assistant text when a quota window is used up. */
const QUOTA_WARNING_PATTERN = /^⚠?\s*(?:individual\s+)?quota\s+(?:reached|exceeded)\b/i
const RESET_IN_PATTERN = /resets in\s+([^.\n]+)/i
// The CLI writes compact durations such as `1h11m26s`, so a word boundary would
// only match the last part: `h` and `m` are followed by a digit, not a boundary.
const DURATION_PART_PATTERN = /(\d+)\s*(days?|d|hours?|h|minutes?|m|seconds?|s)(?![a-z])/gi
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
    d: 86_400_000,
    day: 86_400_000,
    days: 86_400_000,
    h: 3_600_000,
    hour: 3_600_000,
    hours: 3_600_000,
    m: 60_000,
    minute: 60_000,
    minutes: 60_000,
    s: 1_000,
    second: 1_000,
    seconds: 1_000,
}

/**
 * Whether one assistant chunk is the agent's quota warning rather than model prose.
 *
 * The warning names a reset; a reply that merely quotes the first sentence does
 * not, so it needs no usage query to be ruled out.
 */
export function isQuotaWarningText(text: string): boolean {
    const trimmed = text.trim()
    return QUOTA_WARNING_PATTERN.test(trimmed) && RESET_IN_PATTERN.test(trimmed)
}

/** Read the warning's relative reset in milliseconds; undefined when it states none. */
export function readQuotaResetMs(text: string): number | undefined {
    const reset = RESET_IN_PATTERN.exec(text.trim())
    if (!reset?.[1]) return undefined
    let totalMs = 0
    let matched = false
    for (const part of reset[1].matchAll(DURATION_PART_PATTERN)) {
        const unitMs = DURATION_UNIT_MS[part[2]!.toLowerCase()]
        const amount = Number(part[1])
        if (unitMs === undefined || !Number.isFinite(amount)) continue
        totalMs += amount * unitMs
        matched = true
    }
    return matched ? totalMs : undefined
}

/**
 * Match one warning frame against the account's own usage reading.
 *
 * The frame states a relative reset while the usage reading states an absolute
 * one; the two observations are taken moments apart, so their difference must
 * fit that query interval plus a small slack and describe an exhausted window.
 * A mismatch means the text is ordinary output, which is what stops a reply
 * that quotes this warning from being mistaken for the real thing.
 *
 * @param text One assistant chunk that may be the agent's warning.
 * @param usage The account usage read while the chunk was being produced.
 * @param observedAtMs When the warning frame was observed.
 * @param measuredAtMs When the usage reading completed.
 */
export function matchQuotaWarning(
    text: string,
    usage: AccountUsageData | undefined,
    observedAtMs: number,
    measuredAtMs: number,
): UsageLimitExhaustion | undefined {
    if (!isQuotaWarningText(text)) return undefined
    const resetInMs = readQuotaResetMs(text)
    if (resetInMs === undefined) return undefined
    const toleranceMs = measuredAtMs - observedAtMs + USAGE_LIMIT_SLACK_MS
    const expectedResetAtMs = observedAtMs + resetInMs
    const match = exhaustedQuotas(usage).find((quota) => {
        const resetAtMs = quota.resetAt ? Date.parse(quota.resetAt) : Number.NaN
        return Number.isFinite(resetAtMs) && Math.abs(resetAtMs - expectedResetAtMs) <= toleranceMs
    })
    return match ? usageLimitFromQuota(match, text.trim()) : undefined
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
 * Advance one turn's hold after a Provider reported an exhausted window again.
 *
 * The hold belongs to the turn rather than to a retry budget: waiting for a
 * window does not spend the attempts that cover ordinary transient failures,
 * and reaching the reset does not renew them. A window whose reset is beyond
 * the hold horizon and a spent check allowance stop the turn instead of
 * waiting forever.
 *
 * Reaching the reset grants one probe. If it fails with quota exhaustion, wait
 * one more interval and grant a single ordinary retry. Nothing can rearm it.
 *
 * @param limit The window the Provider just reported as exhausted.
 * @param now Observation time in milliseconds.
 * @param state The turn's spent checks; updated according to the returned step.
 * @returns The step this report allows, and for a hold its one-based check number.
 */
export function advanceUsageLimitWait(limit: UsageLimitExhaustion, now: number, state: UsageLimitWaitState): UsageLimitWaitStep {
    if (state.resetAttempt === "final") return { kind: "stop" }
    const finalRetry = takeFinalQuotaRetry(state)
    if (finalRetry) return finalRetry
    const wait = planUsageLimitWait(limit, now)
    if (!wait) return { kind: "stop" }
    const { resetAtMs, nextCheckAtMs } = wait
    if (resetAtMs !== undefined && resetAtMs <= now) {
        state.resetAttempt = "probe"
        return { kind: "probe" }
    }
    if (state.checks >= MAX_USAGE_LIMIT_CHECKS) return { kind: "stop" }
    state.checks += 1
    // A scheduled send at the reset is itself the probe, not a preliminary retry.
    if (resetAtMs !== undefined && nextCheckAtMs === resetAtMs) {
        state.resetAttempt = "probe"
    }
    return { kind: "wait", ...wait, check: state.checks }
}

/** Claim the post-probe retry for either a quota refusal or a retryable transport failure. */
export function takeFinalQuotaRetry(state: UsageLimitWaitState): Extract<UsageLimitWaitStep, { kind: "final" }> | undefined {
    if (state.resetAttempt !== "probe") return undefined
    state.resetAttempt = "final"
    return { kind: "final", delayMs: USAGE_LIMIT_RECHECK_MS }
}
