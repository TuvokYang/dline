import { mockFetchForTesting } from "@shared/net"
import { ApiProfile } from "@shared/proto/dline/profile"
import { describe, expect, it, vi } from "vitest"
import { type SpeechAudioInput, SpeechError, type SpeechErrorCode, type SpeechProviderContext } from "../contracts"
import {
    DEEPSEEK_ASR_MAX_BYTES,
    DEEPSEEK_ASR_MAX_DURATION_MS,
    DEEPSEEK_ASR_PRICE_PER_HOUR_CNY,
    DeepSeekSpeechProvider,
    deriveDeepSeekAsrEndpoint,
} from "../providers/deepseek"
import { billedSecondsFor, calculateSpeechUsage } from "../SpeechPricing"
import { SpeechProfileResolver } from "../SpeechProfileResolver"
import { SpeechProviderRegistry } from "../SpeechProviderRegistry"
import { SpeechTranscriptionService, type SpeechTranscriptionServiceOptions } from "../SpeechTranscriptionService"

const API_KEY = "test-secret-key"
const BASE_URL = "https://api.deepseek.com"
const AUDIO_BYTES = new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4])
const AUDIO: SpeechAudioInput = { format: "wav", bytes: AUDIO_BYTES, durationMs: 3200, filename: "clip.wav" }

interface ProfileInput {
    id?: string
    name?: string
    provider?: string
    apiKey?: string
    baseUrl?: string
    enabled?: boolean
    usedFor?: string[]
}

function profile(input: ProfileInput = {}): ApiProfile {
    return ApiProfile.fromJSON({
        id: "profile-speech",
        name: "DeepSeek Speech",
        provider: "deepseek",
        apiKey: API_KEY,
        baseUrl: BASE_URL,
        enabled: true,
        usedFor: ["speech"],
        ...input,
    })
}

function createRegistry(): SpeechProviderRegistry {
    const registry = new SpeechProviderRegistry()
    registry.register(new DeepSeekSpeechProvider())
    return registry
}

function createService(overrides: Partial<SpeechTranscriptionServiceOptions> = {}): SpeechTranscriptionService {
    const { registry = createRegistry(), sleep = async () => undefined, ...rest } = overrides
    return new SpeechTranscriptionService({ registry, sleep, ...rest })
}

function jsonResponse(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } })
}

function providerContext(overrides: Partial<SpeechProviderContext> = {}): SpeechProviderContext {
    return { profileId: "profile-speech", apiKey: API_KEY, baseUrl: BASE_URL, timeoutMs: 5_000, ...overrides }
}

function capturedInit(fetchMock: ReturnType<typeof vi.fn>): RequestInit | undefined {
    const call = fetchMock.mock.calls[0] as unknown[] | undefined
    return call?.[1] as RequestInit | undefined
}

describe("DeepSeekSpeechProvider", () => {
    it("posts multipart audio with bearer auth and maps the response", async () => {
        const requests: Array<{ url: string; init?: RequestInit }> = []
        const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
            requests.push({ url: String(input), ...(init === undefined ? {} : { init }) })
            return jsonResponse({ request_id: "req-1", text: "上海今天天气怎么样？", duration_ms: 3200 })
        })
        const service = createService()
        const result = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: AUDIO }),
        )

        expect(result.text).toBe("上海今天天气怎么样？")
        expect(result.requestId).toBe("req-1")
        expect(result.usage).toMatchObject({
            audioDurationMs: 3200,
            billedSeconds: 4,
            currency: "CNY",
            pricePerHour: DEEPSEEK_ASR_PRICE_PER_HOUR_CNY,
        })
        expect(result.usage?.amount).toBeCloseTo((4 * 0.78) / 3600, 12)
        expect(requests).toHaveLength(1)
        expect(requests[0].url).toBe("https://api.deepseek.com/v1/tools/asr")
        expect(requests[0].init?.method).toBe("POST")
        const headers = new Headers(requests[0].init?.headers)
        expect(headers.get("authorization")).toBe(`Bearer ${API_KEY}`)
        expect(headers.get("content-type")).toBeNull()
        const body = requests[0].init?.body
        expect(body).toBeInstanceOf(FormData)
        const file = (body as FormData).get("file")
        expect(file).toBeInstanceOf(Blob)
        const blob = file as Blob & { name?: string }
        expect(blob.name).toBe("clip.wav")
        expect(blob.size).toBe(AUDIO_BYTES.byteLength)
        expect(blob.type).toBe("audio/wav")
    })

    it("derives /v1/tools/asr without duplicating an existing /v1 segment", () => {
        expect(deriveDeepSeekAsrEndpoint()).toBe("https://api.deepseek.com/v1/tools/asr")
        expect(deriveDeepSeekAsrEndpoint("https://api.deepseek.com/")).toBe("https://api.deepseek.com/v1/tools/asr")
        expect(deriveDeepSeekAsrEndpoint("https://api.deepseek.com/v1/")).toBe("https://api.deepseek.com/v1/tools/asr")
        expect(deriveDeepSeekAsrEndpoint("https://proxy.example.test/deepseek/v1")).toBe(
            "https://proxy.example.test/deepseek/v1/tools/asr",
        )
        expect(deriveDeepSeekAsrEndpoint("https://proxy.example.test/deepseek")).toBe(
            "https://proxy.example.test/deepseek/v1/tools/asr",
        )
    })

    it("falls back to the recorded duration when duration_ms is missing and omits usage when neither exists", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
            jsonResponse({ text: "ok", request_id: "req-2" }),
        )
        const service = createService()
        const withAudioDuration = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: { ...AUDIO, durationMs: 1500 } }),
        )
        expect(withAudioDuration.usage?.audioDurationMs).toBe(1500)
        expect(withAudioDuration.usage?.billedSeconds).toBe(2)

        const fetchMockNoDuration = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ text: "ok" }))
        const withoutDuration = await mockFetchForTesting(fetchMockNoDuration as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: { ...AUDIO, durationMs: undefined } }),
        )
        expect(withoutDuration.usage).toBeUndefined()
    })

    it("maps provider HTTP statuses to SpeechError codes without exposing the API key", async () => {
        const cases: Array<[number, SpeechErrorCode, boolean]> = [
            [400, "invalid_audio", false],
            [401, "unauthorized", false],
            [403, "provider_error", false],
            [408, "timeout", true],
            [413, "payload_too_large", false],
            [429, "rate_limited", true],
            [500, "provider_error", true],
            [503, "provider_busy", true],
            [504, "timeout", true],
        ]
        for (const [status, code, retryable] of cases) {
            const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
                jsonResponse({ error: API_KEY }, status),
            )
            const provider = new DeepSeekSpeechProvider()
            const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
                provider.transcribe(AUDIO, providerContext()).then(
                    () => undefined,
                    (reason: unknown) => reason,
                ),
            )
            expect(error, `status ${status}`).toBeInstanceOf(SpeechError)
            const speechError = error as SpeechError
            expect(speechError.code).toBe(code)
            expect(speechError.retryable).toBe(retryable)
            expect(speechError.status).toBe(status)
            expect(speechError.message).not.toContain(API_KEY)
        }
    })

    it("rejects malformed responses as invalid_response", async () => {
        const provider = new DeepSeekSpeechProvider()
        const responses = [new Response("not-json"), jsonResponse({ text: 123 }), jsonResponse(["array"])]
        for (const response of responses) {
            const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => response)
            const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
                provider.transcribe(AUDIO, providerContext()).then(
                    () => undefined,
                    (reason: unknown) => reason,
                ),
            )
            expect(error).toBeInstanceOf(SpeechError)
            expect((error as SpeechError).code).toBe("invalid_response")
        }
    })

    it("does not send a request without an API key", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ text: "unused" }))
        const provider = new DeepSeekSpeechProvider()
        const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            provider.transcribe(AUDIO, providerContext({ apiKey: "  " })).then(
                () => undefined,
                (reason: unknown) => reason,
            ),
        )
        expect(error).toBeInstanceOf(SpeechError)
        expect((error as SpeechError).code).toBe("unauthorized")
        expect(fetchMock).not.toHaveBeenCalled()
    })
})

describe("SpeechTranscriptionService", () => {
    it("retries retryable failures up to three times and stops after four attempts", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({}, 503))
        const sleep = vi.fn(async (_delayMs: number) => undefined)
        const service = createService({ sleep })
        const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: AUDIO }).then(
                () => undefined,
                (reason: unknown) => reason,
            ),
        )
        expect(error).toBeInstanceOf(SpeechError)
        expect((error as SpeechError).code).toBe("provider_busy")
        expect(fetchMock).toHaveBeenCalledTimes(4)
        expect(sleep).toHaveBeenCalledTimes(3)
        expect(sleep.mock.calls.map(([delay]) => delay)).toEqual([500, 1000, 2000])
    })

    it("retries network failures and succeeds on a later attempt", async () => {
        let call = 0
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => {
            call += 1
            if (call === 1) throw new TypeError("fetch failed")
            return jsonResponse({ request_id: "req-retry", text: "recovered", duration_ms: 1000 })
        })
        const service = createService()
        const result = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: AUDIO }),
        )
        expect(result.text).toBe("recovered")
        expect(fetchMock).toHaveBeenCalledTimes(2)
    })

    it("does not retry non-retryable failures", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({}, 400))
        const sleep = vi.fn(async (_delayMs: number) => undefined)
        const service = createService({ sleep })
        const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: AUDIO }).then(
                () => undefined,
                (reason: unknown) => reason,
            ),
        )
        expect((error as SpeechError).code).toBe("invalid_audio")
        expect(fetchMock).toHaveBeenCalledTimes(1)
        expect(sleep).not.toHaveBeenCalled()
    })

    it("rejects unsupported formats and oversized or overlong audio before sending a request", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ text: "unused" }))
        const service = createService()
        const cases: SpeechAudioInput[] = [
            { ...AUDIO, format: "ogg" },
            { ...AUDIO, bytes: new Uint8Array(DEEPSEEK_ASR_MAX_BYTES + 1) },
            { ...AUDIO, durationMs: DEEPSEEK_ASR_MAX_DURATION_MS + 1 },
        ]
        const codes: SpeechErrorCode[] = ["invalid_audio", "payload_too_large", "invalid_audio"]
        for (let index = 0; index < cases.length; index += 1) {
            const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
                service.transcribe({ profiles: [profile()], audio: cases[index] }).then(
                    () => undefined,
                    (reason: unknown) => reason,
                ),
            )
            expect(error).toBeInstanceOf(SpeechError)
            expect((error as SpeechError).code).toBe(codes[index])
        }
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("stops on cancellation without retrying or sending a request when already aborted", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) => jsonResponse({ text: "unused" }))
        const service = createService()
        const controller = new AbortController()
        controller.abort()
        const error = await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: AUDIO, signal: controller.signal }).then(
                () => undefined,
                (reason: unknown) => reason,
            ),
        )
        expect((error as SpeechError).code).toBe("cancelled")
        expect(fetchMock).not.toHaveBeenCalled()
    })

    it("cancels an in-flight request immediately without retrying", async () => {
        const gate: { start?: () => void } = {}
        const started = new Promise<void>((resolve) => {
            gate.start = resolve
        })
        const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
            gate.start?.()
            return new Promise<Response>((_resolve, reject) => {
                init?.signal?.addEventListener("abort", () => reject(new Error("aborted")))
            })
        })
        const service = createService()
        const controller = new AbortController()
        const pending = mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles: [profile()], audio: AUDIO, signal: controller.signal }),
        )
        await started
        controller.abort()
        await expect(pending).rejects.toMatchObject({ code: "cancelled", retryable: false })
        expect(fetchMock).toHaveBeenCalledTimes(1)
    })

    it("uses the preferred speech profile for the request", async () => {
        const fetchMock = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
            jsonResponse({ request_id: "req-3", text: "ok", duration_ms: 1000 }),
        )
        const service = createService()
        const profiles = [profile({ id: "first", apiKey: "first-key" }), profile({ id: "second", apiKey: "second-key" })]
        await mockFetchForTesting(fetchMock as unknown as typeof fetch, () =>
            service.transcribe({ profiles, preferredProfileId: "second", audio: AUDIO }),
        )
        expect(new Headers(capturedInit(fetchMock)?.headers).get("authorization")).toBe("Bearer second-key")
    })
})

describe("SpeechPricing", () => {
    const pricing = { currency: "CNY", pricePerHour: 0.78 }

    it("rounds billed seconds up and prorates the hourly price", () => {
        expect(billedSecondsFor(1)).toBe(1)
        expect(billedSecondsFor(1000)).toBe(1)
        expect(billedSecondsFor(1001)).toBe(2)
        expect(calculateSpeechUsage(1000, pricing)).toMatchObject({
            audioDurationMs: 1000,
            billedSeconds: 1,
            currency: "CNY",
            pricePerHour: 0.78,
        })
        expect(calculateSpeechUsage(1000, pricing)?.amount).toBeCloseTo(0.78 / 3600, 12)
        expect(calculateSpeechUsage(3200, pricing)).toMatchObject({ billedSeconds: 4 })
        expect(calculateSpeechUsage(3200, pricing)?.amount).toBeCloseTo((4 * 0.78) / 3600, 12)
    })

    it("does not estimate usage when duration is missing", () => {
        expect(calculateSpeechUsage(undefined, pricing)).toBeUndefined()
    })
})

describe("SpeechProviderRegistry and SpeechProfileResolver", () => {
    it("registers unique providers and exposes lookup and listing", () => {
        const registry = new SpeechProviderRegistry()
        const provider = new DeepSeekSpeechProvider()
        registry.register(provider)
        expect(registry.has("deepseek")).toBe(true)
        expect(registry.get("deepseek")).toBe(provider)
        expect(registry.require("deepseek")).toBe(provider)
        expect(registry.list()).toEqual([provider])
        expect(() => registry.register(new DeepSeekSpeechProvider())).toThrowError(SpeechError)
        expect(() => registry.register(new DeepSeekSpeechProvider())).toThrowError(/already registered/)
        expect(() => registry.require("missing")).toThrowError(SpeechError)
    })

    it("accepts only enabled speech profiles whose provider is registered", () => {
        const resolver = new SpeechProfileResolver(createRegistry())
        const usable = profile({ id: "usable", name: "Usable" })
        const second = profile({ id: "second", name: "Second" })
        const profiles = [
            usable,
            profile({ id: "disabled", enabled: false }),
            profile({ id: "not-speech", usedFor: ["act", "plan"] }),
            profile({ id: "unregistered", provider: "openai", usedFor: ["speech"] }),
            second,
        ]
        expect(resolver.listAvailable(profiles).map((entry) => entry.id)).toEqual(["usable", "second"])
        expect(resolver.resolveAvailable(profiles)?.profileId).toBe("usable")
        expect(resolver.resolveAvailable(profiles, "second")?.profileId).toBe("second")
        expect(resolver.resolveAvailable(profiles, "missing")?.profileId).toBe("usable")
        expect(resolver.resolve(profiles, "second")).toMatchObject({
            profileId: "second",
            profileName: "Second",
            providerId: "deepseek",
            apiKey: API_KEY,
            baseUrl: BASE_URL,
        })
    })

    it("reports profile_unavailable when no speech profile is usable", () => {
        const resolver = new SpeechProfileResolver(createRegistry())
        const profiles = [profile({ id: "disabled", enabled: false }), profile({ id: "not-speech", usedFor: ["act"] })]
        expect(resolver.resolveAvailable(profiles)).toBeUndefined()
        let caught: unknown
        try {
            resolver.resolve(profiles)
        } catch (error) {
            caught = error
        }
        expect(caught).toBeInstanceOf(SpeechError)
        expect((caught as SpeechError).code).toBe("profile_unavailable")
    })
})
