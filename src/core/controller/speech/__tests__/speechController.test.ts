import type { Controller } from "@core/controller/index"
import { SpeechError, type SpeechTranscriptionResult } from "@core/speech/contracts"
import type { SpeechRecorderStartOptions, SpeechRecordingResult } from "@core/speech/SpeechRecorder"
import type { SpeechTranscriptionRequest } from "@core/speech/SpeechTranscriptionService"
import { EmptyRequest } from "@shared/proto/dline/common"
import { ApiProfile } from "@shared/proto/dline/profile"
import { SpeechInputEvent, SpeechInputState, SpeechTranscriptionResponse } from "@shared/proto/dline/speech"
import { Settings, UpdateSettingsRequest } from "@shared/proto/dline/state"
import { afterEach, describe, expect, it, vi } from "vitest"
import { updateSettings } from "../../state/updateSettings"
import { cancelSpeechInput } from "../cancelSpeechInput"
import { listSpeechProfiles } from "../listSpeechProfiles"
import {
    type SpeechProfilesReader,
    type SpeechRecorderPort,
    SpeechRuntime,
    type SpeechTranscriberPort,
    setSpeechRuntimeForTesting,
} from "../SpeechRuntime"
import { startSpeechInput } from "../startSpeechInput"
import { stopSpeechInput } from "../stopSpeechInput"
import { subscribeToSpeechInput } from "../subscribeToSpeechInput"

const SECRET_KEY = "sk-speech-secret-key"
const AUDIO: SpeechRecordingResult = {
    bytes: new Uint8Array([82, 73, 70, 70, 1, 2, 3, 4]),
    mimeType: "audio/wav",
    durationMs: 3200,
}
const TRANSCRIPTION: SpeechTranscriptionResult = {
    text: "hello world",
    requestId: "req-1",
    usage: {
        audioDurationMs: 3200,
        billedSeconds: 4,
        amount: (4 * 0.78) / 3600,
        currency: "CNY",
        pricePerHour: 0.78,
    },
}

function speechProfile(input: Record<string, unknown> = {}): ApiProfile {
    return ApiProfile.fromJSON({
        id: "speech-1",
        name: "DeepSeek Speech",
        provider: "deepseek",
        apiKey: SECRET_KEY,
        enabled: true,
        usedFor: ["speech"],
        ...input,
    })
}

interface FixtureOptions {
    profiles?: ApiProfile[]
    settings?: Record<string, unknown>
    snapshotFrameLimit?: number
    start?: (options?: SpeechRecorderStartOptions) => Promise<void>
    transcriber?: (request: SpeechTranscriptionRequest) => Promise<SpeechTranscriptionResult>
    readProfiles?: SpeechProfilesReader
    isAvailable?: () => Promise<boolean>
}

function createFixture(options: FixtureOptions = {}) {
    const profiles = options.profiles ?? [speechProfile()]
    const settings: Record<string, unknown> = {
        speechInputEnabled: true,
        speechProfileId: undefined,
        ...options.settings,
    }
    let startOptions: SpeechRecorderStartOptions | undefined
    const start = vi.fn(async (next?: SpeechRecorderStartOptions) => {
        startOptions = next
        if (options.start) await options.start(next)
    })
    const stop = vi.fn(async (): Promise<SpeechRecordingResult> => AUDIO)
    const cancel = vi.fn(async (): Promise<void> => undefined)
    const isAvailable = vi.fn(options.isAvailable ?? (async () => true))
    const recorder: SpeechRecorderPort = { start, stop, cancel, isAvailable }
    const transcribe = options.transcriber
        ? vi.fn(options.transcriber)
        : vi.fn(async (_request: SpeechTranscriptionRequest): Promise<SpeechTranscriptionResult> => TRANSCRIPTION)
    const transcriber: SpeechTranscriberPort = { transcribe }
    const runtime = new SpeechRuntime({
        recorder,
        transcriber,
        readProfiles: options.readProfiles ?? (async () => profiles),
        ...(options.snapshotFrameLimit === undefined ? {} : { snapshotFrameLimit: options.snapshotFrameLimit }),
    })
    setSpeechRuntimeForTesting(runtime)
    const controller = {
        stateManager: {
            // Speech settings are global-only; an active Task snapshot must not shadow them.
            getGlobalSettingsKey: vi.fn(() => undefined),
            getCanonicalSettingsKey: vi.fn((key: string) => settings[key]),
        },
    } as unknown as Controller
    return {
        runtime,
        controller,
        settings,
        start,
        stop,
        cancel,
        isAvailable,
        transcribe,
        startOptions: () => startOptions,
    }
}

async function captureSpeechError(promise: Promise<unknown>): Promise<SpeechError> {
    try {
        await promise
    } catch (error) {
        expect(error).toBeInstanceOf(SpeechError)
        return error as SpeechError
    }
    throw new Error("Expected the promise to reject with a SpeechError.")
}

function flushEvents(): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, 0))
}

async function subscribeEvents(controller: Controller, events: SpeechInputEvent[]): Promise<void> {
    await subscribeToSpeechInput(controller, EmptyRequest.create(), async (event) => {
        events.push(event)
    })
}

afterEach(() => {
    setSpeechRuntimeForTesting(undefined)
})

describe("SpeechService profile listing", () => {
    it("lists only usable speech profiles with the resolved selection and enabled flag", async () => {
        const fixture = createFixture({
            profiles: [
                speechProfile(),
                speechProfile({ id: "speech-2", name: "Second Speech", apiKey: "second-key" }),
                speechProfile({ id: "disabled", enabled: false }),
                speechProfile({ id: "act-only", usedFor: ["act", "plan", "subagents"] }),
                speechProfile({ id: "unregistered", provider: "openai" }),
            ],
            settings: { speechProfileId: "speech-2" },
        })

        const response = await listSpeechProfiles(fixture.controller, EmptyRequest.create())

        expect(response.enabled).toBe(true)
        expect(response.recorderAvailable).toBe(true)
        expect(response.selectedProfileId).toBe("speech-2")
        expect(response.profiles.map((profile) => profile.id)).toEqual(["speech-1", "speech-2"])
        expect(response.profiles[1]).toMatchObject({
            id: "speech-2",
            name: "Second Speech",
            provider: "deepseek",
            providerDisplayName: "DeepSeek",
        })

        fixture.settings.speechProfileId = "missing"
        const fallback = await listSpeechProfiles(fixture.controller, EmptyRequest.create())
        expect(fallback.selectedProfileId).toBe("speech-1")

        fixture.settings.speechInputEnabled = false
        const disabled = await listSpeechProfiles(fixture.controller, EmptyRequest.create())
        expect(disabled.enabled).toBe(false)
    })

    it("reports the recorder unavailable when the availability probe fails or throws", async () => {
        const unavailable = createFixture({ isAvailable: async () => false })
        const response = await listSpeechProfiles(unavailable.controller, EmptyRequest.create())
        expect(response.recorderAvailable).toBe(false)
        expect(unavailable.isAvailable).toHaveBeenCalledTimes(1)

        const throwing = createFixture({
            isAvailable: async () => {
                throw new Error("native probe failed")
            },
        })
        const failed = await listSpeechProfiles(throwing.controller, EmptyRequest.create())
        expect(failed.recorderAvailable).toBe(false)
    })

    it("reports a readable error when profiles cannot be read without exposing credentials", async () => {
        const fixture = createFixture({
            readProfiles: async () => {
                throw new Error(`EACCES reading profile file with ${SECRET_KEY}`)
            },
        })

        const listError = await captureSpeechError(listSpeechProfiles(fixture.controller, EmptyRequest.create()))
        expect(listError.code).toBe("provider_error")
        expect(listError.message).toBe("Speech profiles could not be loaded.")
        expect(listError.message).not.toContain(SECRET_KEY)

        const startError = await captureSpeechError(startSpeechInput(fixture.controller, EmptyRequest.create()))
        expect(startError.code).toBe("provider_error")
        expect(startError.message).not.toContain(SECRET_KEY)
    })
})

describe("SpeechService recording lifecycle", () => {
    it("starts with the resolved profile and streams bounded level frames with snapshot recovery", async () => {
        const fixture = createFixture({ snapshotFrameLimit: 2 })
        const events: SpeechInputEvent[] = []
        await subscribeEvents(fixture.controller, events)
        expect(events).toHaveLength(1)
        expect(events[0]).toMatchObject({
            state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
            snapshot: true,
            frames: [],
        })

        const started = await startSpeechInput(fixture.controller, EmptyRequest.create())
        expect(started.state).toBe(SpeechInputState.SPEECH_INPUT_STATE_RECORDING)
        expect(started.profileId).toBe("speech-1")
        expect(started.snapshot).toBe(true)
        expect(fixture.runtime.isActive()).toBe(true)
        await flushEvents()

        const callbacks = fixture.startOptions()
        expect(callbacks).toBeDefined()
        callbacks?.onLevelFrame?.({ offsetMs: 0, levelDb: -20 })
        callbacks?.onLevelFrame?.({ offsetMs: 100, levelDb: -31.5 })
        callbacks?.onLevelFrame?.({ offsetMs: 200, levelDb: -44 })
        await flushEvents()

        const frameEvents = events.filter((event) => event.frame !== undefined)
        expect(frameEvents.map((event) => event.frame)).toEqual([
            { offsetMs: 0, levelDb: -20 },
            { offsetMs: 100, levelDb: -31.5 },
            { offsetMs: 200, levelDb: -44 },
        ])
        expect(frameEvents.every((event) => event.snapshot === false)).toBe(true)
        expect(frameEvents.every((event) => event.profileId === "speech-1")).toBe(true)
        expect(frameEvents.every((event) => event.state === SpeechInputState.SPEECH_INPUT_STATE_RECORDING)).toBe(true)

        // A reconnecting subscriber receives only the bounded recent frame window.
        const reconnectEvents: SpeechInputEvent[] = []
        await subscribeEvents(fixture.controller, reconnectEvents)
        expect(reconnectEvents).toHaveLength(1)
        expect(reconnectEvents[0].state).toBe(SpeechInputState.SPEECH_INPUT_STATE_RECORDING)
        expect(reconnectEvents[0].profileId).toBe("speech-1")
        expect(reconnectEvents[0].snapshot).toBe(true)
        expect(reconnectEvents[0].frames).toEqual([
            { offsetMs: 100, levelDb: -31.5 },
            { offsetMs: 200, levelDb: -44 },
        ])

        callbacks?.onAutoStop?.()
        await flushEvents()
        expect(events.at(-1)).toMatchObject({
            state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
            autoStopped: true,
            profileId: "speech-1",
        })
        expect(fixture.runtime.isActive()).toBe(true)
        await cancelSpeechInput(fixture.controller, EmptyRequest.create())
    })

    it("stops the recorder, transcribes trimmed audio and returns text with usage", async () => {
        const fixture = createFixture()
        const events: SpeechInputEvent[] = []
        await subscribeEvents(fixture.controller, events)
        await startSpeechInput(fixture.controller, EmptyRequest.create())
        await flushEvents()

        const response = await stopSpeechInput(fixture.controller, EmptyRequest.create())
        await flushEvents()

        expect(response.text).toBe("hello world")
        expect(response.requestId).toBe("req-1")
        expect(response.usage).toMatchObject({
            audioDurationMs: 3200,
            billedSeconds: 4,
            currency: "CNY",
            pricePerHour: 0.78,
        })
        expect(response.usage?.amount).toBeCloseTo((4 * 0.78) / 3600, 12)

        expect(fixture.stop).toHaveBeenCalledOnce()
        expect(fixture.transcribe).toHaveBeenCalledOnce()
        const request = fixture.transcribe.mock.calls[0][0]
        expect(request.audio).toMatchObject({
            format: "wav",
            durationMs: 3200,
            filename: "speech.wav",
            mimeType: "audio/wav",
        })
        expect(request.audio.bytes).toEqual(AUDIO.bytes)
        expect(request.preferredProfileId).toBe("speech-1")
        expect(request.signal).toBeInstanceOf(AbortSignal)

        expect(fixture.runtime.isActive()).toBe(false)
        expect(events.map((event) => event.state)).toEqual([
            SpeechInputState.SPEECH_INPUT_STATE_IDLE,
            SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
            SpeechInputState.SPEECH_INPUT_STATE_TRANSCRIBING,
            SpeechInputState.SPEECH_INPUT_STATE_IDLE,
        ])
        expect(events.at(-1)).toMatchObject({ snapshot: true, frames: [] })

        await captureSpeechError(stopSpeechInput(fixture.controller, EmptyRequest.create()))
    })

    it("propagates readable transcription failures without exposing the profile key and clears the session", async () => {
        const fixture = createFixture({
            transcriber: async () => {
                throw new SpeechError({
                    code: "unauthorized",
                    message: "DeepSeek speech authorization failed.",
                    retryable: false,
                })
            },
        })
        await startSpeechInput(fixture.controller, EmptyRequest.create())

        const error = await captureSpeechError(stopSpeechInput(fixture.controller, EmptyRequest.create()))
        expect(error.code).toBe("unauthorized")
        expect(error.message).toBe("DeepSeek speech authorization failed.")
        expect(error.message).not.toContain(SECRET_KEY)
        expect(fixture.runtime.isActive()).toBe(false)

        // The failed session is fully cleared, so a fresh recording can start.
        const restarted = await startSpeechInput(fixture.controller, EmptyRequest.create())
        expect(restarted.state).toBe(SpeechInputState.SPEECH_INPUT_STATE_RECORDING)
        await cancelSpeechInput(fixture.controller, EmptyRequest.create())
    })

    it("cancels recording, releases the recorder and broadcasts the idle snapshot", async () => {
        const fixture = createFixture()
        const events: SpeechInputEvent[] = []
        await subscribeEvents(fixture.controller, events)
        await startSpeechInput(fixture.controller, EmptyRequest.create())
        await flushEvents()

        await cancelSpeechInput(fixture.controller, EmptyRequest.create())
        await flushEvents()

        expect(fixture.cancel).toHaveBeenCalledOnce()
        expect(fixture.runtime.isActive()).toBe(false)
        expect(events.at(-1)).toMatchObject({
            state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
            snapshot: true,
            frames: [],
        })
        const error = await captureSpeechError(stopSpeechInput(fixture.controller, EmptyRequest.create()))
        expect(error.code).toBe("provider_error")
        expect(error.message).toBe("No speech recording is in progress.")

        // Cancelling while idle is a no-op.
        await cancelSpeechInput(fixture.controller, EmptyRequest.create())
    })

    it("cancels an in-flight transcription and waits for cleanup before allowing a new start", async () => {
        const pending = vi.fn(
            (request: SpeechTranscriptionRequest) =>
                new Promise<SpeechTranscriptionResult>((_resolve, reject) => {
                    request.signal?.addEventListener("abort", () => {
                        reject(
                            new SpeechError({
                                code: "cancelled",
                                message: "Speech transcription was cancelled.",
                                retryable: false,
                            }),
                        )
                    })
                }),
        )
        const fixture = createFixture({ transcriber: pending })
        await startSpeechInput(fixture.controller, EmptyRequest.create())
        const outcome = stopSpeechInput(fixture.controller, EmptyRequest.create()).then(
            () => undefined,
            (error: unknown) => error,
        )
        await vi.waitFor(() => expect(pending).toHaveBeenCalled())

        await cancelSpeechInput(fixture.controller, EmptyRequest.create())
        const error = await outcome
        expect(error).toBeInstanceOf(SpeechError)
        expect((error as SpeechError).code).toBe("cancelled")
        expect(fixture.runtime.isActive()).toBe(false)

        const restarted = await startSpeechInput(fixture.controller, EmptyRequest.create())
        expect(restarted.state).toBe(SpeechInputState.SPEECH_INPUT_STATE_RECORDING)
        await cancelSpeechInput(fixture.controller, EmptyRequest.create())
    })

    it("aborts a recording after a recorder failure and broadcasts the error snapshot", async () => {
        const fixture = createFixture()
        const events: SpeechInputEvent[] = []
        await subscribeEvents(fixture.controller, events)
        await startSpeechInput(fixture.controller, EmptyRequest.create())
        await flushEvents()

        fixture.startOptions()?.onFailure?.(
            new SpeechError({
                code: "payload_too_large",
                message: "Speech recording exceeds the maximum size.",
                retryable: false,
            }),
        )
        await vi.waitFor(() => expect(events.some((event) => event.error !== undefined)).toBe(true))

        expect(fixture.cancel).toHaveBeenCalledOnce()
        expect(fixture.runtime.isActive()).toBe(false)
        const failureEvent = events.find((event) => event.error !== undefined)
        expect(failureEvent).toMatchObject({
            state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
            snapshot: true,
            error: {
                code: "payload_too_large",
                message: "Speech recording exceeds the maximum size.",
            },
        })

        const reconnectEvents: SpeechInputEvent[] = []
        await subscribeEvents(fixture.controller, reconnectEvents)
        expect(reconnectEvents[0]).toMatchObject({
            state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
            snapshot: true,
            frames: [],
        })
        const error = await captureSpeechError(stopSpeechInput(fixture.controller, EmptyRequest.create()))
        expect(error.message).toBe("No speech recording is in progress.")
    })

    it("rejects start when disabled, without a usable profile, when busy or when recorder startup fails", async () => {
        const disabled = createFixture({ settings: { speechInputEnabled: false } })
        const disabledError = await captureSpeechError(startSpeechInput(disabled.controller, EmptyRequest.create()))
        expect(disabledError.code).toBe("provider_error")
        expect(disabledError.message).toBe("Speech input is disabled in settings.")
        expect(disabled.start).not.toHaveBeenCalled()

        const noProfile = createFixture({
            profiles: [speechProfile({ usedFor: ["act", "plan"] })],
        })
        const unavailable = await captureSpeechError(startSpeechInput(noProfile.controller, EmptyRequest.create()))
        expect(unavailable.code).toBe("profile_unavailable")
        expect(unavailable.message).toBe(
            "No enabled API Profile with the speech purpose and a registered speech provider is available.",
        )
        expect(noProfile.start).not.toHaveBeenCalled()

        const busy = createFixture()
        await startSpeechInput(busy.controller, EmptyRequest.create())
        const busyError = await captureSpeechError(startSpeechInput(busy.controller, EmptyRequest.create()))
        expect(busyError.code).toBe("provider_error")
        expect(busyError.message).toBe("A speech recording is already in progress.")
        expect(busy.start).toHaveBeenCalledOnce()
        await cancelSpeechInput(busy.controller, EmptyRequest.create())

        const failing = createFixture({
            start: async () => {
                throw new SpeechError({
                    code: "recorder_unavailable",
                    message: "No audio input device is available.",
                    retryable: false,
                })
            },
        })
        const startupError = await captureSpeechError(startSpeechInput(failing.controller, EmptyRequest.create()))
        expect(startupError.code).toBe("recorder_unavailable")
        expect(startupError.message).toBe("No audio input device is available.")
        expect(startupError.message).not.toContain(SECRET_KEY)
        expect(failing.runtime.isActive()).toBe(false)
    })
})

describe("Speech settings persistence and proto contract", () => {
    it("persists speechInputEnabled and trims or clears speechProfileId through updateSettings", async () => {
        const setGlobalState = vi.fn()
        const flushPendingState = vi.fn(async () => undefined)
        const configureGlobalComponents = vi.fn(async () => undefined)
        const postStateToWebview = vi.fn(async () => undefined)
        const controller = {
            stateManager: {
                setGlobalState,
                flushPendingState,
                getGlobalSettingsKey: vi.fn(() => undefined),
            },
            configureGlobalComponents,
            postStateToWebview,
            task: undefined,
        } as unknown as Controller

        await updateSettings(
            controller,
            UpdateSettingsRequest.create({ speechInputEnabled: true, speechProfileId: "  speech-2  " }),
        )

        expect(setGlobalState).toHaveBeenCalledWith("speechInputEnabled", true)
        expect(setGlobalState).toHaveBeenCalledWith("speechProfileId", "speech-2")
        expect(flushPendingState).toHaveBeenCalledOnce()
        expect(configureGlobalComponents).toHaveBeenCalledOnce()
        expect(postStateToWebview).toHaveBeenCalledOnce()

        setGlobalState.mockClear()
        await updateSettings(controller, UpdateSettingsRequest.create({ speechProfileId: "" }))
        expect(setGlobalState).toHaveBeenCalledWith("speechProfileId", undefined)
    })

    it("keeps the generated proto fields at their assigned numbers and round-trips values", () => {
        const requestBytes = UpdateSettingsRequest.encode(UpdateSettingsRequest.create({ speechInputEnabled: true })).finish()
        expect(Array.from(requestBytes)).toEqual([0xd0, 0x04, 0x01])
        const profileIdBytes = UpdateSettingsRequest.encode(UpdateSettingsRequest.create({ speechProfileId: "p" })).finish()
        expect(Array.from(profileIdBytes)).toEqual([0xda, 0x04, 0x01, 0x70])
        const decodedRequest = UpdateSettingsRequest.decode(
            UpdateSettingsRequest.encode(
                UpdateSettingsRequest.create({ speechInputEnabled: true, speechProfileId: "p" }),
            ).finish(),
        )
        expect(decodedRequest.speechInputEnabled).toBe(true)
        expect(decodedRequest.speechProfileId).toBe("p")

        expect(Array.from(Settings.encode(Settings.create({ speechInputEnabled: true })).finish())).toEqual([0xc0, 0x10, 0x01])
        expect(Array.from(Settings.encode(Settings.create({ speechProfileId: "p" })).finish())).toEqual([0xca, 0x10, 0x01, 0x70])
        const decodedSettings = Settings.decode(
            Settings.encode(Settings.create({ speechInputEnabled: true, speechProfileId: "p" })).finish(),
        )
        expect(decodedSettings.speechInputEnabled).toBe(true)
        expect(decodedSettings.speechProfileId).toBe("p")

        const response = SpeechTranscriptionResponse.create({
            text: "hi",
            requestId: "req-9",
            usage: {
                audioDurationMs: 3200,
                billedSeconds: 4,
                amount: 0.000866666,
                currency: "CNY",
                pricePerHour: 0.78,
            },
        })
        const decodedResponse = SpeechTranscriptionResponse.decode(SpeechTranscriptionResponse.encode(response).finish())
        expect(decodedResponse).toEqual(response)

        const event = SpeechInputEvent.create({
            state: SpeechInputState.SPEECH_INPUT_STATE_TRANSCRIBING,
            profileId: "speech-1",
            frames: [{ offsetMs: 0, levelDb: -20 }],
            frame: { offsetMs: 100, levelDb: -30 },
            error: { code: "provider_error", message: "failed" },
            snapshot: true,
            autoStopped: true,
        })
        const decodedEvent = SpeechInputEvent.decode(SpeechInputEvent.encode(event).finish())
        expect(decodedEvent).toEqual(event)
    })
})
