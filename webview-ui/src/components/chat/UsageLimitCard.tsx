import { CheckIcon, CircleSlashIcon, RefreshCwIcon, TimerIcon } from "lucide-react"
import { useEffect, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiErrorBox } from "./ApiErrorBox"

/** The quota payload a retry card carries when an account window is exhausted. */
export interface UsageLimitCardInfo {
    readonly quotaType: string
    readonly label: string
    readonly resetAt?: string
    readonly windowSeconds?: number
    readonly nextCheckAt: string
    readonly check: number
    readonly maxChecks: number
    readonly failed: boolean
    /** The window was lifted and the request continued; the card is the record of it. */
    readonly recovered: boolean
}

export interface UsageLimitPayload {
    readonly info: UsageLimitCardInfo
    readonly errorMessage?: string
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Read the quota card from one `error_retry` payload.
 *
 * A payload without a readable quota stays undefined, so the caller keeps the
 * ordinary retry box for every failure that is not a quota.
 */
export function parseUsageLimitPayload(text?: string): UsageLimitPayload | undefined {
    if (!text) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(text)
    } catch {
        return undefined
    }
    if (!isRecord(parsed)) return undefined
    const value = parsed.usageLimit
    if (!isRecord(value)) return undefined
    if (
        typeof value.quotaType !== "string" ||
        typeof value.label !== "string" ||
        typeof value.nextCheckAt !== "string" ||
        typeof value.check !== "number"
    ) {
        return undefined
    }
    const info: UsageLimitCardInfo = {
        quotaType: value.quotaType,
        label: value.label,
        ...(typeof value.resetAt === "string" ? { resetAt: value.resetAt } : {}),
        ...(typeof value.windowSeconds === "number" ? { windowSeconds: value.windowSeconds } : {}),
        nextCheckAt: value.nextCheckAt,
        check: value.check,
        maxChecks: typeof value.maxChecks === "number" ? value.maxChecks : 0,
        failed: value.failed === true,
        recovered: value.recovered === true,
    }
    return {
        info,
        ...(typeof parsed.errorMessage === "string" ? { errorMessage: parsed.errorMessage } : {}),
    }
}

/**
 * Render a duration as a countdown without leading zero segments.
 *
 * `1:26:00`, `15:00` and `9s` never show an empty leading segment, so a reset
 * far away reads as hours while the last seconds stay short.
 */
export function formatUsageLimitDuration(ms: number): string {
    const totalSeconds = Math.max(0, Math.ceil(ms / 1000))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60
    const paddedSeconds = String(seconds).padStart(2, "0")
    if (hours > 0) return `${hours}:${String(minutes).padStart(2, "0")}:${paddedSeconds}`
    if (minutes > 0) return `${minutes}:${paddedSeconds}`
    return `${seconds}s`
}

/** One quota card, ticking once per second while it waits. */
export function UsageLimitCard({ payload, now }: { payload: UsageLimitPayload; now?: number }) {
    const [tick, setTick] = useState(() => Date.now())
    useEffect(() => {
        if (now !== undefined) return
        const timer = setInterval(() => setTick(Date.now()), 1_000)
        return () => clearInterval(timer)
    }, [now])
    return <UsageLimitCardView now={now ?? tick} payload={payload} />
}

/** The quota card at a supplied moment; stories and tests use this entry. */
export function UsageLimitCardView({ payload, now }: { payload: UsageLimitPayload; now: number }) {
    const { t } = useUiTranslation()
    const { info, errorMessage } = payload
    const resetAtMs = info.resetAt ? Date.parse(info.resetAt) : Number.NaN
    const nextCheckAtMs = Date.parse(info.nextCheckAt)
    const checking = Number.isFinite(nextCheckAtMs) && nextCheckAtMs <= now
    const resetText = Number.isFinite(resetAtMs)
        ? t("chatRows.usageLimit.resetIn", { duration: formatUsageLimitDuration(resetAtMs - now) })
        : t("chatRows.usageLimit.resetUnknown")
    const status = info.failed
        ? t("chatRows.usageLimit.stopped")
        : info.recovered
          ? t("chatRows.usageLimit.recovered")
          : checking
            ? t("chatRows.usageLimit.checking")
            : t("chatRows.usageLimit.nextCheck", { duration: formatUsageLimitDuration(nextCheckAtMs - now) })
    return (
        <ApiErrorBox
            copyable
            error={errorMessage}
            testId="usage-limit-box"
            title={t("chatRows.usageLimit.title", { label: info.label })}>
            <div className="flex items-start gap-2 text-xs">
                {info.failed ? (
                    <CircleSlashIcon className="mt-0.5 size-3 shrink-0 text-error" />
                ) : info.recovered ? (
                    <CheckIcon className="mt-0.5 size-3 shrink-0 text-success" />
                ) : checking ? (
                    <RefreshCwIcon className="mt-0.5 size-3 shrink-0 animate-spin text-link" />
                ) : (
                    <TimerIcon className="mt-0.5 size-3 shrink-0 text-link" />
                )}
                <div className="min-w-0 flex-1">
                    <div className="font-medium text-foreground" data-testid="usage-limit-reset">
                        {resetText}
                    </div>
                    <div className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-description">
                        <span data-testid="usage-limit-status">{status}</span>
                        <span data-testid="usage-limit-checks">{t("chatRows.usageLimit.checks", { count: info.check })}</span>
                    </div>
                </div>
            </div>
        </ApiErrorBox>
    )
}
