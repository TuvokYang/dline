import { render, screen, waitFor } from "@testing-library/react"
import { beforeAll, describe, expect, it } from "vitest"
import {
    audibleFrames,
    SPEECH_BAR_MAX_HEIGHT,
    SPEECH_BAR_MIN_HEIGHT,
    SPEECH_BAR_STRIDE,
    SPEECH_CELL_MS,
    SPEECH_SILENCE_GATE_DB,
    SPEECH_WAVEFORM_MAX_WIDTH_RATIO,
    SpeechWaveform,
    type SpeechWaveformFrame,
    toSpeechBars,
    trackCapacity,
} from "./SpeechWaveform"

function frame(offsetMs: number, levelDb: number): SpeechWaveformFrame {
    return { offsetMs, levelDb }
}

beforeAll(() => {
    if (typeof globalThis.ResizeObserver === "undefined") {
        globalThis.ResizeObserver = class {
            observe() {}
            unobserve() {}
            disconnect() {}
        } as unknown as typeof ResizeObserver
    }
})

describe("SpeechWaveform pure timeline", () => {
    it("maps loudness to bar height with the shared floor and ceiling, clamped at both ends", () => {
        const bars = toSpeechBars([frame(0, -44), frame(400, -30), frame(800, -10), frame(1200, 5)])
        expect(bars.map((bar) => bar.height)).toEqual([3.8, 8, SPEECH_BAR_MAX_HEIGHT, SPEECH_BAR_MAX_HEIGHT])
        expect(SPEECH_BAR_MIN_HEIGHT).toBeLessThan(3.8)
        expect(bars.every((bar) => bar.level >= 0 && bar.level <= 1)).toBe(true)
    })

    it("shows sustained quiet syllables above background but not steady noise or a single spike", () => {
        const levels = [-75, -72, -49, -52, -48, -73, -75, -50]
        const frames = levels.map((level, i) => frame(i * 100, level))
        expect(audibleFrames(frames).map((item) => item.offsetMs)).toEqual([200, 300, 400])
        expect(toSpeechBars(frames)).toHaveLength(2)
        expect(toSpeechBars(frames.map((item) => ({ ...item, levelDb: -49 })))).toEqual([])
    })

    it("includes the upload gate itself and keeps quiet gaps up to 150 ms", () => {
        const boundary = frame(0, SPEECH_SILENCE_GATE_DB)
        expect(audibleFrames([boundary, frame(100, -60)])).toEqual([boundary])
        expect(audibleFrames([frame(0, -45.01), frame(100, -60)])).toEqual([])

        const shortGap = [frame(0, -20), frame(100, -60), frame(200, -30)]
        expect(audibleFrames(shortGap).map((item) => item.offsetMs)).toEqual([0, 100, 200])

        const longGap = [frame(0, -20), frame(100, -60), frame(200, -60), frame(300, -30)]
        expect(audibleFrames(longGap).map((item) => item.offsetMs)).toEqual([0, 300])

        const trailingSilence = [frame(0, -20), frame(100, -60), frame(200, -70)]
        expect(audibleFrames(trailingSilence).map((item) => item.offsetMs)).toEqual([0])
    })

    it("aggregates 100 ms frames into 333 ms cells using the peak frame of each cell", () => {
        const bars = toSpeechBars([frame(0, -30), frame(100, -10), frame(200, -40), frame(400, -20)])
        expect(bars).toHaveLength(2)
        expect(bars[0]).toMatchObject({ offsetMs: 0, height: SPEECH_BAR_MAX_HEIGHT })
        expect(bars[1].offsetMs).toBe(Math.round(SPEECH_CELL_MS))
        expect(SPEECH_CELL_MS).toBeCloseTo(1000 / 3, 6)
    })

    it("computes track capacity from the 60% width cap and never falls below one bar", () => {
        const capWidth = Math.floor(100 * SPEECH_WAVEFORM_MAX_WIDTH_RATIO)
        expect(trackCapacity(capWidth)).toBe(20)
        expect(trackCapacity(0)).toBe(1)
        expect(trackCapacity(SPEECH_BAR_STRIDE * 5 - 1)).toBe(5)
    })
})

describe("SpeechWaveform rendering", () => {
    it("keeps only the newest bars after the 60% cap, with the newest on the left and oldest on the right", async () => {
        const frames = Array.from({ length: 25 }, (_, cell) => frame(cell * SPEECH_CELL_MS + 1, -20))
        const { container } = render(<SpeechWaveform frames={frames} width={100} />)
        await waitFor(() => expect(screen.getByTestId("speech-waveform")).toHaveAttribute("data-bars", "20"))
        const bars = Array.from(container.querySelectorAll('[data-testid="speech-waveform"] span'))
        expect(bars).toHaveLength(20)
        const offsets = bars.map((bar) => Number(bar.getAttribute("data-offset")))
        expect(offsets[0]).toBe(Math.round(24 * SPEECH_CELL_MS))
        expect(offsets[offsets.length - 1]).toBe(Math.round(5 * SPEECH_CELL_MS))
        expect(offsets).toEqual([...offsets].sort((left, right) => right - left))
        expect(bars[0].getAttribute("style")).toContain("translate3d(0px")
        expect(bars[bars.length - 1].getAttribute("style")).toContain(`translate3d(${19 * SPEECH_BAR_STRIDE}px`)
    })

    it("draws no bars for silence and changes only bar height, not color or opacity, with loudness", async () => {
        const silent = render(<SpeechWaveform frames={[frame(0, -60), frame(100, -50)]} width={200} />)
        await waitFor(() => expect(screen.getAllByTestId("speech-waveform")[0]).toHaveAttribute("data-bars", "0"))
        expect(silent.container.querySelectorAll("span")).toHaveLength(0)

        const frames = [frame(0, -45 + 1), frame(400, -15)]
        const { container } = render(<SpeechWaveform frames={frames} width={200} />)
        const waveform = screen.getAllByTestId("speech-waveform")[1]
        await waitFor(() => expect(waveform).toHaveAttribute("data-bars", "2"))
        const bars = Array.from(container.querySelectorAll('[data-testid="speech-waveform"] span'))
        expect(bars).toHaveLength(2)
        expect(bars[0].className).toBe(bars[1].className)
        expect(bars[0].className).toContain("bg-current")
        expect(bars[0].style.height).not.toBe(bars[1].style.height)
        for (const bar of bars) {
            expect(bar.style.color).toBe("")
            expect(bar.style.opacity).toBe("")
            expect(bar.style.background).toBe("")
        }
    })
})
