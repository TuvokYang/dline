import { type RefObject, useEffect, useMemo, useReducer, useRef, useState } from "react"

/** One loudness sample at a recording offset. */
export interface SpeechWaveformFrame {
    /** Offset from the start of the recording. */
    readonly offsetMs: number
    /** Loudness in dBFS; a silent frame sits at or below the gate. */
    readonly levelDb: number
}

/** Bars below this loudness are dropped so silence never grows a bar. */
export const SPEECH_SILENCE_GATE_DB = -45
/** A quiet run up to this long keeps its bars, so soft word endings survive. */
export const SPEECH_SILENCE_HANGOVER_MS = 150
export const SPEECH_BAR_WIDTH = 2
export const SPEECH_BAR_GAP = 1
export const SPEECH_BAR_STRIDE = SPEECH_BAR_WIDTH + SPEECH_BAR_GAP
export const SPEECH_BAR_MIN_HEIGHT = 2
export const SPEECH_BAR_MAX_HEIGHT = 14
/** The track grows left to right up to this share of the overlay's free width. */
export const SPEECH_WAVEFORM_MAX_WIDTH_RATIO = 0.6
/** Displayed bars per second: one cell is ~333 ms. */
export const SPEECH_BARS_PER_SECOND = 3
/** Loudness frames are aggregated into one bar per cell. */
export const SPEECH_CELL_MS = 1000 / SPEECH_BARS_PER_SECOND
/** Loudness mapped by the bar height; quiet maps to the minimum, loud to the maximum. */
export const SPEECH_LOUDNESS_FLOOR_DB = -50
export const SPEECH_LOUDNESS_CEILING_DB = -10

export interface SpeechBar {
    /** Cell start time; identifies the bar across re-layouts. */
    readonly offsetMs: number
    readonly level: number
    readonly height: number
}

/** A bar positioned on the scrolling timeline. */
export interface PlacedBar extends SpeechBar {
    /** Distance from the track's left edge; negative while a new bar slides in. */
    readonly x: number
}

/** A bar while it slides from its previous slot to the new one. */
interface AnimatedBar {
    readonly offsetMs: number
    readonly height: number
    readonly from: number
    readonly to: number
    readonly start: number
    readonly duration: number
}

export interface SpeechWaveformProps {
    readonly frames: readonly SpeechWaveformFrame[]
    /** Free width in pixels available to the track; defaults to the measured container. */
    readonly width?: number
    readonly maxBarHeight?: number
}

function loudnessOf(levelDb: number): number {
    const span = SPEECH_LOUDNESS_CEILING_DB - SPEECH_LOUDNESS_FLOOR_DB
    const clamped = Math.min(SPEECH_LOUDNESS_CEILING_DB, Math.max(SPEECH_LOUDNESS_FLOOR_DB, levelDb))
    return (clamped - SPEECH_LOUDNESS_FLOOR_DB) / span
}

/**
 * Drops silence from the frames, keeping short quiet gaps with a hangover so
 * soft syllables are not cut into separate islands.
 */
export function audibleFrames(frames: readonly SpeechWaveformFrame[]): SpeechWaveformFrame[] {
    const audible: SpeechWaveformFrame[] = []
    let quietRunStart: number | undefined
    let pending: SpeechWaveformFrame[] = []
    for (const frame of frames) {
        if (frame.levelDb > SPEECH_SILENCE_GATE_DB) {
            if (quietRunStart !== undefined) {
                const quietRunMs = frame.offsetMs - quietRunStart
                if (quietRunMs <= SPEECH_SILENCE_HANGOVER_MS) audible.push(...pending)
                pending = []
                quietRunStart = undefined
            }
            audible.push(frame)
            continue
        }
        if (quietRunStart === undefined) quietRunStart = frame.offsetMs
        pending.push(frame)
    }
    return audible
}

/**
 * Maps audible frames to bar heights, one bar per 333 ms cell.
 *
 * A cell takes the peak loudness of its frames so a short syllable is not lost
 * inside the cell. Loudness drives height, never brightness.
 */
export function toSpeechBars(frames: readonly SpeechWaveformFrame[], maxBarHeight = SPEECH_BAR_MAX_HEIGHT): SpeechBar[] {
    const cells = new Map<number, SpeechWaveformFrame>()
    for (const frame of audibleFrames(frames)) {
        const cell = Math.floor(frame.offsetMs / SPEECH_CELL_MS)
        const current = cells.get(cell)
        if (!current || frame.levelDb > current.levelDb) cells.set(cell, frame)
    }
    return [...cells.entries()]
        .sort(([left], [right]) => left - right)
        .map(([cell, frame]) => {
            const level = loudnessOf(frame.levelDb)
            const height = SPEECH_BAR_MIN_HEIGHT + level * (maxBarHeight - SPEECH_BAR_MIN_HEIGHT)
            return { offsetMs: Math.round(cell * SPEECH_CELL_MS), level, height: Math.round(height * 10) / 10 }
        })
}

/** How many bars fit inside a track capped at `capWidth` pixels. */
export function trackCapacity(capWidth: number): number {
    return Math.max(1, Math.floor((capWidth + SPEECH_BAR_GAP) / SPEECH_BAR_STRIDE))
}

/** Cubic ease-in-out: every slide starts slowly, speeds up, then settles. */
function easeInOut(progress: number): number {
    return progress < 0.5 ? 4 * progress * progress * progress : 1 - (-2 * progress + 2) ** 3 / 2
}

/** Where a bar currently sits between its previous and next slot. */
function slotAt(bar: AnimatedBar, now: number): number {
    if (bar.duration <= 0) return bar.to
    const progress = Math.min(1, Math.max(0, (now - bar.start) / bar.duration))
    return bar.from + (bar.to - bar.from) * easeInOut(progress)
}

function useElementWidth(fallback: number): [RefObject<HTMLDivElement>, number] {
    const ref = useRef<HTMLDivElement>(null)
    const [width, setWidth] = useState(fallback)
    useEffect(() => {
        const element = ref.current
        if (!element) return
        const update = () => setWidth(element.clientWidth)
        update()
        const observer = new ResizeObserver(update)
        observer.observe(element)
        return () => observer.disconnect()
    }, [])
    return [ref, width]
}

/**
 * Scrolling loudness timeline for an active recording.
 *
 * Each audible 333 ms cell is a rectangular vertical bar whose height is
 * loudness, drawn in the text color only. Audible bars stay packed against the
 * left edge, so silence never leaves a hole: a new bar enters at the left and
 * every older bar gives way by one slot. Each give-way is an ease-in-out slide
 * (accelerate, then settle) driven on animation frames; after a silent stretch
 * the slide spans the skipped time, speeding up to cover the missing cells and
 * slowing down as it lands. The track widens with its bars up to 60% of the
 * free width, then keeps that width while the oldest bar leaves on the right.
 */
export function SpeechWaveform({ frames, width, maxBarHeight = SPEECH_BAR_MAX_HEIGHT }: SpeechWaveformProps) {
    const [ref, measuredWidth] = useElementWidth(0)
    const availableWidth = width ?? measuredWidth
    const capWidth = Math.max(0, Math.floor(availableWidth * SPEECH_WAVEFORM_MAX_WIDTH_RATIO))
    const capacity = trackCapacity(capWidth)
    const bars = useMemo(() => toSpeechBars(frames, maxBarHeight), [frames, maxBarHeight])
    const [, render] = useReducer((value: number) => value + 1, 0)
    const animatedRef = useRef<AnimatedBar[]>([])
    const rafRef = useRef<number | undefined>(undefined)

    useEffect(() => {
        const now = performance.now()
        const visible = bars.slice(-capacity).reverse()
        const previous = new Map(animatedRef.current.map((bar) => [bar.offsetMs, bar]))
        const newest = previous.size > 0 ? animatedRef.current[0] : undefined
        const silentMs = newest ? Math.max(0, visible[0].offsetMs - newest.offsetMs - SPEECH_CELL_MS) : 0
        // A silent stretch stretches the slide so the motion speeds up across
        // the missing cells, then slows as it settles.
        const idleBonus = Math.min(2 * SPEECH_CELL_MS, silentMs)
        animatedRef.current = visible.map((bar, index) => {
            const to = index * SPEECH_BAR_STRIDE
            const known = previous.get(bar.offsetMs)
            if (known)
                return {
                    ...known,
                    height: bar.height,
                    from: slotAt(known, now),
                    to,
                    start: now,
                    duration: SPEECH_CELL_MS + idleBonus,
                }
            const from = previous.size > 0 ? -SPEECH_BAR_STRIDE : to
            return {
                offsetMs: bar.offsetMs,
                height: bar.height,
                from,
                to,
                start: now,
                duration: previous.size > 0 ? SPEECH_CELL_MS + idleBonus : 0,
            }
        })
        render()

        if (rafRef.current !== undefined || !animatedRef.current.some((bar) => slotAt(bar, now) < bar.to)) return
        const step = () => {
            const time = performance.now()
            render()
            const moving = animatedRef.current.some((bar) => time < bar.start + bar.duration)
            if (moving) rafRef.current = requestAnimationFrame(step)
            else {
                rafRef.current = undefined
                render()
            }
        }
        rafRef.current = requestAnimationFrame(step)
    }, [bars, capacity])

    useEffect(
        () => () => {
            if (rafRef.current !== undefined) cancelAnimationFrame(rafRef.current)
            rafRef.current = undefined
        },
        [],
    )

    const now = performance.now()
    const placed = animatedRef.current.map((bar) => ({ ...bar, x: slotAt(bar, now) }))
    const trackWidth =
        placed.length === 0
            ? 0
            : Math.min(
                  capWidth,
                  placed.reduce((widest, bar) => Math.max(widest, bar.x + SPEECH_BAR_WIDTH), 0),
              )
    return (
        <div
            aria-hidden="true"
            className="relative flex min-w-0 flex-1 items-center overflow-hidden"
            data-bars={placed.length}
            data-testid="speech-waveform"
            ref={ref}
            style={{ height: maxBarHeight }}>
            <div className="relative h-full overflow-hidden" style={{ width: trackWidth }}>
                {placed.map((bar) => (
                    <span
                        className="absolute top-1/2 left-0 bg-current"
                        data-offset={bar.offsetMs}
                        key={bar.offsetMs}
                        style={{
                            width: SPEECH_BAR_WIDTH,
                            height: bar.height,
                            transform: `translate3d(${bar.x}px, -50%, 0)`,
                        }}
                    />
                ))}
            </div>
        </div>
    )
}
