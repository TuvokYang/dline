import { randomUUID } from "node:crypto"
import { mkdir, rm, writeFile } from "node:fs/promises"
import { createRequire } from "node:module"
import path from "node:path"
import { Worker } from "node:worker_threads"
import { getDlineHomePath } from "@core/storage/disk"
import { Logger } from "@shared/services/Logger"
import {
    levelDbFromPcm,
    SPEECH_FRAME_DURATION_MS,
    SPEECH_FRAME_SAMPLES,
    SPEECH_MAX_BYTES,
    SPEECH_MAX_DURATION_MS,
    SPEECH_SAMPLE_RATE,
    SPEECH_WAV_HEADER_BYTES,
    type SpeechLevelFrame,
} from "@shared/speech/audio-level"
import { SpeechError } from "./contracts"
import { encodeWav, trimSilence } from "./SpeechSilenceTrimmer"

interface PvRecorderLike {
    start(): void
    stop(): void
    read(): Promise<Int16Array>
    release(): void
}

interface PvRecorderConstructor {
    new (frameLength: number, deviceIndex?: number): PvRecorderLike
    getAvailableDevices(): string[]
}

/** Serialized into an eval worker so the native read loop never blocks the extension host. */
function recorderWorkerMain(): void {
    const workerThreads = require("node:worker_threads") as {
        parentPort?: {
            postMessage(message: unknown, transferList?: readonly ArrayBuffer[]): void
            on(event: "message", listener: (message: unknown) => void): void
        }
        workerData?: { modulePath: string; frameLength: number; frameDurationMs: number; probe?: boolean }
    }
    const parentPort = workerThreads.parentPort
    const workerData = workerThreads.workerData
    if (!parentPort || !workerData) return

    let recorder: PvRecorderLike | undefined
    let stopping = false
    const postError = (reason: string, message: string, cause?: unknown) => {
        const detail = cause instanceof Error ? cause.message : typeof cause === "string" && cause ? cause : undefined
        parentPort.postMessage(detail ? { type: "error", reason, message, detail } : { type: "error", reason, message })
    }
    const stopRecorder = () => {
        if (!recorder) return
        const current = recorder
        recorder = undefined
        try {
            current.stop()
        } catch {
            // Stop errors still release the recorder below.
        }
        try {
            current.release()
        } catch {
            // Ignore release failures after the session has ended.
        }
    }

    const run = async () => {
        try {
            let moduleExports: { PvRecorder?: PvRecorderConstructor }
            try {
                moduleExports = require(workerData.modulePath) as { PvRecorder?: PvRecorderConstructor }
            } catch (error) {
                postError("unsupported_platform", "Speech recording module is not available.", error)
                return
            }
            const RecorderClass = moduleExports.PvRecorder ?? (moduleExports as unknown as PvRecorderConstructor)
            let devices: string[]
            try {
                devices = RecorderClass.getAvailableDevices()
            } catch (error) {
                postError("initialization_failed", "Failed to query audio input devices.", error)
                return
            }
            if (!Array.isArray(devices) || devices.length === 0) {
                postError("no_input_device", "No audio input device is available.")
                return
            }
            try {
                recorder = new RecorderClass(workerData.frameLength, -1)
                recorder.start()
            } catch (error) {
                postError("initialization_failed", "Speech recording could not start.", error)
                return
            }
            if (workerData.probe) {
                stopRecorder()
                parentPort.postMessage({ type: "started" })
                return
            }
            const stream = recorder
            parentPort.postMessage({ type: "started" })
            let frameIndex = 0
            parentPort.on("message", (message) => {
                const record = message as { type?: string } | null
                if (record?.type === "stop") {
                    stopping = true
                    try {
                        stream.stop()
                    } catch {
                        // Stop errors still release the recorder in finally.
                    }
                }
            })
            while (!stopping) {
                let frame: Int16Array
                try {
                    frame = await stream.read()
                } catch (error) {
                    if (stopping) break
                    postError("initialization_failed", "Audio input stopped unexpectedly.", error)
                    return
                }
                if (stopping) break
                const samples = Int16Array.from(frame)
                let sum = 0
                for (let index = 0; index < samples.length; index += 1) {
                    const value = samples[index]
                    sum += value * value
                }
                const rms = Math.sqrt(sum / Math.max(1, samples.length))
                const levelDb = rms <= 0 ? -100 : Math.max(-100, 20 * Math.log10(rms / 32768))
                parentPort.postMessage({ type: "frame", samples, offsetMs: frameIndex * workerData.frameDurationMs, levelDb }, [
                    samples.buffer,
                ])
                frameIndex += 1
            }
            parentPort.postMessage({ type: "stopped" })
        } catch (error) {
            if (!stopping) postError("initialization_failed", "Speech recording failed.", error)
        } finally {
            stopRecorder()
        }
    }
    void run()
}

function recorderWorkerSource(): string {
    return `(${recorderWorkerMain.toString()})()`
}

export interface SpeechRecorderStartOptions {
    readonly onLevelFrame?: (frame: SpeechLevelFrame) => void
    /** Fired when the 120 second recording cap stops the input automatically. */
    readonly onAutoStop?: () => void
    /** Fired when recording fails mid-session, for example when the size cap is crossed. */
    readonly onFailure?: (error: SpeechError) => void
}

export interface SpeechRecordingResult {
    readonly bytes: Uint8Array
    readonly mimeType: "audio/wav"
    readonly durationMs: number
}

export interface SpeechRecorderWorkerData {
    readonly modulePath: string
    readonly frameLength: number
    readonly frameDurationMs: number
    /** Probe mode initializes and releases the input device without streaming frames. */
    readonly probe?: boolean
}

export interface SpeechRecorderWorkerPort {
    on(event: "message" | "error" | "exit", listener: (payload: unknown) => void): unknown
    postMessage(message: unknown): void
    terminate(): Promise<number>
}

export interface SpeechRecorderOptions {
    readonly sampleRate?: number
    readonly frameLength?: number
    readonly maxDurationMs?: number
    readonly maxBytes?: number
    readonly tempDirectory?: string
    readonly workerFactory?: (workerData: SpeechRecorderWorkerData) => SpeechRecorderWorkerPort
    readonly startupTimeoutMs?: number
    readonly stopTimeoutMs?: number
}

interface RecordingSession {
    readonly worker: SpeechRecorderWorkerPort
    readonly startOptions: SpeechRecorderStartOptions
    readonly chunks: Int16Array[]
    totalSamples: number
    started: boolean
    stopRequested: boolean
    workerStopped: boolean
    reachedLimit: boolean
    terminated: boolean
    failure?: SpeechError
    startResolve?: () => void
    startReject?: (error: SpeechError) => void
    stopWaiters: Array<() => void>
}

type WorkerMessage =
    | { readonly type: "started" }
    | { readonly type: "frame"; readonly samples: Int16Array; readonly offsetMs: number; readonly levelDb: number }
    | { readonly type: "stopped" }
    | { readonly type: "error"; readonly reason: string; readonly detail?: string }

function isWorkerMessage(value: unknown): value is WorkerMessage {
    if (typeof value !== "object" || value === null) return false
    const record = value as Record<string, unknown>
    if (record.type === "started" || record.type === "stopped") return true
    if (record.type === "error") {
        return typeof record.reason === "string" && (record.detail === undefined || typeof record.detail === "string")
    }
    if (record.type === "frame") {
        return record.samples instanceof Int16Array && typeof record.offsetMs === "number" && typeof record.levelDb === "number"
    }
    return false
}

/** Host-side speech recorder; native capture runs in a worker and silence is trimmed before upload. */
export class SpeechRecorder {
    private readonly sampleRate: number
    private readonly frameLength: number
    private readonly maxDurationMs: number
    private readonly maxBytes: number
    private readonly tempDirectory?: string
    private readonly workerFactory?: (workerData: SpeechRecorderWorkerData) => SpeechRecorderWorkerPort
    private readonly startupTimeoutMs: number
    private readonly stopTimeoutMs: number
    private session?: RecordingSession

    constructor(options: SpeechRecorderOptions = {}) {
        this.sampleRate = options.sampleRate ?? SPEECH_SAMPLE_RATE
        this.frameLength = options.frameLength ?? SPEECH_FRAME_SAMPLES
        this.maxDurationMs = options.maxDurationMs ?? SPEECH_MAX_DURATION_MS
        this.maxBytes = options.maxBytes ?? SPEECH_MAX_BYTES
        this.tempDirectory = options.tempDirectory
        this.workerFactory = options.workerFactory
        this.startupTimeoutMs = options.startupTimeoutMs ?? 10_000
        this.stopTimeoutMs = options.stopTimeoutMs ?? 2_000
    }

    isRecording(): boolean {
        return this.session !== undefined
    }

    /**
     * Whether a recording could start now: the native module loads and an input
     * device opens. Probes in a throwaway worker so a broken audio backend never
     * reaches the extension host.
     */
    async isAvailable(): Promise<boolean> {
        if (this.session) return true
        let modulePath: string
        try {
            modulePath = this.resolveModulePath()
        } catch {
            return false
        }
        const workerData: SpeechRecorderWorkerData = {
            modulePath,
            frameLength: this.frameLength,
            frameDurationMs: SPEECH_FRAME_DURATION_MS,
            probe: true,
        }
        let worker: SpeechRecorderWorkerPort
        try {
            worker = this.spawnWorker(workerData)
        } catch {
            return false
        }
        return await new Promise<boolean>((resolve) => {
            let settled = false
            let timer: ReturnType<typeof setTimeout> | undefined
            const finish = (available: boolean) => {
                if (settled) return
                settled = true
                if (timer !== undefined) clearTimeout(timer)
                try {
                    void worker.terminate().catch(() => undefined)
                } catch {
                    // Termination is best-effort cleanup.
                }
                resolve(available)
            }
            timer = setTimeout(() => finish(false), this.startupTimeoutMs)
            worker.on("message", (message) => {
                if (!isWorkerMessage(message)) return
                if (message.type === "started") {
                    finish(true)
                    return
                }
                if (message.type === "error") {
                    if (message.detail) Logger.warn(`[Speech] Recorder probe failed (${message.reason}): ${message.detail}`)
                    finish(false)
                }
            })
            worker.on("error", () => finish(false))
            worker.on("exit", () => finish(false))
        })
    }

    async start(options: SpeechRecorderStartOptions = {}): Promise<void> {
        if (this.session) {
            throw new SpeechError({
                code: "provider_error",
                message: "A speech recording is already in progress.",
                retryable: false,
            })
        }
        const workerData: SpeechRecorderWorkerData = {
            modulePath: this.resolveModulePath(),
            frameLength: this.frameLength,
            frameDurationMs: SPEECH_FRAME_DURATION_MS,
        }
        let worker: SpeechRecorderWorkerPort
        try {
            worker = this.spawnWorker(workerData)
        } catch {
            throw recorderUnavailable("initialization_failed")
        }
        const session: RecordingSession = {
            worker,
            startOptions: options,
            chunks: [],
            totalSamples: 0,
            started: false,
            stopRequested: false,
            workerStopped: false,
            reachedLimit: false,
            terminated: false,
            stopWaiters: [],
        }
        this.session = session
        const started = new Promise<void>((resolve, reject) => {
            const timer = setTimeout(() => {
                reject(recorderUnavailable("initialization_failed"))
            }, this.startupTimeoutMs)
            session.startResolve = () => {
                clearTimeout(timer)
                resolve()
            }
            session.startReject = (error) => {
                clearTimeout(timer)
                reject(error)
            }
        })
        worker.on("message", (message) => this.handleMessage(session, message))
        worker.on("error", () => this.handleWorkerFailure(session))
        worker.on("exit", () => this.handleWorkerExit(session))
        try {
            await started
        } catch (error) {
            this.clearStartWaiters(session)
            this.session = undefined
            await this.terminateWorker(session)
            throw error
        }
    }

    async stop(): Promise<SpeechRecordingResult> {
        const session = this.session
        if (!session) {
            throw new SpeechError({
                code: "provider_error",
                message: "No speech recording is in progress.",
                retryable: false,
            })
        }
        try {
            this.requestStop(session)
            await this.waitForWorkerStop(session)
            if (session.failure) throw session.failure
            const pcm = concatChunks(session.chunks, session.totalSamples)
            const trimmed = trimSilence(pcm, this.sampleRate)
            const bytes = encodeWav(trimmed.pcm, this.sampleRate)
            await this.writeAndRemoveTempWav(bytes)
            return { bytes, mimeType: "audio/wav", durationMs: trimmed.durationMs }
        } finally {
            this.session = undefined
            this.clearStartWaiters(session)
            await this.terminateWorker(session)
        }
    }

    async cancel(): Promise<void> {
        const session = this.session
        if (!session) return
        this.session = undefined
        const cancelled = new SpeechError({
            code: "cancelled",
            message: "Speech recording was cancelled.",
            retryable: false,
        })
        session.startReject?.(cancelled)
        this.clearStartWaiters(session)
        this.requestStop(session)
        await this.terminateWorker(session)
    }

    private handleMessage(session: RecordingSession, raw: unknown): void {
        if (this.session !== session || !isWorkerMessage(raw)) return
        if (raw.type === "started") {
            session.started = true
            session.startResolve?.()
            session.startResolve = undefined
            session.startReject = undefined
            return
        }
        if (raw.type === "error") {
            const error = recorderUnavailable(raw.reason, raw.detail)
            if (!session.started) {
                session.startReject?.(error)
                session.startReject = undefined
                return
            }
            this.failSession(session, error)
            return
        }
        if (raw.type === "stopped") {
            session.workerStopped = true
            this.resolveStopWaiters(session)
            return
        }
        if (!session.started || session.failure) return
        const maxSamples = Math.max(1, Math.floor((this.maxDurationMs / 1000) * this.sampleRate))
        const remaining = maxSamples - session.totalSamples
        if (remaining <= 0) {
            this.triggerAutoStop(session)
            return
        }
        const append = raw.samples.length > remaining ? raw.samples.subarray(0, remaining) : raw.samples
        if (append.length > 0) {
            session.chunks.push(append)
            session.totalSamples += append.length
            session.startOptions.onLevelFrame?.({
                offsetMs: raw.offsetMs,
                levelDb: append.length === raw.samples.length ? raw.levelDb : levelDbFromPcm(append),
            })
        }
        if (SPEECH_WAV_HEADER_BYTES + session.totalSamples * 2 > this.maxBytes) {
            this.failSession(
                session,
                new SpeechError({
                    code: "payload_too_large",
                    message: "Speech recording exceeds the maximum size.",
                    retryable: false,
                }),
            )
            return
        }
        if (raw.samples.length > remaining || session.totalSamples >= maxSamples) this.triggerAutoStop(session)
    }

    private handleWorkerFailure(session: RecordingSession): void {
        if (this.session !== session) return
        const error = recorderUnavailable("initialization_failed")
        if (!session.started) {
            session.startReject?.(error)
            session.startReject = undefined
            return
        }
        this.failSession(session, error)
    }

    private handleWorkerExit(session: RecordingSession): void {
        session.workerStopped = true
        this.resolveStopWaiters(session)
        if (this.session !== session) return
        if (!session.started) {
            session.startReject?.(recorderUnavailable("initialization_failed"))
            session.startReject = undefined
            return
        }
        if (!session.stopRequested && !session.reachedLimit && !session.failure) {
            this.failSession(session, recorderUnavailable("initialization_failed"))
        }
    }

    private failSession(session: RecordingSession, error: SpeechError): void {
        if (session.failure) return
        session.failure = error
        this.requestStop(session)
        session.startOptions.onFailure?.(error)
    }

    private triggerAutoStop(session: RecordingSession): void {
        if (session.reachedLimit) return
        session.reachedLimit = true
        this.requestStop(session)
        session.startOptions.onAutoStop?.()
    }

    private requestStop(session: RecordingSession): void {
        if (session.stopRequested) return
        session.stopRequested = true
        try {
            session.worker.postMessage({ type: "stop" })
        } catch {
            session.workerStopped = true
        }
    }

    private async waitForWorkerStop(session: RecordingSession): Promise<void> {
        if (session.workerStopped) return
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, this.stopTimeoutMs)
            session.stopWaiters.push(() => {
                clearTimeout(timer)
                resolve()
            })
        })
    }

    private resolveStopWaiters(session: RecordingSession): void {
        const waiters = session.stopWaiters.splice(0)
        for (const resolve of waiters) resolve()
    }

    private clearStartWaiters(session: RecordingSession): void {
        session.startResolve = undefined
        session.startReject = undefined
    }

    private async terminateWorker(session: RecordingSession): Promise<void> {
        if (session.terminated) return
        session.terminated = true
        try {
            await session.worker.terminate()
        } catch {
            // Termination is best-effort cleanup.
        }
        session.workerStopped = true
        this.resolveStopWaiters(session)
    }

    private resolveModulePath(): string {
        return this.workerFactory ? "@picovoice/pvrecorder-node" : resolveRecorderModulePath()
    }

    private spawnWorker(workerData: SpeechRecorderWorkerData): SpeechRecorderWorkerPort {
        return (
            this.workerFactory?.(workerData) ??
            (new Worker(recorderWorkerSource(), {
                eval: true,
                workerData,
            }) as unknown as SpeechRecorderWorkerPort)
        )
    }

    private async writeAndRemoveTempWav(bytes: Uint8Array): Promise<void> {
        const directory = this.tempDirectory ?? path.join(getDlineHomePath(), "speech")
        await mkdir(directory, { recursive: true })
        const file = path.join(directory, `speech-${randomUUID()}.wav`)
        try {
            await writeFile(file, bytes)
        } finally {
            await rm(file, { force: true }).catch(() => undefined)
        }
    }
}

function concatChunks(chunks: readonly Int16Array[], totalSamples: number): Int16Array {
    const pcm = new Int16Array(totalSamples)
    let offset = 0
    for (const chunk of chunks) {
        pcm.set(chunk, offset)
        offset += chunk.length
    }
    return pcm
}

function resolveRecorderModulePath(): string {
    try {
        const anchor = typeof __filename === "string" ? __filename : path.join(process.cwd(), "extension.js")
        return createRequire(anchor).resolve("@picovoice/pvrecorder-node")
    } catch {
        throw recorderUnavailable("unsupported_platform")
    }
}

const UNAVAILABLE_MESSAGES: Record<string, string> = {
    no_input_device: "No audio input device is available.",
    unsupported_platform: "Speech recording is not supported on this platform.",
    initialization_failed: "Speech recording could not start. Check microphone permission and the audio backend.",
}

function recorderUnavailable(reason: string, detail?: string): SpeechError {
    if (detail) Logger.warn(`[Speech] Recorder unavailable (${reason}):`, detail)
    return new SpeechError({
        code: "recorder_unavailable",
        message: UNAVAILABLE_MESSAGES[reason] ?? "Speech recording is unavailable.",
        retryable: false,
    })
}
