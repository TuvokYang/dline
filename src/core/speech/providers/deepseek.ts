import { fetch } from "@shared/net"
import {
    type SpeechAudioInput,
    type SpeechCapabilities,
    SpeechError,
    type SpeechErrorCode,
    type SpeechPricingSpec,
    type SpeechProvider,
    type SpeechProviderContext,
    type SpeechTranscription,
} from "../contracts"

export const DEEPSEEK_SPEECH_PROVIDER_ID = "deepseek"
export const DEEPSEEK_SPEECH_DEFAULT_BASE_URL = "https://api.deepseek.com"
export const DEEPSEEK_ASR_MAX_BYTES = 8 * 1024 * 1024
export const DEEPSEEK_ASR_MAX_DURATION_MS = 120_000
/** DeepSeek ASR list price: 0.78 CNY per hour of audio, billed per whole second. */
export const DEEPSEEK_ASR_PRICE_PER_HOUR_CNY = 0.78

const DEFAULT_FILENAME = "speech.wav"
const DEFAULT_MIME_TYPE = "audio/wav"

/** Derive the ASR endpoint from a chat-style DeepSeek base URL without duplicating `/v1`. */
export function deriveDeepSeekAsrEndpoint(baseUrl?: string): string {
    const trimmed = baseUrl?.trim() || DEEPSEEK_SPEECH_DEFAULT_BASE_URL
    let url: URL
    try {
        url = new URL(trimmed)
    } catch {
        throw new SpeechError({
            code: "provider_error",
            message: "DeepSeek speech base URL is invalid.",
            retryable: false,
        })
    }
    const pathname = url.pathname.replace(/\/+$/, "")
    const basePath = pathname.endsWith("/v1") ? pathname : `${pathname}/v1`
    url.pathname = `${basePath}/tools/asr`
    url.search = ""
    url.hash = ""
    return url.toString()
}

function mapHttpError(status: number): SpeechError {
    const map: Record<number, { code: SpeechErrorCode; message: string; retryable: boolean }> = {
        400: { code: "invalid_audio", message: "DeepSeek speech rejected the audio file.", retryable: false },
        401: { code: "unauthorized", message: "DeepSeek speech authorization failed.", retryable: false },
        408: { code: "timeout", message: "DeepSeek speech upload timed out.", retryable: true },
        413: { code: "payload_too_large", message: "DeepSeek speech audio exceeds the size limit.", retryable: false },
        429: { code: "rate_limited", message: "DeepSeek speech rate limit was reached.", retryable: true },
        503: { code: "provider_busy", message: "DeepSeek speech service is busy.", retryable: true },
        504: { code: "timeout", message: "DeepSeek speech recognition timed out.", retryable: true },
    }
    const mapped = map[status]
    if (mapped) return new SpeechError({ ...mapped, status })
    return new SpeechError({
        code: "provider_error",
        message: `DeepSeek speech failed with HTTP ${status}.`,
        retryable: status >= 500,
        status,
    })
}

function parseResponse(raw: unknown): SpeechTranscription {
    if (!isRecord(raw) || typeof raw.text !== "string") {
        throw new SpeechError({
            code: "invalid_response",
            message: "DeepSeek speech response was not valid.",
            retryable: false,
        })
    }
    const durationValue = raw.duration_ms
    const durationMs =
        typeof durationValue === "number" && Number.isFinite(durationValue) && durationValue >= 0 ? durationValue : undefined
    const requestId = typeof raw.request_id === "string" ? raw.request_id : undefined
    return {
        text: raw.text,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(requestId === undefined ? {} : { requestId }),
    }
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

function cancelled(): SpeechError {
    return new SpeechError({
        code: "cancelled",
        message: "DeepSeek speech transcription was cancelled.",
        retryable: false,
    })
}

/** DeepSeek speech-to-text provider: synchronous whole-file transcription via multipart upload. */
export class DeepSeekSpeechProvider implements SpeechProvider {
    readonly providerId = DEEPSEEK_SPEECH_PROVIDER_ID
    readonly displayName = "DeepSeek"
    readonly capabilities: SpeechCapabilities = {
        formats: ["wav"],
        maxBytes: DEEPSEEK_ASR_MAX_BYTES,
        maxDurationMs: DEEPSEEK_ASR_MAX_DURATION_MS,
    }
    readonly pricing: SpeechPricingSpec = {
        currency: "CNY",
        pricePerHour: DEEPSEEK_ASR_PRICE_PER_HOUR_CNY,
    }

    async transcribe(audio: SpeechAudioInput, context: SpeechProviderContext): Promise<SpeechTranscription> {
        if (!context.apiKey.trim()) {
            throw new SpeechError({
                code: "unauthorized",
                message: "DeepSeek speech API key is missing.",
                retryable: false,
            })
        }
        if (context.signal?.aborted) throw cancelled()
        const endpoint = deriveDeepSeekAsrEndpoint(context.baseUrl)

        const form = new FormData()
        // Copy the view so the Blob part is backed by its own ArrayBuffer.
        form.append(
            "file",
            new Blob([new Uint8Array(audio.bytes)], { type: audio.mimeType ?? DEFAULT_MIME_TYPE }),
            audio.filename ?? DEFAULT_FILENAME,
        )

        const controller = new AbortController()
        let timedOut = false
        const timer = setTimeout(() => {
            timedOut = true
            controller.abort()
        }, context.timeoutMs)
        const onAbort = () => controller.abort()
        context.signal?.addEventListener("abort", onAbort, { once: true })

        try {
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { Authorization: `Bearer ${context.apiKey}` },
                body: form,
                signal: controller.signal,
            })
            if (!response.ok) throw mapHttpError(response.status)
            let raw: unknown
            try {
                raw = await response.json()
            } catch {
                throw new SpeechError({
                    code: "invalid_response",
                    message: "DeepSeek speech response was not valid JSON.",
                    retryable: false,
                })
            }
            return parseResponse(raw)
        } catch (error) {
            if (error instanceof SpeechError) throw error
            if (context.signal?.aborted) throw cancelled()
            if (timedOut) {
                throw new SpeechError({
                    code: "timeout",
                    message: "DeepSeek speech request timed out.",
                    retryable: true,
                })
            }
            throw new SpeechError({
                code: "provider_error",
                message: "DeepSeek speech request failed.",
                retryable: true,
            })
        } finally {
            clearTimeout(timer)
            context.signal?.removeEventListener("abort", onAbort)
        }
    }
}
