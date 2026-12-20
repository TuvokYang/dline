import {
    levelDbFromPcm,
    SPEECH_BITS_PER_SAMPLE,
    SPEECH_CHANNELS,
    SPEECH_FRAME_DURATION_MS,
    SPEECH_SAMPLE_RATE,
    SPEECH_SILENCE_HOLD_MS,
    SPEECH_TRIM_PADDING_MS,
    SPEECH_WAV_HEADER_BYTES,
    type SpeechLevelFrame,
    voicedFrames,
} from "@shared/speech/audio-level"
import { SpeechError } from "./contracts"

export interface TrimmedSpeechAudio {
    readonly pcm: Int16Array
    readonly durationMs: number
}

/** Measure RMS loudness for each 100 ms frame of mono 16-bit PCM. */
export function measureLevelFrames(pcm: Int16Array, sampleRate = SPEECH_SAMPLE_RATE): SpeechLevelFrame[] {
    const frameSamples = frameSamplesFor(sampleRate)
    const frames: SpeechLevelFrame[] = []
    for (let start = 0, index = 0; start < pcm.length; start += frameSamples, index += 1) {
        const frame = pcm.subarray(start, Math.min(pcm.length, start + frameSamples))
        frames.push({ offsetMs: index * SPEECH_FRAME_DURATION_MS, levelDb: levelDbFromPcm(frame) })
    }
    return frames
}

/**
 * Remove silence runs longer than the hold window while keeping 100 ms margins
 * around each voiced segment. Segments are joined without inserted silence.
 */
export function trimSilence(pcm: Int16Array, sampleRate = SPEECH_SAMPLE_RATE): TrimmedSpeechAudio {
    const frameSamples = frameSamplesFor(sampleRate)
    const frames = measureLevelFrames(pcm, sampleRate)
    const voiced = voicedFrames(frames)
    const frameCount = frames.length

    const maxGapFrames = Math.floor(SPEECH_SILENCE_HOLD_MS / SPEECH_FRAME_DURATION_MS)
    const segments: Array<{ startFrame: number; endFrame: number }> = []
    let cursor = 0
    while (cursor < frameCount) {
        if (!voiced[cursor]) {
            cursor += 1
            continue
        }
        const startFrame = cursor
        let endFrame = cursor
        cursor += 1
        while (cursor < frameCount) {
            if (voiced[cursor]) {
                endFrame = cursor
                cursor += 1
                continue
            }
            let silentEnd = cursor
            while (silentEnd < frameCount && !voiced[silentEnd]) silentEnd += 1
            if (silentEnd < frameCount && silentEnd - cursor <= maxGapFrames) {
                cursor = silentEnd
                continue
            }
            break
        }
        segments.push({ startFrame, endFrame })
    }

    if (segments.length === 0) {
        throw new SpeechError({
            code: "empty_audio",
            message: inputDiagnostic(pcm, frames),
            retryable: false,
        })
    }

    const paddingFrames = Math.max(0, Math.round(SPEECH_TRIM_PADDING_MS / SPEECH_FRAME_DURATION_MS))
    const ranges: Array<{ startSample: number; endSample: number }> = []
    for (const segment of segments) {
        const startSample = Math.max(0, (segment.startFrame - paddingFrames) * frameSamples)
        const endSample = Math.min(pcm.length, (segment.endFrame + 1 + paddingFrames) * frameSamples)
        const previous = ranges[ranges.length - 1]
        if (previous && startSample <= previous.endSample) {
            previous.endSample = Math.max(previous.endSample, endSample)
        } else {
            ranges.push({ startSample, endSample })
        }
    }

    const outputLength = ranges.reduce((total, range) => total + (range.endSample - range.startSample), 0)
    const trimmed = new Int16Array(outputLength)
    let writeOffset = 0
    for (const range of ranges) {
        trimmed.set(pcm.subarray(range.startSample, range.endSample), writeOffset)
        writeOffset += range.endSample - range.startSample
    }
    return {
        pcm: trimmed,
        durationMs: Math.round((trimmed.length / sampleRate) * 1000),
    }
}

function inputDiagnostic(pcm: Int16Array, frames: readonly SpeechLevelFrame[]): string {
    if (!pcm.length) return "No audio samples arrived. Wait for recording to start before stopping."
    if (!pcm.some(Boolean)) return "The default audio input returned silence. Check the selected microphone and mute switch."
    const loudest = Math.max(...frames.map((frame) => frame.levelDb))
    return `No clear speech detected (loudest frame: ${loudest.toFixed(1)} dBFS). Check the default microphone and input volume.`
}

/** Encode mono 16-bit PCM as a canonical RIFF/WAVE file. */
export function encodeWav(pcm: Int16Array, sampleRate = SPEECH_SAMPLE_RATE): Uint8Array {
    const dataBytes = pcm.length * (SPEECH_BITS_PER_SAMPLE / 8)
    const buffer = new ArrayBuffer(SPEECH_WAV_HEADER_BYTES + dataBytes)
    const view = new DataView(buffer)
    const writeAscii = (offset: number, text: string) => {
        for (let index = 0; index < text.length; index += 1) view.setUint8(offset + index, text.charCodeAt(index))
    }
    writeAscii(0, "RIFF")
    view.setUint32(4, 36 + dataBytes, true)
    writeAscii(8, "WAVE")
    writeAscii(12, "fmt ")
    view.setUint32(16, 16, true)
    view.setUint16(20, 1, true)
    view.setUint16(22, SPEECH_CHANNELS, true)
    view.setUint32(24, sampleRate, true)
    view.setUint32(28, sampleRate * SPEECH_CHANNELS * (SPEECH_BITS_PER_SAMPLE / 8), true)
    view.setUint16(32, SPEECH_CHANNELS * (SPEECH_BITS_PER_SAMPLE / 8), true)
    view.setUint16(34, SPEECH_BITS_PER_SAMPLE, true)
    writeAscii(36, "data")
    view.setUint32(40, dataBytes, true)
    for (let index = 0; index < pcm.length; index += 1) {
        view.setInt16(SPEECH_WAV_HEADER_BYTES + index * 2, pcm[index], true)
    }
    return new Uint8Array(buffer)
}

function frameSamplesFor(sampleRate: number): number {
    return Math.max(1, Math.round((sampleRate * SPEECH_FRAME_DURATION_MS) / 1000))
}
