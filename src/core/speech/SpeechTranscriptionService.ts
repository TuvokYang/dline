import type { ApiProfile } from "@shared/proto/dline/profile"
import {
    DEFAULT_SPEECH_MAX_RETRIES,
    DEFAULT_SPEECH_TIMEOUT_MS,
    type SpeechAudioInput,
    type SpeechCapabilities,
    SpeechError,
    type SpeechProviderContext,
    type SpeechTranscriptionResult,
} from "./contracts"
import { calculateSpeechUsage } from "./SpeechPricing"
import { SpeechProfileResolver } from "./SpeechProfileResolver"
import type { SpeechProviderRegistry } from "./SpeechProviderRegistry"

export interface SpeechTranscriptionRequest {
    readonly profiles: readonly ApiProfile[]
    readonly audio: SpeechAudioInput
    readonly preferredProfileId?: string
    readonly signal?: AbortSignal
    readonly timeoutMs?: number
}

export interface SpeechTranscriptionServiceOptions {
    readonly registry: SpeechProviderRegistry
    readonly resolver?: SpeechProfileResolver
    readonly maxRetries?: number
    readonly timeoutMs?: number
    readonly retryDelayMs?: (retryIndex: number) => number
    /** Test seam to skip real retry backoff. */
    readonly sleep?: (delayMs: number) => Promise<void>
}

/** Validate audio, call the resolved speech provider with retries, and return transcription with usage. */
export class SpeechTranscriptionService {
    private readonly resolver: SpeechProfileResolver
    private readonly maxRetries: number
    private readonly timeoutMs: number
    private readonly retryDelayMs: (retryIndex: number) => number
    private readonly sleep: (delayMs: number) => Promise<void>

    constructor(private readonly options: SpeechTranscriptionServiceOptions) {
        this.resolver = options.resolver ?? new SpeechProfileResolver(options.registry)
        this.maxRetries = Math.max(0, options.maxRetries ?? DEFAULT_SPEECH_MAX_RETRIES)
        this.timeoutMs = options.timeoutMs ?? DEFAULT_SPEECH_TIMEOUT_MS
        this.retryDelayMs = options.retryDelayMs ?? ((retryIndex) => Math.min(500 * 2 ** retryIndex, 4000))
        this.sleep = options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)))
    }

    async transcribe(request: SpeechTranscriptionRequest): Promise<SpeechTranscriptionResult> {
        throwIfCancelled(request.signal)
        const resolved = this.resolver.resolve(request.profiles, request.preferredProfileId)
        const provider = this.options.registry.require(resolved.providerId)
        validateAudio(request.audio, provider.capabilities)

        const context: SpeechProviderContext = {
            profileId: resolved.profileId,
            apiKey: resolved.apiKey,
            ...(resolved.baseUrl === undefined ? {} : { baseUrl: resolved.baseUrl }),
            ...(request.signal === undefined ? {} : { signal: request.signal }),
            timeoutMs: request.timeoutMs ?? this.timeoutMs,
        }

        for (let attempt = 0; attempt <= this.maxRetries; attempt++) {
            throwIfCancelled(request.signal)
            try {
                const transcription = await provider.transcribe(request.audio, context)
                const durationMs = transcription.durationMs ?? request.audio.durationMs
                const usage = calculateSpeechUsage(durationMs, provider.pricing)
                return {
                    text: transcription.text,
                    ...(transcription.requestId === undefined ? {} : { requestId: transcription.requestId }),
                    ...(usage === undefined ? {} : { usage }),
                }
            } catch (error) {
                const speechError = normalizeSpeechError(error, request.signal)
                if (speechError.code === "cancelled") throw speechError
                if (!speechError.retryable || attempt >= this.maxRetries) throw speechError
                await this.sleep(this.retryDelayMs(attempt))
                throwIfCancelled(request.signal)
            }
        }
        throw new SpeechError({
            code: "provider_error",
            message: "Speech transcription failed.",
            retryable: false,
        })
    }
}

function validateAudio(audio: SpeechAudioInput, capabilities: SpeechCapabilities): void {
    if (!capabilities.formats.includes(audio.format)) {
        throw new SpeechError({
            code: "invalid_audio",
            message: `Unsupported speech audio format "${audio.format}".`,
            retryable: false,
        })
    }
    if (audio.bytes.byteLength === 0) {
        throw new SpeechError({
            code: "invalid_audio",
            message: "Speech audio is empty.",
            retryable: false,
        })
    }
    if (audio.bytes.byteLength > capabilities.maxBytes) {
        throw new SpeechError({
            code: "payload_too_large",
            message: "Speech audio exceeds the maximum upload size.",
            retryable: false,
        })
    }
    if (audio.durationMs !== undefined && audio.durationMs > capabilities.maxDurationMs) {
        throw new SpeechError({
            code: "invalid_audio",
            message: "Speech audio exceeds the maximum duration.",
            retryable: false,
        })
    }
}

function normalizeSpeechError(error: unknown, signal?: AbortSignal): SpeechError {
    if (signal?.aborted) return cancelledError()
    if (error instanceof SpeechError) return error
    return new SpeechError({
        code: "provider_error",
        message: "Speech transcription failed.",
        retryable: true,
    })
}

function throwIfCancelled(signal?: AbortSignal): void {
    if (signal?.aborted) throw cancelledError()
}

function cancelledError(): SpeechError {
    return new SpeechError({
        code: "cancelled",
        message: "Speech transcription was cancelled.",
        retryable: false,
    })
}
