import prettyBytes from "pretty-bytes"

export function formatLargeNumber(num: number): string {
    if (num >= 1e9) {
        return `${(num / 1e9).toFixed(1)}b`
    }
    if (num >= 1e6) {
        return `${(num / 1e6).toFixed(1)}m`
    }
    if (num >= 1e3) {
        return `${(num / 1e3).toFixed(1)}k`
    }
    return num.toString()
}

/**
 * Compact token count shared by the task header and usage surfaces:
 * `950`, `12.3K`, `4.56M`, `1.25B`.
 */
export function formatTokenMetric(tokens: number, style: "compact" | "detail" = "compact"): string {
    const detailed = style === "detail"
    if (tokens >= 1_000_000_000 || (detailed && tokens >= 999_999_500)) {
        return `${(tokens / 1_000_000_000).toFixed(detailed ? 3 : 2)}B`
    }
    if (tokens >= 1_000_000) {
        return `${(tokens / 1_000_000).toFixed(detailed ? 3 : 2)}M`
    }
    if (tokens >= 1_000) {
        return detailed ? `${(tokens / 1_000).toFixed(3)}k` : `${(tokens / 1_000).toFixed(1)}K`
    }
    return tokens.toString()
}

// Helper to format cents as dollars with 2 decimal places
export function formatDollars(cents?: number): string {
    if (cents === undefined) {
        return ""
    }

    return (cents / 100).toFixed(2)
}

/**
 * Converts microcredits to credits for display purposes.
 *
 * The backend stores credit balances in microcredits (1 credit = 10,000 microcredits)
 * to avoid floating point precision issues when performing calculations.
 * This function converts the microcredits back to the user-facing credit amount.
 *
 * @param microcredits - The balance in microcredits from the backend
 * @returns The balance in credits (typically displayed with 4 decimal places)
 *
 * @example
 * formatCreditsBalance(50000) // returns 5.0000 (credits)
 * formatCreditsBalance(12345) // returns 1.2345 (credits)
 */
export function formatCreditsBalance(microcredits: number): number {
    return microcredits / 10000
}

export function formatTimestamp(timestamp: string): string {
    const date = new Date(timestamp)

    const dateFormatter = new Intl.DateTimeFormat("en-US", {
        month: "2-digit",
        day: "2-digit",
        year: "2-digit",
        hour: "numeric",
        minute: "2-digit",
        hour12: true,
    })

    return dateFormatter.format(date)
}

const twoDigits = (value: number) => String(value).padStart(2, "0")

export function localDateTime(date: Date): string {
    const day = [date.getFullYear(), twoDigits(date.getMonth() + 1), twoDigits(date.getDate())].join("-")
    const time = [date.getHours(), date.getMinutes(), date.getSeconds()].map(twoDigits).join(":")
    return `${day} ${time}`
}

/** Render the local clock and the UTC offset that applies at this instant. */
export function formatLocalTimestamp(timestamp: string): string | undefined {
    const date = new Date(timestamp)
    if (!Number.isFinite(date.getTime())) return undefined

    const offset = -date.getTimezoneOffset()
    const sign = offset < 0 ? "-" : "+"
    const hours = Math.floor(Math.abs(offset) / 60)
    const minutes = Math.abs(offset) % 60

    return `${localDateTime(date)} (UTC ${sign}${hours}${minutes ? `:${twoDigits(minutes)}` : ""})`
}

export function formatSize(bytes?: number) {
    if (bytes === undefined) {
        return "--kb"
    }

    return prettyBytes(bytes)
}
export function formatSeconds(seconds?: number): string {
    if (seconds === undefined) {
        return "--:--"
    }

    const mins = Math.floor(seconds / 60)
    const secs = Math.floor(seconds % 60)
        .toString()
        .padStart(2, "0")

    return `${mins}:${secs}`
}
