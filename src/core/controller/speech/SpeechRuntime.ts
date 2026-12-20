import { readApiProfilesFresh } from "@core/controller/file/getApiProfiles"
import type { Controller } from "@core/controller/index"
import { SpeechError, type SpeechTranscriptionResult } from "@core/speech/contracts"
import { DeepSeekSpeechProvider } from "@core/speech/providers/deepseek"
import { SpeechProfileResolver } from "@core/speech/SpeechProfileResolver"
import { SpeechProviderRegistry } from "@core/speech/SpeechProviderRegistry"
import type { SpeechRecorderStartOptions, SpeechRecordingResult } from "@core/speech/SpeechRecorder"
import { SpeechRecorder } from "@core/speech/SpeechRecorder"
import { type SpeechTranscriptionRequest, SpeechTranscriptionService } from "@core/speech/SpeechTranscriptionService"
import type { ApiProfile } from "@shared/proto/dline/profile"
import {
    SpeechInputEvent,
    SpeechInputState,
    SpeechLevelFrame,
    SpeechProfilesResponse,
    SpeechTranscriptionResponse,
    SpeechUsage,
} from "@shared/proto/dline/speech"
import { Logger } from "@shared/services/Logger"
import type { SpeechLevelFrame as AudioLevelFrame } from "@shared/speech/audio-level"

/** Bound on the reconnect snapshot; the Webview keeps its own adaptive history window. */
const SPEECH_SNAPSHOT_FRAME_LIMIT = 150

export type SpeechEventSink = (event: SpeechInputEvent, isLast?: boolean, sequenceNumber?: number) => Promise<void>

export interface SpeechRecorderPort {
    start(options?: SpeechRecorderStartOptions): Promise<void>
    stop(): Promise<SpeechRecordingResult>
    cancel(): Promise<void>
    /** Whether the host can currently open an audio input device. */
    isAvailable(): Promise<boolean>
}

export interface SpeechTranscriberPort {
    transcribe(request: SpeechTranscriptionRequest): Promise<SpeechTranscriptionResult>
}

export type SpeechProfilesReader = () => Promise<ApiProfile[]>

export interface SpeechRuntimeOptions {
    readonly registry?: SpeechProviderRegistry
    readonly recorder?: SpeechRecorderPort
    readonly transcriber?: SpeechTranscriberPort
    readonly readProfiles?: SpeechProfilesReader
    readonly snapshotFrameLimit?: number
}

interface SpeechSession {
    readonly profileId: string
    readonly abortController: AbortController
    readonly done: Promise<void>
    resolveDone: () => void
    phase: "recording" | "transcribing"
}

function createSession(profileId: string): SpeechSession {
    let resolveDone: () => void = () => undefined
    const done = new Promise<void>((resolve) => {
        resolveDone = resolve
    })
    return {
        profileId,
        abortController: new AbortController(),
        done,
        resolveDone,
        phase: "recording",
    }
}

function createDefaultRegistry(): SpeechProviderRegistry {
    const registry = new SpeechProviderRegistry()
    registry.register(new DeepSeekSpeechProvider())
    return registry
}

/**
 * Single host-side speech session controller shared by every Controller in the
 * extension host: one physical microphone may record at a time, while each
 * Webview may subscribe to the session stream and recover from a snapshot.
 */
export class SpeechRuntime {
    private readonly registry: SpeechProviderRegistry
    private readonly resolver: SpeechProfileResolver
    private readonly recorder: SpeechRecorderPort
    private readonly transcriber: SpeechTranscriberPort
    private readonly readProfiles: SpeechProfilesReader
    private readonly snapshotFrameLimit: number
    private readonly subscribers = new Set<SpeechEventSink>()
    private sendChain: Promise<void> = Promise.resolve()
    private session?: SpeechSession
    private frames: SpeechLevelFrame[] = []

    constructor(options: SpeechRuntimeOptions = {}) {
        this.registry = options.registry ?? createDefaultRegistry()
        this.resolver = new SpeechProfileResolver(this.registry)
        this.recorder = options.recorder ?? new SpeechRecorder()
        this.transcriber = options.transcriber ?? new SpeechTranscriptionService({ registry: this.registry })
        this.readProfiles = options.readProfiles ?? readApiProfilesFresh
        this.snapshotFrameLimit = options.snapshotFrameLimit ?? SPEECH_SNAPSHOT_FRAME_LIMIT
    }

    isActive(): boolean {
        return this.session !== undefined
    }

    async listProfiles(controller: Controller): Promise<SpeechProfilesResponse> {
        const profiles = await this.loadProfiles()
        const available = this.resolver.listAvailable(profiles)
        const preferredProfileId = controller.stateManager.getCanonicalSettingsKey("speechProfileId")
        const selected = this.resolver.resolveAvailable(profiles, preferredProfileId)
        const response = SpeechProfilesResponse.create({
            profiles: available.map((profile) => ({
                id: profile.id,
                name: profile.name,
                provider: profile.provider,
                providerDisplayName: this.registry.get(profile.provider)?.displayName ?? profile.provider,
            })),
            enabled: controller.stateManager.getCanonicalSettingsKey("speechInputEnabled") === true,
            recorderAvailable: await this.recorderAvailable(),
        })
        if (selected) response.selectedProfileId = selected.profileId
        return response
    }

    async subscribe(sink: SpeechEventSink): Promise<() => void> {
        this.subscribers.add(sink)
        await this.enqueueTo([sink], this.snapshotEvent())
        return () => {
            this.subscribers.delete(sink)
        }
    }

    async start(controller: Controller): Promise<SpeechInputEvent> {
        if (controller.stateManager.getCanonicalSettingsKey("speechInputEnabled") !== true) {
            throw new SpeechError({
                code: "provider_error",
                message: "Speech input is disabled in settings.",
                retryable: false,
            })
        }
        if (this.session) {
            throw new SpeechError({
                code: "provider_error",
                message:
                    this.session.phase === "transcribing"
                        ? "A speech transcription is already in progress."
                        : "A speech recording is already in progress.",
                retryable: false,
            })
        }
        const profiles = await this.loadProfiles()
        const preferredProfileId = controller.stateManager.getCanonicalSettingsKey("speechProfileId")
        const resolved = this.resolver.resolve(profiles, preferredProfileId)
        this.frames = []
        const session = createSession(resolved.profileId)
        try {
            await this.recorder.start({
                onLevelFrame: (frame: AudioLevelFrame) => this.handleLevelFrame(session, frame),
                onAutoStop: () => this.handleAutoStop(session),
                onFailure: (error) => {
                    void this.handleRecorderFailure(session, error)
                },
            })
        } catch (error) {
            throw normalizeSpeechError(error)
        }
        this.session = session
        const event = this.snapshotEvent()
        void this.broadcast(event)
        return event
    }

    async stop(): Promise<SpeechTranscriptionResponse> {
        const session = this.session
        if (!session) {
            throw new SpeechError({
                code: "provider_error",
                message: "No speech recording is in progress.",
                retryable: false,
            })
        }
        if (session.phase === "transcribing") {
            throw new SpeechError({
                code: "provider_error",
                message: "A speech transcription is already in progress.",
                retryable: false,
            })
        }
        session.phase = "transcribing"
        void this.broadcast(this.snapshotEvent())
        try {
            const audio = await this.recorder.stop()
            const profiles = await this.loadProfiles()
            const result = await this.transcriber.transcribe({
                profiles,
                audio: {
                    format: "wav",
                    bytes: audio.bytes,
                    durationMs: audio.durationMs,
                    filename: "speech.wav",
                    mimeType: audio.mimeType,
                },
                preferredProfileId: session.profileId,
                signal: session.abortController.signal,
            })
            return toTranscriptionResponse(result)
        } catch (error) {
            throw normalizeSpeechError(error, session.abortController.signal)
        } finally {
            this.finishSession(session)
        }
    }

    async cancel(): Promise<void> {
        const session = this.session
        if (!session) return
        session.abortController.abort()
        if (session.phase === "recording") {
            try {
                await this.recorder.cancel()
            } finally {
                this.finishSession(session)
            }
            return
        }
        // The stop handler owns session cleanup while transcribing; wait until
        // it observes the abort so a following start cannot collide with it.
        await session.done
    }

    private async recorderAvailable(): Promise<boolean> {
        if (this.session) return true
        try {
            return await this.recorder.isAvailable()
        } catch (error) {
            Logger.warn("[Speech] Recorder availability probe failed:", error)
            return false
        }
    }

    private async loadProfiles(): Promise<ApiProfile[]> {
        try {
            return await this.readProfiles()
        } catch (error) {
            Logger.warn("[Speech] Failed to read API Profiles:", error)
            throw new SpeechError({
                code: "provider_error",
                message: "Speech profiles could not be loaded.",
                retryable: false,
            })
        }
    }

    private handleLevelFrame(session: SpeechSession, frame: AudioLevelFrame): void {
        if (this.session !== session || session.phase !== "recording") return
        const levelFrame = SpeechLevelFrame.create({ offsetMs: frame.offsetMs, levelDb: frame.levelDb })
        this.frames.push(levelFrame)
        if (this.frames.length > this.snapshotFrameLimit) {
            this.frames.splice(0, this.frames.length - this.snapshotFrameLimit)
        }
        const event = SpeechInputEvent.create({
            state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
            frame: { offsetMs: levelFrame.offsetMs, levelDb: levelFrame.levelDb },
        })
        event.profileId = session.profileId
        void this.broadcast(event)
    }

    private handleAutoStop(session: SpeechSession): void {
        if (this.session !== session || session.phase !== "recording") return
        const event = SpeechInputEvent.create({
            state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
            autoStopped: true,
        })
        event.profileId = session.profileId
        void this.broadcast(event)
    }

    private async handleRecorderFailure(session: SpeechSession, error: SpeechError): Promise<void> {
        if (this.session !== session || session.phase !== "recording") return
        try {
            await this.recorder.cancel()
        } catch {
            // Cleanup failures must not hide the recording failure.
        }
        if (this.session !== session) return
        this.finishSession(session)
        const event = SpeechInputEvent.create({
            state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
            snapshot: true,
            error: { code: error.code, message: error.message },
        })
        void this.broadcast(event)
    }

    private finishSession(session: SpeechSession): void {
        if (this.session !== session) return
        this.session = undefined
        this.frames = []
        session.resolveDone()
        void this.broadcast(this.snapshotEvent())
    }

    private snapshotEvent(): SpeechInputEvent {
        const event = SpeechInputEvent.create({
            state: this.currentState(),
            frames: this.frames.map((frame) => ({ offsetMs: frame.offsetMs, levelDb: frame.levelDb })),
            snapshot: true,
        })
        if (this.session) event.profileId = this.session.profileId
        return event
    }

    private currentState(): SpeechInputState {
        if (!this.session) return SpeechInputState.SPEECH_INPUT_STATE_IDLE
        return this.session.phase === "transcribing"
            ? SpeechInputState.SPEECH_INPUT_STATE_TRANSCRIBING
            : SpeechInputState.SPEECH_INPUT_STATE_RECORDING
    }

    private broadcast(event: SpeechInputEvent): Promise<void> {
        return this.enqueueTo(this.subscribers, event)
    }

    private enqueueTo(sinks: Iterable<SpeechEventSink>, event: SpeechInputEvent): Promise<void> {
        const next = this.sendChain.then(async () => {
            for (const sink of [...sinks]) {
                try {
                    await sink(event, false)
                } catch (error) {
                    this.subscribers.delete(sink)
                    Logger.warn("[Speech] Dropped a speech input subscriber after a failed send:", error)
                }
            }
        })
        this.sendChain = next.catch(() => undefined)
        return next
    }
}

function toTranscriptionResponse(result: SpeechTranscriptionResult): SpeechTranscriptionResponse {
    const response = SpeechTranscriptionResponse.create({ text: result.text })
    if (result.requestId !== undefined) response.requestId = result.requestId
    if (result.usage) {
        response.usage = SpeechUsage.create({
            audioDurationMs: result.usage.audioDurationMs,
            billedSeconds: result.usage.billedSeconds,
            amount: result.usage.amount,
            currency: result.usage.currency,
            pricePerHour: result.usage.pricePerHour,
        })
    }
    return response
}

function normalizeSpeechError(error: unknown, signal?: AbortSignal): SpeechError {
    if (signal?.aborted) {
        return new SpeechError({
            code: "cancelled",
            message: "Speech input was cancelled.",
            retryable: false,
        })
    }
    if (error instanceof SpeechError) return error
    Logger.warn("[Speech] Unexpected speech runtime failure:", error)
    return new SpeechError({
        code: "provider_error",
        message: "Speech input failed.",
        retryable: false,
    })
}

let runtime: SpeechRuntime | undefined

export function getSpeechRuntime(): SpeechRuntime {
    runtime ??= new SpeechRuntime()
    return runtime
}

/** Replace the process-wide runtime in tests; pass undefined to restore lazy creation. */
export function setSpeechRuntimeForTesting(next: SpeechRuntime | undefined): void {
    runtime = next
}
