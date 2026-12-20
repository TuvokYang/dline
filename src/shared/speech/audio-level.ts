/** Single source for speech framing, silence trimming and waveform display rules. */
export const SPEECH_SAMPLE_RATE = 16_000
export const SPEECH_CHANNELS = 1
export const SPEECH_BITS_PER_SAMPLE = 16
export const SPEECH_FRAME_DURATION_MS = 100
export const SPEECH_FRAME_SAMPLES = (SPEECH_SAMPLE_RATE * SPEECH_FRAME_DURATION_MS) / 1000
export const SPEECH_WAV_HEADER_BYTES = 44

export const SPEECH_MIN_LEVEL_DBFS = -100
export const SPEECH_SILENCE_THRESHOLD_DBFS = -45
export const SPEECH_SILENCE_HOLD_MS = 150
export const SPEECH_TRIM_PADDING_MS = 100

export const SPEECH_MAX_DURATION_MS = 120_000
export const SPEECH_MAX_BYTES = 8 * 1024 * 1024

export const SPEECH_WAVE_MIN_DBFS = -50
export const SPEECH_WAVE_MAX_DBFS = -10
export const SPEECH_WAVE_MIN_BAR_HEIGHT_PX = 2
export const SPEECH_WAVE_MAX_BAR_HEIGHT_PX = 14
export const SPEECH_WAVE_BAR_WIDTH_PX = 2
export const SPEECH_WAVE_BAR_GAP_PX = 1
export const SPEECH_WAVE_BUCKETS_PER_SECOND = 3
export const SPEECH_WAVE_MAX_WIDTH_RATIO = 0.6

export interface SpeechLevelFrame {
    readonly offsetMs: number
    readonly levelDb: number
}

/** RMS amplitude (full-scale 32768) to dBFS, clamped to a finite floor. */
export function dbfsFromRms(rms: number): number {
    if (!Number.isFinite(rms) || rms <= 0) return SPEECH_MIN_LEVEL_DBFS
    return Math.max(SPEECH_MIN_LEVEL_DBFS, 20 * Math.log10(rms / 32768))
}

/** RMS loudness of one PCM frame in dBFS. */
export function levelDbFromPcm(frame: Int16Array): number {
    let sum = 0
    for (let index = 0; index < frame.length; index += 1) {
        const value = frame[index]
        sum += value * value
    }
    const rms = Math.sqrt(sum / Math.max(1, frame.length))
    return dbfsFromRms(rms)
}

/** Whether a frame level falls below the shared silence threshold. */
export function isSilentLevel(levelDb: number): boolean {
    return levelDb < SPEECH_SILENCE_THRESHOLD_DBFS
}

// Only recover sustained low-gain input that stands out from the recording's own background.
const QUIET_FLOOR_DBFS = -60
const BACKGROUND_MARGIN_DB = 10
const BACKGROUND_QUANTILE = 0.2

/** Shared frame decisions for the live timeline and the PCM sent for transcription. */
export function voicedFrames(frames: readonly SpeechLevelFrame[]): boolean[] {
    const normal = frames.map((frame) => !isSilentLevel(frame.levelDb))
    if (normal.some(Boolean) || frames.length < 3) return normal

    // The lower fifth estimates background without letting one dropout set the gate.
    const levels = frames.map((frame) => frame.levelDb).sort((a, b) => a - b)
    const background = levels[Math.floor(levels.length * BACKGROUND_QUANTILE)]
    const threshold = Math.max(QUIET_FLOOR_DBFS, background + BACKGROUND_MARGIN_DB)
    const voiced = frames.map(() => false)
    for (let i = 1; i < frames.length; i++) {
        const previous = frames[i - 1]
        const current = frames[i]
        if (current.offsetMs - previous.offsetMs !== SPEECH_FRAME_DURATION_MS) continue
        if (previous.levelDb >= threshold && current.levelDb >= threshold) {
            voiced[i - 1] = true
            voiced[i] = true
        }
    }
    return voiced
}

/** Map a frame level to the waveform bar height; silent frames do not draw a bar. */
export function waveformBarHeightPx(levelDb: number): number {
    if (isSilentLevel(levelDb)) return 0
    const normalized = Math.min(1, Math.max(0, (levelDb - SPEECH_WAVE_MIN_DBFS) / (SPEECH_WAVE_MAX_DBFS - SPEECH_WAVE_MIN_DBFS)))
    return Math.round(
        SPEECH_WAVE_MIN_BAR_HEIGHT_PX + normalized * (SPEECH_WAVE_MAX_BAR_HEIGHT_PX - SPEECH_WAVE_MIN_BAR_HEIGHT_PX),
    )
}
