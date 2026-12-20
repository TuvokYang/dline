import type { SpeechPricingSpec, SpeechUsage } from "./contracts"

/** Convert an audio duration into billed whole seconds; any partial second counts as one second. */
export function billedSecondsFor(durationMs: number): number {
    return Math.ceil(durationMs / 1000)
}

/**
 * Calculate speech usage from audio duration and the provider's hourly price.
 * Missing or invalid duration produces no usage instead of an estimate.
 */
export function calculateSpeechUsage(durationMs: number | undefined, pricing: SpeechPricingSpec): SpeechUsage | undefined {
    if (durationMs === undefined || !Number.isFinite(durationMs) || durationMs < 0) return undefined
    const billedSeconds = billedSecondsFor(durationMs)
    return {
        audioDurationMs: durationMs,
        billedSeconds,
        amount: (billedSeconds * pricing.pricePerHour) / 3600,
        currency: pricing.currency,
        pricePerHour: pricing.pricePerHour,
    }
}
