/** Default to deltas until a successful compaction starts a new context. */
export const DISABLED_ENVIRONMENT_RESET_INTERVAL = 0
export const DEFAULT_ENVIRONMENT_RESET_INTERVAL = DISABLED_ENVIRONMENT_RESET_INTERVAL
/** Upper bound, so a typo cannot push the rebuild past any realistic task length. */
export const MAX_ENVIRONMENT_RESET_INTERVAL = 256

export function isValidEnvironmentResetInterval(value: unknown): value is number {
    return (
        typeof value === "number" &&
        Number.isSafeInteger(value) &&
        value >= DISABLED_ENVIRONMENT_RESET_INTERVAL &&
        value <= MAX_ENVIRONMENT_RESET_INTERVAL
    )
}

/**
 * Clamp a value that reached storage or the UI from outside the Settings RPC,
 * such as a persisted document written by an older build. The runtime reads the
 * stored value directly, so it must always land inside the supported range.
 */
export function normalizeEnvironmentResetInterval(value: unknown): number {
    const numericValue =
        typeof value === "number" ? value : typeof value === "string" && value.trim() !== "" ? Number(value) : Number.NaN
    if (!Number.isFinite(numericValue)) {
        return DEFAULT_ENVIRONMENT_RESET_INTERVAL
    }
    return Math.min(Math.max(Math.round(numericValue), DISABLED_ENVIRONMENT_RESET_INTERVAL), MAX_ENVIRONMENT_RESET_INTERVAL)
}
