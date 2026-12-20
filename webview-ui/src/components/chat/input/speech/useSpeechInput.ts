import { EmptyRequest } from "@shared/proto/dline/common"
import { type SpeechInputEvent, SpeechInputState } from "@shared/proto/dline/speech"
import { SPEECH_FRAME_DURATION_MS, SPEECH_MAX_DURATION_MS } from "@shared/speech/audio-level"
import { useCallback, useEffect, useRef, useState } from "react"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { SpeechServiceClient } from "@/services/grpc-client"
import type { ComposerDraft } from "../semantic-composer/useComposerDraft"
import type { SpeechInputPhase } from "./SpeechInputButton"
import type { SpeechOverlayStatus } from "./SpeechInputOverlay"
import type { SpeechWaveformFrame } from "./SpeechWaveform"

/** Local phase union; `error` keeps the composer usable while the failure notice shows. */
export type SpeechInputStatus = "idle" | "starting" | "recording" | "transcribing" | "error"

/** A failure stays tied to the draft it happened on, so the next input edit dismisses it. */
interface SpeechFailure {
    readonly message: string
    readonly segments: ComposerDraft["state"]["segments"]
}

export interface SpeechInputView {
    /** The microphone control belongs to the composer only while the feature is enabled. */
    readonly visible: boolean
    readonly phase: SpeechInputPhase
    readonly overlayStatus: SpeechOverlayStatus | undefined
    readonly elapsedMs: number
    readonly frames: readonly SpeechWaveformFrame[]
    readonly errorMessage: string | undefined
    readonly toggle: () => void
    readonly cancel: () => Promise<void>
}

const MAX_FRAMES = Math.ceil(SPEECH_MAX_DURATION_MS / SPEECH_FRAME_DURATION_MS)
const FAILURE_NOTICE_MS = 10_000

function toFrame(frame: { offsetMs: number; levelDb: number }): SpeechWaveformFrame {
    return { offsetMs: frame.offsetMs, levelDb: frame.levelDb }
}

function errorMessageOf(error: unknown): string {
    if (error instanceof Error && error.message.trim()) return error.message
    if (typeof error === "string" && error.trim()) return error
    return "Speech input failed."
}

/**
 * Voice input state machine for the composer.
 *
 * Recording and transcription live in the extension host; this hook owns only
 * the view state, the bounded waveform buffer and the composer handoff. A
 * failed stop leaves the overlay and clears the recording before showing the
 * failure near the input; transcribed text is written as a normal draft edit
 * so nothing is sent automatically.
 */
export function useSpeechInput(composer: ComposerDraft): SpeechInputView {
    const { speechInputEnabled, profileCatalogRevision } = useExtensionState()
    const enabled = speechInputEnabled === true
    const [status, setStatus] = useState<SpeechInputStatus>("idle")
    const [profilesAvailable, setProfilesAvailable] = useState(false)
    const [profilesSettled, setProfilesSettled] = useState(false)
    const [recorderAvailable, setRecorderAvailable] = useState(false)
    const [frames, setFrames] = useState<SpeechWaveformFrame[]>([])
    const [elapsedMs, setElapsedMs] = useState(0)
    const [failure, setFailure] = useState<SpeechFailure>()

    const statusRef = useRef<SpeechInputStatus>("idle")
    const startedAtRef = useRef(0)
    const cancelRequestedRef = useRef(false)
    const setTextRef = useRef(composer.setText)
    setTextRef.current = composer.setText
    const finishRef = useRef<() => Promise<void>>(async () => {})
    const eventRef = useRef<(event: SpeechInputEvent) => void>(() => {})

    const updateStatus = useCallback((next: SpeechInputStatus) => {
        statusRef.current = next
        setStatus(next)
    }, [])
    const segmentsRef = useRef(composer.state.segments)
    segmentsRef.current = composer.state.segments
    const reportFailure = useCallback((message: string) => {
        setFailure({ message, segments: segmentsRef.current })
    }, [])

    useEffect(() => {
        if (!failure) return
        const dismiss = () => {
            setFailure((current) => (current === failure ? undefined : current))
            if (statusRef.current === "error") updateStatus("idle")
        }
        if (!enabled || failure.segments !== composer.state.segments) {
            dismiss()
            return
        }
        const timer = window.setTimeout(dismiss, FAILURE_NOTICE_MS)
        return () => window.clearTimeout(timer)
    }, [composer.state.segments, enabled, failure, updateStatus])

    const clearRecording = useCallback(() => {
        setFrames([])
        setElapsedMs(0)
    }, [])

    // biome-ignore lint/correctness/useExhaustiveDependencies: profileCatalogRevision re-fetches the Profile list when the catalog changes.
    useEffect(() => {
        if (!enabled) {
            setProfilesAvailable(false)
            setRecorderAvailable(false)
            setProfilesSettled(false)
            return
        }
        let active = true
        setProfilesSettled(false)
        SpeechServiceClient.listSpeechProfiles(EmptyRequest.create())
            .then((response) => {
                if (!active) return
                setProfilesAvailable(response.profiles.length > 0)
                setRecorderAvailable(response.recorderAvailable === true)
                setProfilesSettled(true)
            })
            .catch(() => {
                if (!active) return
                setProfilesAvailable(false)
                setRecorderAvailable(false)
                setProfilesSettled(true)
            })
        return () => {
            active = false
        }
    }, [enabled, profileCatalogRevision])

    const finishRecording = useCallback(async () => {
        if (statusRef.current !== "recording") return
        updateStatus("transcribing")
        try {
            const response = await SpeechServiceClient.stopSpeechInput(EmptyRequest.create())
            if (cancelRequestedRef.current) return
            const transcript = response.text.trim()
            if (transcript) {
                setTextRef.current((current) => {
                    if (current.trim().length === 0) return transcript
                    return current.endsWith(" ") || current.endsWith("\n")
                        ? `${current}${transcript}`
                        : `${current} ${transcript}`
                })
            }
            updateStatus("idle")
            setFailure(undefined)
            clearRecording()
        } catch (error) {
            if (cancelRequestedRef.current) {
                updateStatus("idle")
                clearRecording()
                return
            }
            updateStatus("error")
            reportFailure(errorMessageOf(error))
            clearRecording()
        }
    }, [clearRecording, reportFailure, updateStatus])
    finishRef.current = finishRecording

    const start = useCallback(async () => {
        if (statusRef.current !== "idle" && statusRef.current !== "error") return
        cancelRequestedRef.current = false
        setFailure(undefined)
        clearRecording()
        updateStatus("starting")
        try {
            await SpeechServiceClient.startSpeechInput(EmptyRequest.create())
            if (cancelRequestedRef.current) return
            startedAtRef.current = Date.now()
            setRecorderAvailable(true)
            updateStatus("recording")
        } catch (error) {
            if (cancelRequestedRef.current) {
                updateStatus("idle")
                return
            }
            updateStatus("error")
            reportFailure(errorMessageOf(error))
            clearRecording()
        }
    }, [clearRecording, reportFailure, updateStatus])

    const cancel = useCallback(async () => {
        if (statusRef.current === "idle" || statusRef.current === "error") return
        cancelRequestedRef.current = true
        updateStatus("idle")
        clearRecording()
        setFailure(undefined)
        try {
            await SpeechServiceClient.cancelSpeechInput(EmptyRequest.create())
        } catch (error) {
            reportFailure(errorMessageOf(error))
        }
    }, [clearRecording, reportFailure, updateStatus])

    const toggle = useCallback(() => {
        if (statusRef.current === "recording") {
            void finishRecording()
            return
        }
        if (statusRef.current === "idle" || statusRef.current === "error") {
            void start()
        }
    }, [finishRecording, start])

    eventRef.current = (event: SpeechInputEvent) => {
        if (event.snapshot) {
            if (event.error) {
                if (cancelRequestedRef.current) return
                updateStatus("error")
                reportFailure(event.error.message || "Speech input failed.")
                clearRecording()
                return
            }
            if (event.state === SpeechInputState.SPEECH_INPUT_STATE_RECORDING) {
                setRecorderAvailable(true)
                const snapshotFrames = event.frames.map(toFrame)
                if (statusRef.current === "idle" || statusRef.current === "error") {
                    const latest = snapshotFrames.at(-1)
                    const elapsed = latest ? latest.offsetMs + SPEECH_FRAME_DURATION_MS : 0
                    startedAtRef.current = Date.now() - elapsed
                    updateStatus("recording")
                }
                if (statusRef.current === "recording") {
                    setFrames(snapshotFrames.slice(-MAX_FRAMES))
                    setElapsedMs((current) => {
                        const latest = snapshotFrames.at(-1)
                        return latest ? Math.max(current, latest.offsetMs + SPEECH_FRAME_DURATION_MS) : current
                    })
                }
            } else if (event.state === SpeechInputState.SPEECH_INPUT_STATE_TRANSCRIBING) {
                if (statusRef.current === "recording" || statusRef.current === "starting") {
                    updateStatus("transcribing")
                }
            } else if (statusRef.current !== "transcribing") {
                updateStatus("idle")
                clearRecording()
            }
            return
        }
        if (event.frame && statusRef.current === "recording") {
            const frame = toFrame(event.frame)
            setFrames((current) => [...current, frame].slice(-MAX_FRAMES))
            setElapsedMs((current) => Math.max(current, frame.offsetMs + SPEECH_FRAME_DURATION_MS))
        }
        if (event.autoStopped && statusRef.current === "recording") {
            void finishRef.current()
        }
    }

    useEffect(() => {
        if (!enabled) return
        const unsubscribe = SpeechServiceClient.subscribeToSpeechInput(EmptyRequest.create(), {
            onResponse: (event) => eventRef.current(event),
            onError: () => {},
            onComplete: () => {},
        })
        return unsubscribe
    }, [enabled])

    useEffect(() => {
        if (status !== "recording") return
        const tick = () => {
            setElapsedMs((current) => Math.max(current, Date.now() - startedAtRef.current))
        }
        const timer = window.setInterval(tick, 250)
        return () => window.clearInterval(timer)
    }, [status])

    const available = profilesAvailable && profilesSettled && recorderAvailable
    const overlayStatus: SpeechOverlayStatus | undefined =
        status === "starting" || status === "recording" || status === "transcribing" ? status : undefined
    const phase: SpeechInputPhase =
        overlayStatus ?? (status === "idle" || status === "error" ? (available ? "idle" : "unavailable") : "unavailable")
    const errorMessage = failure && failure.segments === composer.state.segments ? failure.message : undefined

    return {
        // Unavailable keeps the control visible and clickable: a click requests the
        // microphone again instead of locking the feature out after a failed probe.
        visible: enabled,
        phase,
        overlayStatus,
        elapsedMs,
        frames,
        errorMessage,
        toggle,
        cancel,
    }
}
