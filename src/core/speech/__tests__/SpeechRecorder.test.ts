import { mkdtemp, readdir, rm } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { levelDbFromPcm, SPEECH_FRAME_SAMPLES, SPEECH_WAV_HEADER_BYTES, type SpeechLevelFrame } from "@shared/speech/audio-level"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { SpeechError } from "../contracts"
import {
    SpeechRecorder,
    type SpeechRecorderOptions,
    type SpeechRecorderWorkerData,
    type SpeechRecorderWorkerPort,
} from "../SpeechRecorder"

const STARTUP_FAILURE_MESSAGE = "Speech recording could not start. Check microphone permission and the audio backend."

class FakeWorker implements SpeechRecorderWorkerPort {
    readonly posted: unknown[] = []
    terminated = false
    private readonly listeners = new Map<"message" | "error" | "exit", Array<(payload: unknown) => void>>()

    on(event: "message" | "error" | "exit", listener: (payload: unknown) => void): this {
        const listeners = this.listeners.get(event) ?? []
        listeners.push(listener)
        this.listeners.set(event, listeners)
        return this
    }

    postMessage(message: unknown): void {
        this.posted.push(message)
    }

    terminate(): Promise<number> {
        this.terminated = true
        return Promise.resolve(0)
    }

    emit(event: "message" | "error" | "exit", payload?: unknown): void {
        for (const listener of this.listeners.get(event) ?? []) listener(payload)
    }
}

interface Harness {
    readonly recorder: SpeechRecorder
    readonly worker: FakeWorker
    readonly workerData: () => SpeechRecorderWorkerData | undefined
}

function voiceFrame(amplitude = 3000): Int16Array {
    return new Int16Array(SPEECH_FRAME_SAMPLES).fill(amplitude)
}

function silentFrame(): Int16Array {
    return new Int16Array(SPEECH_FRAME_SAMPLES)
}

function frameMessage(samples: Int16Array, offsetMs: number, levelDb = levelDbFromPcm(samples)) {
    return { type: "frame", samples, offsetMs, levelDb }
}

async function expectSpeechError(promise: Promise<unknown>, expected: { code: string; message?: string }): Promise<SpeechError> {
    try {
        await promise
    } catch (error) {
        expect(error).toBeInstanceOf(SpeechError)
        const speechError = error as SpeechError
        expect(speechError.code).toBe(expected.code)
        if (expected.message !== undefined) expect(speechError.message).toBe(expected.message)
        return speechError
    }
    throw new Error("Expected the promise to reject with a SpeechError.")
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
    return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

describe("SpeechRecorder", () => {
    let tempDirectory: string

    beforeEach(async () => {
        tempDirectory = await mkdtemp(path.join(os.tmpdir(), "dline-speech-recorder-"))
    })

    afterEach(async () => {
        await rm(tempDirectory, { recursive: true, force: true })
    })

    function createHarness(options: Partial<SpeechRecorderOptions> = {}): Harness {
        const worker = new FakeWorker()
        let captured: SpeechRecorderWorkerData | undefined
        const recorder = new SpeechRecorder({
            tempDirectory,
            workerFactory: (workerData) => {
                captured = workerData
                return worker
            },
            ...options,
        })
        return { recorder, worker, workerData: () => captured }
    }

    it("captures 100 ms frames, streams level frames, trims silence and writes a cleaned WAV", async () => {
        const harness = createHarness()
        const levels: SpeechLevelFrame[] = []
        const startPromise = harness.recorder.start({ onLevelFrame: (frame) => levels.push(frame) })
        harness.worker.emit("message", { type: "started" })
        await startPromise

        expect(harness.workerData()).toMatchObject({
            frameLength: 1600,
            frameDurationMs: 100,
            modulePath: "@picovoice/pvrecorder-node",
        })
        expect(harness.recorder.isRecording()).toBe(true)

        harness.worker.emit("message", frameMessage(voiceFrame(), 0, -20.5))
        for (let index = 1; index < 5; index += 1) {
            harness.worker.emit("message", frameMessage(silentFrame(), index * 100, -100))
        }
        expect(levels).toHaveLength(5)
        expect(levels[0]).toEqual({ offsetMs: 0, levelDb: -20.5 })
        expect(levels[4]).toEqual({ offsetMs: 400, levelDb: -100 })

        const stopPromise = harness.recorder.stop()
        expect(harness.worker.posted).toContainEqual({ type: "stop" })
        harness.worker.emit("message", { type: "stopped" })
        const result = await stopPromise

        expect(result.mimeType).toBe("audio/wav")
        expect(result.durationMs).toBe(200)
        expect(result.bytes.byteLength).toBe(SPEECH_WAV_HEADER_BYTES + 2 * SPEECH_FRAME_SAMPLES * 2)
        expect(ascii(result.bytes, 0, 4)).toBe("RIFF")
        const view = new DataView(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength)
        expect(view.getUint32(40, true)).toBe(2 * SPEECH_FRAME_SAMPLES * 2)
        expect(view.getInt16(SPEECH_WAV_HEADER_BYTES, true)).toBe(3000)
        expect(view.getInt16(SPEECH_WAV_HEADER_BYTES + SPEECH_FRAME_SAMPLES * 2, true)).toBe(0)

        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
        expect(await readdir(tempDirectory)).toEqual([])
        await expectSpeechError(harness.recorder.stop(), {
            code: "provider_error",
            message: "No speech recording is in progress.",
        })
    })

    it("retains low-gain syllables above background with one frame of padding on each side", async () => {
        const { worker, recorder } = createHarness()
        const start = recorder.start()
        worker.emit("message", { type: "started" })
        await start
        const frames = [8, 8, 160, 110, 200, 8, 8].map((peak) =>
            Int16Array.from({ length: 1600 }, (_, i) => Math.round(peak * Math.sin((Math.PI * i) / 32))),
        )
        frames.forEach((frame, index) => worker.emit("message", frameMessage(frame, index * 100)))
        const stop = recorder.stop()
        worker.emit("message", { type: "stopped" })
        const audio = await stop
        expect(audio.durationMs).toBe(500)
        const samples = new Int16Array(audio.bytes.buffer, audio.bytes.byteOffset + 44)
        expect(samples).toEqual(Int16Array.from(frames.slice(1, -1).flatMap((frame) => Array.from(frame))))
    })

    it("distinguishes missing samples, muted input and weak noise without producing a WAV", async () => {
        const diagnostics = new Set<string>()
        for (const amplitudes of [[], [0, 0], [100, 100, 100], [0, 150, 0], [0, 10, 10, 0]]) {
            const { worker, recorder } = createHarness()
            const start = recorder.start()
            worker.emit("message", { type: "started" })
            await start
            amplitudes.forEach((value, index) => worker.emit("message", frameMessage(voiceFrame(value), index * 100)))
            const stop = recorder.stop()
            worker.emit("message", { type: "stopped" })
            const error = await expectSpeechError(stop, { code: "empty_audio" })
            diagnostics.add(error.message)
            expect(recorder.isRecording()).toBe(false)
        }
        expect(diagnostics.size).toBeGreaterThanOrEqual(3)
        expect(await readdir(tempDirectory)).toEqual([])
    })

    it("rejects a second start while a recording is in progress", async () => {
        const harness = createHarness()
        const firstStart = harness.recorder.start()
        harness.worker.emit("message", { type: "started" })
        await firstStart

        const error = await expectSpeechError(harness.recorder.start(), {
            code: "provider_error",
            message: "A speech recording is already in progress.",
        })
        expect(error.retryable).toBe(false)
        await harness.recorder.cancel()
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
    })

    it("maps recorder startup failures to recorder_unavailable with distinct reasons", async () => {
        const cases = [
            ["no_input_device", "No audio input device is available."],
            ["unsupported_platform", "Speech recording is not supported on this platform."],
            ["initialization_failed", STARTUP_FAILURE_MESSAGE],
            ["unexpected_reason", "Speech recording is unavailable."],
        ] as const
        for (const [reason, message] of cases) {
            const harness = createHarness()
            const startPromise = harness.recorder.start()
            harness.worker.emit("message", { type: "error", reason })
            const error = await expectSpeechError(startPromise, { code: "recorder_unavailable", message })
            expect(error.retryable).toBe(false)
            expect(harness.recorder.isRecording()).toBe(false)
            expect(harness.worker.terminated).toBe(true)
        }
    })

    it("probes whether the microphone can open without keeping a recording session", async () => {
        const harness = createHarness()
        const available = harness.recorder.isAvailable()
        expect(harness.workerData()).toMatchObject({ probe: true })
        expect(harness.recorder.isRecording()).toBe(false)
        harness.worker.emit("message", { type: "started" })
        await expect(available).resolves.toBe(true)
        expect(harness.worker.terminated).toBe(true)
        expect(harness.recorder.isRecording()).toBe(false)
    })

    it("reports the microphone unavailable when the probe errors, exits or times out", async () => {
        const errorHarness = createHarness()
        const failed = errorHarness.recorder.isAvailable()
        errorHarness.worker.emit("message", {
            type: "error",
            reason: "initialization_failed",
            detail: "PvRecorder failed to initialize.",
        })
        await expect(failed).resolves.toBe(false)
        expect(errorHarness.worker.terminated).toBe(true)

        const exitHarness = createHarness()
        const exited = exitHarness.recorder.isAvailable()
        exitHarness.worker.emit("exit", 1)
        await expect(exited).resolves.toBe(false)

        const timeoutHarness = createHarness({ startupTimeoutMs: 20 })
        await expect(timeoutHarness.recorder.isAvailable()).resolves.toBe(false)
        expect(timeoutHarness.worker.terminated).toBe(true)
    })

    it("reports the recorder available while a recording already owns the device", async () => {
        const harness = createHarness()
        const startPromise = harness.recorder.start()
        harness.worker.emit("message", { type: "started" })
        await startPromise
        await expect(harness.recorder.isAvailable()).resolves.toBe(true)
        expect(harness.workerData()).not.toMatchObject({ probe: true })
        await harness.recorder.cancel()
    })

    it("terminates the worker and rejects start when startup times out", async () => {
        const harness = createHarness({ startupTimeoutMs: 20 })
        const error = await expectSpeechError(harness.recorder.start(), {
            code: "recorder_unavailable",
            message: STARTUP_FAILURE_MESSAGE,
        })
        expect(error.retryable).toBe(false)
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
    })

    it("auto-stops at the configured duration cap, truncating a partial frame and firing onAutoStop once", async () => {
        const harness = createHarness({ maxDurationMs: 250 })
        const levels: SpeechLevelFrame[] = []
        const autoStops: number[] = []
        const startPromise = harness.recorder.start({
            onLevelFrame: (frame) => levels.push(frame),
            onAutoStop: () => autoStops.push(1),
        })
        harness.worker.emit("message", { type: "started" })
        await startPromise

        harness.worker.emit("message", frameMessage(voiceFrame(), 0, -20))
        harness.worker.emit("message", frameMessage(voiceFrame(), 100, -20))
        expect(autoStops).toHaveLength(0)
        harness.worker.emit("message", frameMessage(voiceFrame(), 200, -20))
        expect(autoStops).toHaveLength(1)
        expect(harness.worker.posted).toContainEqual({ type: "stop" })
        // A frame that arrives after the cap is ignored and does not trigger another stop.
        harness.worker.emit("message", frameMessage(voiceFrame(), 300, -20))
        expect(autoStops).toHaveLength(1)

        expect(levels.map((frame) => frame.offsetMs)).toEqual([0, 100, 200])
        expect(levels[2].levelDb).toBeCloseTo(levelDbFromPcm(voiceFrame().subarray(0, 800)), 6)

        const stopPromise = harness.recorder.stop()
        harness.worker.emit("message", { type: "stopped" })
        const result = await stopPromise
        expect(result.durationMs).toBe(250)
        expect(result.bytes.byteLength).toBe(SPEECH_WAV_HEADER_BYTES + 4000 * 2)
        expect(harness.worker.posted.filter((message) => (message as { type?: string }).type === "stop")).toHaveLength(1)
    })

    it("stops automatically at the default 120 second recording cap", async () => {
        const harness = createHarness()
        const autoStops: number[] = []
        const startPromise = harness.recorder.start({ onAutoStop: () => autoStops.push(1) })
        harness.worker.emit("message", { type: "started" })
        await startPromise

        for (let index = 0; index < 1199; index += 1) {
            harness.worker.emit("message", frameMessage(voiceFrame(), index * 100, -20))
        }
        expect(autoStops).toHaveLength(0)
        harness.worker.emit("message", frameMessage(voiceFrame(), 119_900, -20))
        expect(autoStops).toHaveLength(1)
        expect(harness.worker.posted).toContainEqual({ type: "stop" })

        const stopPromise = harness.recorder.stop()
        harness.worker.emit("message", { type: "stopped" })
        const result = await stopPromise
        expect(result.durationMs).toBe(120_000)
        expect(result.bytes.byteLength).toBe(SPEECH_WAV_HEADER_BYTES + 1_920_000 * 2)
        expect(await readdir(tempDirectory)).toEqual([])
    }, 15_000)

    it("aborts the session with payload_too_large when captured audio crosses the byte cap", async () => {
        const harness = createHarness({ maxBytes: SPEECH_WAV_HEADER_BYTES + 2 * SPEECH_FRAME_SAMPLES * 2 })
        const failures: SpeechError[] = []
        const startPromise = harness.recorder.start({ onFailure: (error) => failures.push(error) })
        harness.worker.emit("message", { type: "started" })
        await startPromise

        harness.worker.emit("message", frameMessage(voiceFrame(), 0, -20))
        harness.worker.emit("message", frameMessage(voiceFrame(), 100, -20))
        expect(failures).toHaveLength(0)
        harness.worker.emit("message", frameMessage(voiceFrame(), 200, -20))
        expect(failures).toHaveLength(1)
        expect(failures[0].code).toBe("payload_too_large")
        expect(failures[0].message).toBe("Speech recording exceeds the maximum size.")
        expect(harness.worker.posted).toContainEqual({ type: "stop" })

        const stopPromise = harness.recorder.stop()
        harness.worker.emit("message", { type: "stopped" })
        await expectSpeechError(stopPromise, {
            code: "payload_too_large",
            message: "Speech recording exceeds the maximum size.",
        })
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
        expect(await readdir(tempDirectory)).toEqual([])
    })

    it("cancels an active recording, terminates the worker and discards the audio", async () => {
        const harness = createHarness()
        const startPromise = harness.recorder.start()
        harness.worker.emit("message", { type: "started" })
        await startPromise

        harness.worker.emit("message", frameMessage(voiceFrame(), 0, -20))
        await harness.recorder.cancel()
        expect(harness.worker.posted).toContainEqual({ type: "stop" })
        expect(harness.worker.terminated).toBe(true)
        expect(harness.recorder.isRecording()).toBe(false)
        await expectSpeechError(harness.recorder.stop(), {
            code: "provider_error",
            message: "No speech recording is in progress.",
        })

        // Cancelling without an active recording is a no-op.
        await harness.recorder.cancel()
    })

    it("rejects a pending start as cancelled when cancelled before the worker reports started", async () => {
        const harness = createHarness()
        const startPromise = harness.recorder.start()
        await harness.recorder.cancel()
        const error = await expectSpeechError(startPromise, {
            code: "cancelled",
            message: "Speech recording was cancelled.",
        })
        expect(error.retryable).toBe(false)
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
    })

    it("fails the session when the worker errors after start and rejects stop with recorder_unavailable", async () => {
        const harness = createHarness()
        const failures: SpeechError[] = []
        const startPromise = harness.recorder.start({ onFailure: (error) => failures.push(error) })
        harness.worker.emit("message", { type: "started" })
        await startPromise

        harness.worker.emit("error", new Error("native crash"))
        expect(failures).toHaveLength(1)
        expect(failures[0].code).toBe("recorder_unavailable")
        expect(failures[0].message).toBe(STARTUP_FAILURE_MESSAGE)

        const stopPromise = harness.recorder.stop()
        harness.worker.emit("message", { type: "stopped" })
        await expectSpeechError(stopPromise, { code: "recorder_unavailable" })
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
    })

    it("fails the session when the worker exits without a stop request", async () => {
        const harness = createHarness()
        const failures: SpeechError[] = []
        const startPromise = harness.recorder.start({ onFailure: (error) => failures.push(error) })
        harness.worker.emit("message", { type: "started" })
        await startPromise

        harness.worker.emit("exit", 0)
        expect(failures).toHaveLength(1)
        expect(failures[0].code).toBe("recorder_unavailable")
        await expectSpeechError(harness.recorder.stop(), { code: "recorder_unavailable" })
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
    })

    it("rejects start when the worker errors or exits before reporting started", async () => {
        const errorHarness = createHarness()
        const errorStart = errorHarness.recorder.start()
        errorHarness.worker.emit("error", new Error("boom"))
        await expectSpeechError(errorStart, { code: "recorder_unavailable", message: STARTUP_FAILURE_MESSAGE })
        expect(errorHarness.recorder.isRecording()).toBe(false)
        expect(errorHarness.worker.terminated).toBe(true)

        const exitHarness = createHarness()
        const exitStart = exitHarness.recorder.start()
        exitHarness.worker.emit("exit", 1)
        await expectSpeechError(exitStart, { code: "recorder_unavailable", message: STARTUP_FAILURE_MESSAGE })
        expect(exitHarness.recorder.isRecording()).toBe(false)
        expect(exitHarness.worker.terminated).toBe(true)
    })

    it("rejects stop with empty_audio for a silent recording and cleans the session", async () => {
        const harness = createHarness()
        const startPromise = harness.recorder.start()
        harness.worker.emit("message", { type: "started" })
        await startPromise

        harness.worker.emit("message", frameMessage(silentFrame(), 0, -100))
        harness.worker.emit("message", frameMessage(silentFrame(), 100, -100))
        const stopPromise = harness.recorder.stop()
        harness.worker.emit("message", { type: "stopped" })
        const error = await expectSpeechError(stopPromise, { code: "empty_audio" })
        expect(error.retryable).toBe(false)
        expect(harness.recorder.isRecording()).toBe(false)
        expect(harness.worker.terminated).toBe(true)
        expect(await readdir(tempDirectory)).toEqual([])
    })
})
