import { AudioLinesIcon, LoaderCircleIcon, MicIcon } from "lucide-react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import "./speech-input-button.css"

/** Voice input phase as the button renders it; `unavailable` keeps the glyph muted. */
export type SpeechInputPhase = "idle" | "starting" | "recording" | "transcribing" | "unavailable"

export interface SpeechInputButtonProps {
    readonly phase: SpeechInputPhase
    /**
     * Starts recording from idle; stops and transcribes from recording.
     * Cancelling an active recording lives on the send button's position, so
     * this button never doubles as cancel.
     */
    readonly onToggle: () => void
    readonly disabled?: boolean
}

/**
 * The microphone button left of the composer's send button.
 *
 * Idle shows a microphone; recording swaps to a pulsing sound-wave glyph in the
 * error color, so the same control reads as live capture and ends it on click;
 * starting/transcribing disable it behind a spinner. Unavailable keeps the
 * glyph muted and explains why in the tooltip.
 */
export function SpeechInputButton({ phase, onToggle, disabled = false }: SpeechInputButtonProps) {
    const { t } = useUiTranslation()
    const label =
        phase === "idle"
            ? t("chatInput.speech.start")
            : phase === "starting"
              ? t("chatInput.speech.starting")
              : phase === "recording"
                ? t("chatInput.speech.recording")
                : phase === "transcribing"
                  ? t("chatInput.speech.transcribing")
                  : t("chatInput.speech.unavailable")
    const unavailable = phase === "unavailable"
    const busy = phase === "starting" || phase === "transcribing"
    const isDisabled = disabled || busy

    return (
        <button
            aria-busy={busy || undefined}
            aria-disabled={isDisabled}
            aria-label={label}
            className={[
                "speech-input-button inline-flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-foreground opacity-[0.85] shadow-none transition-[opacity,color] duration-150 hover:opacity-100 focus-visible:opacity-100 disabled:cursor-not-allowed disabled:opacity-50",
                phase === "recording" ? "text-error" : "",
                unavailable ? "opacity-50" : "",
            ]
                .filter(Boolean)
                .join(" ")}
            data-phase={phase}
            data-testid="speech-input-button"
            disabled={isDisabled}
            onClick={onToggle}
            title={label}
            type="button">
            {phase === "starting" || phase === "transcribing" ? (
                <LoaderCircleIcon aria-hidden="true" className="size-[15px] animate-spin" />
            ) : phase === "recording" ? (
                <AudioLinesIcon aria-hidden="true" className="size-[15px] animate-pulse" />
            ) : (
                <MicIcon aria-hidden="true" className="size-[15px]" />
            )}
        </button>
    )
}
