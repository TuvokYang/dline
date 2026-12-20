import { AudioLinesIcon, MicIcon } from "lucide-react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { SpeechWaveform, type SpeechWaveformFrame } from "./SpeechWaveform"

export type SpeechOverlayStatus = "starting" | "recording" | "transcribing"

export interface SpeechInputOverlayProps {
    readonly status: SpeechOverlayStatus
    /** Recording elapsed time; shown as m:ss while recording. */
    readonly elapsedMs?: number
    /** Loudness frames from the recording; drives the scrolling timeline. */
    readonly frames?: readonly SpeechWaveformFrame[]
}

function formatElapsed(elapsedMs: number): string {
    const totalSeconds = Math.max(0, Math.floor(elapsedMs / 1000))
    const minutes = Math.floor(totalSeconds / 60)
    const seconds = totalSeconds % 60
    return `${minutes}:${seconds.toString().padStart(2, "0")}`
}

/**
 * Covers the composer while voice input owns the microphone.
 *
 * The overlay is an opaque layer over the editor, so pointer input never
 * reaches the draft beneath it; the composer makes its editor read-only while
 * recording to block the keyboard as well. It only reports state: the cancel
 * action shares the send button's single position, so this layer carries no
 * button of its own. Recording and transcription stay in the extension host.
 * While recording, the waveform scrolls with loudness-driven bar heights;
 * silent spans are dropped rather than drawn as empty time.
 */
export function SpeechInputOverlay({ status, elapsedMs, frames = [] }: SpeechInputOverlayProps) {
    const { t } = useUiTranslation()
    const text =
        status === "starting"
            ? t("chatInput.speech.starting")
            : status === "recording"
              ? t("chatInput.speech.recording")
              : t("chatInput.speech.transcribing")

    return (
        <div
            aria-label={text}
            aria-live="polite"
            className="absolute inset-0 z-20 flex items-center gap-2 rounded-chat border border-(--vscode-focusBorder) bg-(--vscode-input-background) pl-3 pr-20"
            data-status={status}
            data-testid="speech-input-overlay"
            role="status">
            <div className="flex min-w-0 flex-1 items-center gap-2 text-(--vscode-foreground)">
                <span
                    aria-hidden="true"
                    className={[
                        "inline-flex size-[22px] shrink-0 items-center justify-center rounded-full",
                        status === "recording" ? "bg-error/20 text-error" : "bg-toolbar-hover text-description",
                    ].join(" ")}>
                    {status === "recording" ? (
                        <MicIcon className="size-[13px] animate-pulse" />
                    ) : (
                        <AudioLinesIcon className="size-[13px] animate-pulse" />
                    )}
                </span>
                <span className="truncate text-xs font-medium">{text}</span>
                {status === "recording" && elapsedMs !== undefined ? (
                    <span className="shrink-0 text-xs tabular-nums text-description">{formatElapsed(elapsedMs)}</span>
                ) : null}
                {status === "recording" ? <SpeechWaveform frames={frames} /> : null}
            </div>
        </div>
    )
}
