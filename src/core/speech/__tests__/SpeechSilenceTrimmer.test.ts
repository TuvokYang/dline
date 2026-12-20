import {
    dbfsFromRms,
    isSilentLevel,
    levelDbFromPcm,
    SPEECH_FRAME_DURATION_MS,
    SPEECH_FRAME_SAMPLES,
    SPEECH_SAMPLE_RATE,
    SPEECH_SILENCE_HOLD_MS,
    SPEECH_SILENCE_THRESHOLD_DBFS,
    SPEECH_TRIM_PADDING_MS,
    SPEECH_WAV_HEADER_BYTES,
    waveformBarHeightPx,
} from "@shared/speech/audio-level"
import { describe, expect, it } from "vitest"
import { SpeechError } from "../contracts"
import { encodeWav, measureLevelFrames, trimSilence } from "../SpeechSilenceTrimmer"

const FRAME_SAMPLES = SPEECH_FRAME_SAMPLES
const VOICE_AMPLITUDE = 3000
const LOUDER_VOICE_AMPLITUDE = 6000
const NOISE_AMPLITUDE = 100

function voiceFrame(amplitude = VOICE_AMPLITUDE): Int16Array {
    return new Int16Array(FRAME_SAMPLES).fill(amplitude)
}

function silentFrame(): Int16Array {
    return new Int16Array(FRAME_SAMPLES)
}

function noiseFrame(): Int16Array {
    return new Int16Array(FRAME_SAMPLES).fill(NOISE_AMPLITUDE)
}

function concatFrames(frames: readonly Int16Array[]): Int16Array {
    const total = frames.reduce((sum, frame) => sum + frame.length, 0)
    const pcm = new Int16Array(total)
    let offset = 0
    for (const frame of frames) {
        pcm.set(frame, offset)
        offset += frame.length
    }
    return pcm
}

function ascii(bytes: Uint8Array, offset: number, length: number): string {
    return String.fromCharCode(...bytes.subarray(offset, offset + length))
}

describe("speech audio level and waveform rules", () => {
    it("keeps the shared framing, silence and waveform constants in one contract", () => {
        expect(SPEECH_SAMPLE_RATE).toBe(16_000)
        expect(SPEECH_FRAME_DURATION_MS).toBe(100)
        expect(FRAME_SAMPLES).toBe(1600)
        expect(SPEECH_WAV_HEADER_BYTES).toBe(44)
        expect(SPEECH_SILENCE_THRESHOLD_DBFS).toBe(-45)
        expect(SPEECH_SILENCE_HOLD_MS).toBe(150)
        expect(SPEECH_TRIM_PADDING_MS).toBe(100)
    })

    it("converts RMS amplitude to dBFS with a finite floor and applies the silence threshold", () => {
        expect(dbfsFromRms(0)).toBe(-100)
        expect(dbfsFromRms(Number.NaN)).toBe(-100)
        expect(dbfsFromRms(-5)).toBe(-100)
        expect(dbfsFromRms(32_768)).toBe(0)
        expect(dbfsFromRms(32_768 / 2)).toBeCloseTo(-6.02, 2)
        expect(levelDbFromPcm(new Int16Array([1000]))).toBeCloseTo(20 * Math.log10(1000 / 32_768), 6)
        expect(isSilentLevel(-45)).toBe(false)
        expect(isSilentLevel(-45.01)).toBe(true)
    })

    it("maps frame levels to waveform bar heights and draws no bar for silence", () => {
        expect(waveformBarHeightPx(-100)).toBe(0)
        expect(waveformBarHeightPx(-50)).toBe(0)
        expect(waveformBarHeightPx(-46)).toBe(0)
        expect(waveformBarHeightPx(-45)).toBe(4)
        expect(waveformBarHeightPx(-30)).toBe(8)
        expect(waveformBarHeightPx(-10)).toBe(14)
        expect(waveformBarHeightPx(0)).toBe(14)
    })
})

describe("measureLevelFrames", () => {
    it("measures one RMS level per 100 ms frame with matching offsets, including a partial tail frame", () => {
        const pcm = concatFrames([silentFrame(), voiceFrame(16_384), voiceFrame(3000)])
        const frames = measureLevelFrames(pcm)
        expect(frames).toHaveLength(3)
        expect(frames.map((frame) => frame.offsetMs)).toEqual([0, 100, 200])
        expect(frames[0].levelDb).toBe(-100)
        expect(frames[1].levelDb).toBeCloseTo(-6.02, 2)
        expect(frames[2].levelDb).toBeCloseTo(20 * Math.log10(3000 / 32_768), 4)

        const partial = measureLevelFrames(new Int16Array(FRAME_SAMPLES + 800))
        expect(partial.map((frame) => frame.offsetMs)).toEqual([0, 100])
    })
})

describe("trimSilence", () => {
    it("removes silence runs longer than 150 ms while keeping 100 ms margins and joining segments", () => {
        const frames = [
            silentFrame(), // 0 dropped
            silentFrame(), // 1 margin before the first segment
            voiceFrame(), // 2 voiced
            silentFrame(), // 3
            silentFrame(), // 4 two-frame gap is bridged by both margins and merged
            voiceFrame(), // 5 voiced
            silentFrame(), // 6 margin after the second segment
            silentFrame(), // 7 dropped
            silentFrame(), // 8 dropped
            silentFrame(), // 9 dropped
            silentFrame(), // 10 margin before the third segment
            voiceFrame(LOUDER_VOICE_AMPLITUDE), // 11 voiced
            silentFrame(), // 12 margin after the third segment
            silentFrame(), // 13 dropped
        ]
        const trimmed = trimSilence(concatFrames(frames))
        const expected = concatFrames([
            frames[1],
            frames[2],
            frames[3],
            frames[4],
            frames[5],
            frames[6],
            frames[10],
            frames[11],
            frames[12],
        ])
        expect(trimmed.pcm).toEqual(expected)
        expect(trimmed.pcm.length).toBe(9 * FRAME_SAMPLES)
        expect(trimmed.durationMs).toBe(900)
    })

    it("preserves a 100 ms pause between voiced frames", () => {
        const frames = [voiceFrame(), silentFrame(), voiceFrame(LOUDER_VOICE_AMPLITUDE)]
        const pcm = concatFrames(frames)
        const trimmed = trimSilence(pcm)
        expect(trimmed.pcm).toEqual(pcm)
        expect(trimmed.pcm.length).toBe(3 * FRAME_SAMPLES)
        expect(trimmed.durationMs).toBe(300)
    })

    it("clips leading and trailing silence to 100 ms margins", () => {
        const frames = [silentFrame(), silentFrame(), silentFrame(), voiceFrame(), silentFrame(), silentFrame(), silentFrame()]
        const trimmed = trimSilence(concatFrames(frames))
        const expected = concatFrames([frames[2], frames[3], frames[4]])
        expect(trimmed.pcm).toEqual(expected)
        expect(trimmed.pcm.length).toBe(3 * FRAME_SAMPLES)
        expect(trimmed.durationMs).toBe(300)
    })

    it("treats low-level noise below the shared threshold as silence", () => {
        const frames = [
            silentFrame(),
            noiseFrame(),
            voiceFrame(),
            noiseFrame(),
            noiseFrame(),
            noiseFrame(),
            noiseFrame(),
            voiceFrame(LOUDER_VOICE_AMPLITUDE),
            noiseFrame(),
            silentFrame(),
        ]
        const trimmed = trimSilence(concatFrames(frames))
        const expected = concatFrames([frames[1], frames[2], frames[3], frames[6], frames[7], frames[8]])
        expect(trimmed.pcm).toEqual(expected)
        expect(trimmed.pcm.length).toBe(6 * FRAME_SAMPLES)
        expect(trimmed.durationMs).toBe(600)
    })

    it("rejects recordings with no voiced frame as empty_audio without producing audio", () => {
        const cases = [concatFrames([silentFrame(), noiseFrame(), silentFrame()]), new Int16Array(0)]
        for (const pcm of cases) {
            let caught: unknown
            try {
                trimSilence(pcm)
            } catch (error) {
                caught = error
            }
            expect(caught).toBeInstanceOf(SpeechError)
            expect((caught as SpeechError).code).toBe("empty_audio")
            expect((caught as SpeechError).retryable).toBe(false)
        }
    })
})

describe("encodeWav", () => {
    it("writes a canonical mono 16-bit PCM RIFF/WAVE header and little-endian samples", () => {
        const pcm = Int16Array.from([0, 1000, -1000, 32_767, -32_768])
        const wav = encodeWav(pcm, SPEECH_SAMPLE_RATE)
        const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)

        expect(wav.byteLength).toBe(SPEECH_WAV_HEADER_BYTES + pcm.length * 2)
        expect(ascii(wav, 0, 4)).toBe("RIFF")
        expect(view.getUint32(4, true)).toBe(36 + pcm.length * 2)
        expect(ascii(wav, 8, 4)).toBe("WAVE")
        expect(ascii(wav, 12, 4)).toBe("fmt ")
        expect(view.getUint32(16, true)).toBe(16)
        expect(view.getUint16(20, true)).toBe(1)
        expect(view.getUint16(22, true)).toBe(1)
        expect(view.getUint32(24, true)).toBe(SPEECH_SAMPLE_RATE)
        expect(view.getUint32(28, true)).toBe(SPEECH_SAMPLE_RATE * 2)
        expect(view.getUint16(32, true)).toBe(2)
        expect(view.getUint16(34, true)).toBe(16)
        expect(ascii(wav, 36, 4)).toBe("data")
        expect(view.getUint32(40, true)).toBe(pcm.length * 2)
        for (let index = 0; index < pcm.length; index += 1) {
            expect(view.getInt16(SPEECH_WAV_HEADER_BYTES + index * 2, true)).toBe(pcm[index])
        }
    })

    it("writes an empty data chunk with the default 16 kHz rate", () => {
        const wav = encodeWav(new Int16Array(0))
        const view = new DataView(wav.buffer, wav.byteOffset, wav.byteLength)
        expect(wav.byteLength).toBe(SPEECH_WAV_HEADER_BYTES)
        expect(view.getUint32(4, true)).toBe(36)
        expect(view.getUint32(24, true)).toBe(SPEECH_SAMPLE_RATE)
        expect(view.getUint32(40, true)).toBe(0)
    })
})
