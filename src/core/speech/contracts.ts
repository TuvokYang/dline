export type SpeechAudioFormat = "wav" | "ogg"

export interface SpeechAudioInput {
    readonly format: SpeechAudioFormat
    readonly bytes: Uint8Array
    readonly durationMs?: number
    readonly filename?: string
    readonly mimeType?: string
}

export interface SpeechCapabilities {
    readonly formats: readonly SpeechAudioFormat[]
    readonly maxBytes: number
    readonly maxDurationMs: number
}

export interface SpeechPricingSpec {
    readonly currency: string
    readonly pricePerHour: number
}

export interface SpeechProviderContext {
    readonly profileId: string
    readonly apiKey: string
    readonly baseUrl?: string
    readonly signal?: AbortSignal
    readonly timeoutMs: number
}

export interface SpeechTranscription {
    readonly text: string
    readonly durationMs?: number
    readonly requestId?: string
}

export interface SpeechProvider {
    readonly providerId: string
    readonly displayName: string
    readonly capabilities: SpeechCapabilities
    readonly pricing: SpeechPricingSpec
    transcribe(audio: SpeechAudioInput, context: SpeechProviderContext): Promise<SpeechTranscription>
}

export type SpeechErrorCode =
    | "invalid_audio"
    | "payload_too_large"
    | "rate_limited"
    | "timeout"
    | "provider_busy"
    | "unauthorized"
    | "cancelled"
    | "provider_error"
    | "invalid_response"
    | "empty_audio"
    | "profile_unavailable"
    | "provider_not_registered"
    | "provider_already_registered"
    | "recorder_unavailable"

export interface SpeechErrorDetails {
    readonly code: SpeechErrorCode
    readonly message: string
    readonly retryable?: boolean
    readonly status?: number
}

export class SpeechError extends Error {
    readonly code: SpeechErrorCode
    readonly retryable: boolean
    readonly status?: number

    constructor(details: SpeechErrorDetails) {
        super(details.message)
        this.name = "SpeechError"
        this.code = details.code
        this.retryable = details.retryable ?? false
        this.status = details.status
    }
}

export interface SpeechUsage {
    readonly audioDurationMs: number
    readonly billedSeconds: number
    readonly amount: number
    readonly currency: string
    readonly pricePerHour: number
}

export interface SpeechTranscriptionResult {
    readonly text: string
    readonly requestId?: string
    readonly usage?: SpeechUsage
}

export const DEFAULT_SPEECH_TIMEOUT_MS = 60_000
export const DEFAULT_SPEECH_MAX_RETRIES = 3
