import type { Meta, StoryObj } from "@storybook/react-vite"
import { useEffect, useRef, useState } from "react"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { composerShortcutLabels } from "@/utils/chat-input-shortcut"
import { ComposerActionButton } from "../composer-action/ComposerActionButton"
import type { ComposerActionState } from "../composer-action/composer-action"
import { SpeechInputButton, type SpeechInputPhase } from "./SpeechInputButton"
import { SpeechInputOverlay, type SpeechOverlayStatus } from "./SpeechInputOverlay"
import { SPEECH_SILENCE_GATE_DB, type SpeechWaveformFrame } from "./SpeechWaveform"

const SHORTCUTS = composerShortcutLabels("enter")
const IDLE_SEND: ComposerActionState = { canSend: true, canQueue: false, canCancel: false, hasContent: false }
/** Voice input takes the send button's single position: it becomes Cancel. */
const VOICE_CANCEL: ComposerActionState = { canSend: false, canQueue: false, canCancel: true, hasContent: false }

const caption = { fontSize: 11, color: "var(--vscode-descriptionForeground)" } as const

/**
 * A composer frame at the real sidebar width, with the speech button placed
 * left of the send button as `ChatTextArea` positions it.
 */
function ComposerFrame({
    label,
    phase,
    overlay,
    elapsedMs,
    frames,
    draft = "",
    onToggle,
    onCancel,
    error,
}: {
    label: string
    phase: SpeechInputPhase
    overlay?: SpeechOverlayStatus
    elapsedMs?: number
    frames?: readonly SpeechWaveformFrame[]
    draft?: string
    onToggle?: () => void
    onCancel?: () => void
    /** Failure notice shown near the composer once the overlay closes. */
    error?: string
}) {
    return (
        <div style={{ width: 360 }}>
            <div style={{ ...caption, fontSize: 12, marginBottom: 4 }}>{label}</div>
            <div
                style={{
                    position: "relative",
                    minHeight: "calc(3 * calc(var(--vscode-editor-font-size, 13px) * 1.5) + 18px)",
                    border: "1px solid var(--vscode-input-border)",
                    background: "var(--vscode-input-background)",
                    borderRadius: 2,
                    padding: "9px 60px 9px 9px",
                    fontSize: "var(--vscode-editor-font-size, 13px)",
                    lineHeight: "calc(var(--vscode-editor-font-size, 13px) * 1.5)",
                    color: "var(--vscode-input-foreground)",
                }}>
                {draft}
                {overlay ? <SpeechInputOverlay elapsedMs={elapsedMs} frames={frames} status={overlay} /> : null}
                <div
                    style={{
                        position: "absolute",
                        display: "flex",
                        alignItems: "center",
                        gap: 4,
                        right: 6,
                        bottom: 10,
                        zIndex: 30,
                    }}>
                    <SpeechInputButton onToggle={onToggle ?? (() => {})} phase={phase} />
                    <ComposerActionButton
                        onCancel={overlay ? async () => onCancel?.() : undefined}
                        onSend={() => {}}
                        shortcuts={SHORTCUTS}
                        state={overlay ? VOICE_CANCEL : IDLE_SEND}
                    />
                </div>
            </div>
            {error ? (
                <div role="status" style={{ ...caption, color: "var(--vscode-errorForeground)", marginTop: 4, fontSize: 12 }}>
                    {error}
                </div>
            ) : null}
        </div>
    )
}

const SAMPLE_DB = [-14, -34, -22, -12, -40, SPEECH_SILENCE_GATE_DB - 10, -28, -16, -11, -30, -48, -20, -13, -9, -24]

/** Frames at 100 ms intervals from a repeating loudness sample, quiet gaps included. */
function sampleFrames(count: number, offset = 0): SpeechWaveformFrame[] {
    return Array.from({ length: count }, (_, index) => ({
        offsetMs: offset + index * 100,
        levelDb: SAMPLE_DB[index % SAMPLE_DB.length],
    }))
}

/** Every speech state over the composer, side by side for design review. */
function SpeechStates() {
    return (
        <div style={{ display: "grid", gap: 20, padding: 16 }}>
            <ComposerFrame draft="Refactor the composer action" label="Idle: microphone left of send (enabled)" phase="idle" />
            <ComposerFrame
                elapsedMs={1_200}
                frames={sampleFrames(12)}
                label="Recording, 1.2 s: track narrow, still widening"
                overlay="recording"
                phase="recording"
            />
            <ComposerFrame
                elapsedMs={8_000}
                frames={sampleFrames(80)}
                label="Recording, 8 s: 60% width cap reached, newest on the left, oldest leaves right, silence dropped"
                overlay="recording"
                phase="recording"
            />
            <ComposerFrame elapsedMs={0} label="Recording, silence only: no bars" overlay="recording" phase="recording" />
            <ComposerFrame label="Starting the recorder" overlay="starting" phase="starting" />
            <ComposerFrame
                elapsedMs={4_500}
                frames={sampleFrames(45)}
                label="Transcribing after stop"
                overlay="transcribing"
                phase="transcribing"
            />
            <ComposerFrame
                draft="Refactor the composer action"
                error="Voice input failed: transcription failed after 3 retries."
                label="Error after retries are exhausted: overlay closed, recording cleared, draft preserved"
                phase="idle"
            />
            <ComposerFrame draft="Refactor the composer action" label="Feature off / no speech Profile" phase="unavailable" />
        </div>
    )
}

/**
 * Live timeline: 100 ms loudness frames arrive on a timer, one 333 ms cell
 * becomes a bar, and each bar squeezes in on the left, pushing older bars
 * right at three strides per second.
 */
function SpeechTimeline() {
    const [frames, setFrames] = useState<SpeechWaveformFrame[]>([])
    const indexRef = useRef(0)
    useEffect(() => {
        const timer = setInterval(() => {
            const offsetMs = indexRef.current * 100
            const speaking = Math.sin(offsetMs / 900) + Math.sin(offsetMs / 130) > -0.5
            const levelDb = speaking ? -12 - Math.abs(Math.sin(offsetMs / 370)) * 30 : SPEECH_SILENCE_GATE_DB - 8
            indexRef.current++
            setFrames((current) => [...current, { offsetMs, levelDb }].slice(-400))
        }, 100)
        return () => clearInterval(timer)
    }, [])
    const elapsedMs = frames.length === 0 ? 0 : frames[frames.length - 1].offsetMs + 100
    const dropFrames = () => {
        indexRef.current = 0
        setFrames([])
    }
    return (
        <div style={{ display: "grid", gap: 12, padding: 16 }}>
            <ComposerFrame
                elapsedMs={elapsedMs}
                frames={frames}
                label="Live: one bar squeezes in on the left every 333 ms, pushing older bars right; the track widens to 60% then holds; height is loudness; quiet adds no bars"
                onToggle={dropFrames}
                overlay="recording"
                phase="recording"
            />
            <span style={caption}>Toggle the mic to restart the timeline. Elapsed: {Math.floor(elapsedMs / 1000)} s.</span>
        </div>
    )
}

/** The mic button alone at 1x and enlarged, per phase. */
function SpeechButtonGlyphs() {
    const phases: SpeechInputPhase[] = ["idle", "starting", "recording", "transcribing", "unavailable"]
    return (
        <div style={{ display: "grid", gap: 20, padding: 16 }}>
            {[1, 3].map((scale) => (
                <div key={scale} style={{ display: "flex", gap: 28 * scale, alignItems: "flex-end" }}>
                    {phases.map((phase) => (
                        <div key={phase} style={{ display: "grid", justifyItems: "center", gap: 8 }}>
                            <div style={{ zoom: scale }}>
                                <SpeechInputButton onToggle={() => {}} phase={phase} />
                            </div>
                            <span style={caption}>
                                {phase} {scale}x
                            </span>
                        </div>
                    ))}
                </div>
            ))}
        </div>
    )
}

/** Interactive: toggle the mic to move between idle, recording and transcribing. */
function SpeechFlow() {
    const [phase, setPhase] = useState<SpeechInputPhase>("idle")
    const [draft, setDraft] = useState("")
    const [log, setLog] = useState("—")
    const overlay: SpeechOverlayStatus | undefined =
        phase === "starting" || phase === "recording" || phase === "transcribing" ? phase : undefined
    const toggle = () => {
        setPhase((current) => {
            if (current === "idle") return "recording"
            if (current === "recording") return "transcribing"
            if (current === "transcribing") {
                setDraft("This is the transcribed text placed in the composer")
                return "idle"
            }
            return current
        })
    }
    const cancel = () => {
        setLog("cancel")
        setPhase("idle")
    }
    return (
        <div style={{ display: "grid", gap: 12, padding: 16 }}>
            <ComposerFrame
                draft={draft}
                elapsedMs={12_000}
                label="Mic: record → transcribe → text inserted; the send button's position becomes Cancel"
                onCancel={cancel}
                onToggle={toggle}
                overlay={overlay}
                phase={phase}
            />
            <span style={caption}>Last cancel/action: {log}</span>
        </div>
    )
}

const meta: Meta<typeof SpeechStates> = {
    title: "Chat/SpeechInput",
    component: SpeechStates,
    decorators: [createStorybookDecorator({}, "p-2")],
}

export default meta
type Story = StoryObj<typeof SpeechStates>

export const States: Story = {}
export const Timeline: Story = { render: () => <SpeechTimeline /> }
export const ButtonGlyphs: Story = { render: () => <SpeechButtonGlyphs /> }
export const InteractiveFlow: Story = { render: () => <SpeechFlow /> }
export const ErrorState: Story = {
    render: () => (
        <div style={{ display: "grid", gap: 12, padding: 16 }}>
            <ComposerFrame
                draft="Refactor the composer action"
                error="Voice input failed: transcription failed after 3 retries."
                label="Error: overlay closed, recording cleared, failure shown near the composer, draft kept"
                phase="idle"
            />
        </div>
    ),
}
