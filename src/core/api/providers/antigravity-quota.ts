import { fetchAntigravityUsage, sanitizeAcpText } from "@integrations/antigravity-acp"
import { isQuotaWarningText, matchQuotaWarning, readQuotaResetMs, type UsageLimitExhaustion } from "../usage-limit"

const QUOTA_ERROR = "Antigravity declined the request because its usage limit was reached."

/** Confirm an assistant frame before treating it as a control message instead of prose. */
export async function verifyAcpQuota(
    warning: string | undefined,
    options: { readonly binaryPath?: string; readonly modelId?: string; readonly signal: AbortSignal },
): Promise<UsageLimitExhaustion | undefined> {
    if (!warning || options.signal.aborted) return undefined
    const text = sanitizeAcpText(warning)
    if (!isQuotaWarningText(text)) return undefined
    const observedAt = Date.now()
    const usage = await fetchAntigravityUsage({ ...options, timeoutMs: 8_000 }).catch(() => undefined)
    if (options.signal.aborted) return undefined
    if (!usage) return quotaFromDiagnostic(text, observedAt)
    const limit = matchQuotaWarning(text, usage, observedAt, Date.now())
    return limit && { ...limit, message: QUOTA_ERROR }
}

/** Unlike assistant prose, a quota diagnostic on a failed request needs no corroboration. */
export function quotaFromDiagnostic(diagnostic: string, now = Date.now()): UsageLimitExhaustion | undefined {
    const warning = sanitizeAcpText(diagnostic).split("\n").find(isQuotaWarningText)
    if (!warning) return undefined
    const resetMs = readQuotaResetMs(warning)
    return {
        quotaType: "antigravity",
        label: "Antigravity",
        ...(resetMs === undefined ? {} : { resetAt: new Date(now + resetMs).toISOString() }),
        message: QUOTA_ERROR,
    }
}
