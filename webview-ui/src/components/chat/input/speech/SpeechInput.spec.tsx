import { type SpeechInputEvent, SpeechInputState } from "@shared/proto/dline/speech"
import { act, render, renderHook, screen, waitFor } from "@testing-library/react"
import React, { createElement } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import type { ComposerDraft } from "../semantic-composer/useComposerDraft"
import * as SpeechStories from "./SpeechInput.stories"
import { useSpeechInput } from "./useSpeechInput"

const mocks = vi.hoisted(() => ({
    state: { speechInputEnabled: true, profileCatalogRevision: 1 } as Record<string, unknown>,
    listSpeechProfiles: vi.fn(),
    subscribeToSpeechInput: vi.fn(),
    startSpeechInput: vi.fn(),
    stopSpeechInput: vi.fn(),
    cancelSpeechInput: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => mocks.state,
}))

vi.mock("@/services/grpc-client", () => ({
    SpeechServiceClient: {
        listSpeechProfiles: (...args: unknown[]) => mocks.listSpeechProfiles(...args),
        subscribeToSpeechInput: (...args: unknown[]) => mocks.subscribeToSpeechInput(...args),
        startSpeechInput: (...args: unknown[]) => mocks.startSpeechInput(...args),
        stopSpeechInput: (...args: unknown[]) => mocks.stopSpeechInput(...args),
        cancelSpeechInput: (...args: unknown[]) => mocks.cancelSpeechInput(...args),
    },
}))

type Subscription = {
    onResponse: (event: SpeechInputEvent) => void
    onError: (error: Error) => void
    onComplete: () => void
}

let subscription: Subscription | undefined
const unsubscribe = vi.fn()

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

function event(overrides: Partial<SpeechInputEvent> = {}): SpeechInputEvent {
    return {
        state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
        profileId: undefined,
        frames: [],
        snapshot: false,
        autoStopped: false,
        ...overrides,
    } as SpeechInputEvent
}

function recordingSnap(frames: readonly { offsetMs: number; levelDb: number }[] = []) {
    return event({
        state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
        frames: frames.map((frame) => ({ ...frame })),
        snapshot: true,
    })
}

function makeComposer(initial = "") {
    let text = initial
    let state = { segments: [] as unknown[] }
    const setText = vi.fn((next: string | ((current: string) => string)) => {
        text = typeof next === "function" ? next(text) : next
    })
    const noop = () => {}
    const composer = {
        engine: {} as never,
        get state() {
            return state
        },
        draftId: "draft-1",
        documentId: "document-1",
        flatText: initial,
        sendRefusal: undefined,
        reportSendRefusal: noop,
        load: () => ({ draftId: "draft-1", documentId: "document-1" }),
        clear: noop,
        retire: noop,
        setText,
    } as unknown as ComposerDraft
    const edit = () => {
        state = { segments: [Symbol("edit")] }
    }
    return { composer, setText, edit, text: () => text }
}

const wrapper = ({ children }: { children: React.ReactNode }) => <UiLanguageProvider language="en">{children}</UiLanguageProvider>

beforeEach(() => {
    subscription = undefined
    unsubscribe.mockClear()
    mocks.state.speechInputEnabled = true
    mocks.state.profileCatalogRevision = 1
    mocks.listSpeechProfiles.mockReset().mockResolvedValue({
        profiles: [{ profileId: "p1", name: "DeepSeek", provider: "deepseek", providerDisplayName: "DeepSeek" }],
        selectedProfileId: "p1",
        enabled: true,
        recorderAvailable: true,
    })
    mocks.subscribeToSpeechInput.mockReset().mockImplementation((_request: unknown, callbacks: Subscription) => {
        subscription = callbacks
        return unsubscribe
    })
    mocks.startSpeechInput.mockReset()
    mocks.stopSpeechInput.mockReset()
    mocks.cancelSpeechInput.mockReset().mockResolvedValue({})
})

describe("useSpeechInput state machine", () => {
    it("starts, records frames, transcribes into the existing draft and returns to idle without sending", async () => {
        const draft = makeComposer("Existing draft")
        const start = deferred<SpeechInputEvent>()
        const stop = deferred<{ text: string }>()
        mocks.startSpeechInput.mockReturnValue(start.promise)
        mocks.stopSpeechInput.mockReturnValue(stop.promise)
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))

        act(() => result.current.toggle())
        expect(result.current.phase).toBe("starting")
        expect(result.current.overlayStatus).toBe("starting")
        await act(async () => start.resolve(recordingSnap()))
        await waitFor(() => expect(result.current.phase).toBe("recording"))

        await act(async () => {
            subscription?.onResponse(
                event({
                    state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
                    frame: { offsetMs: 0, levelDb: -20 },
                }),
            )
            subscription?.onResponse(
                event({
                    state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
                    frame: { offsetMs: 100, levelDb: -18 },
                }),
            )
        })
        expect(result.current.frames).toHaveLength(2)
        expect(result.current.elapsedMs).toBeGreaterThanOrEqual(200)

        act(() => result.current.toggle())
        expect(result.current.phase).toBe("transcribing")
        expect(result.current.overlayStatus).toBe("transcribing")

        await act(async () => stop.resolve({ text: "from voice" }))
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        expect(result.current.overlayStatus).toBeUndefined()
        expect(result.current.frames).toEqual([])
        expect(draft.setText).toHaveBeenCalledTimes(1)
        expect(draft.text()).toBe("Existing draft from voice")
    })

    it("replaces an empty draft with the transcript", async () => {
        const draft = makeComposer("")
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        mocks.stopSpeechInput.mockResolvedValue({ text: "hello world" })
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))

        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.phase).toBe("recording"))
        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        expect(draft.text()).toBe("hello world")
    })

    it("cancels during recording without writing text and clears the overlay", async () => {
        const draft = makeComposer("keep me")
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.phase).toBe("recording"))
        await act(async () => {
            subscription?.onResponse(
                event({
                    state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
                    frame: { offsetMs: 0, levelDb: -22 },
                }),
            )
        })

        await act(async () => {
            await result.current.cancel()
        })
        expect(mocks.cancelSpeechInput).toHaveBeenCalledTimes(1)
        expect(result.current.phase).toBe("idle")
        expect(result.current.overlayStatus).toBeUndefined()
        expect(result.current.frames).toEqual([])
        expect(result.current.errorMessage).toBeUndefined()
        expect(draft.setText).not.toHaveBeenCalled()
        expect(draft.text()).toBe("keep me")
    })

    it("transcribes after the host auto-stops at the duration limit", async () => {
        const draft = makeComposer("")
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        mocks.stopSpeechInput.mockResolvedValue({ text: "auto stopped transcript" })
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.phase).toBe("recording"))

        await act(async () => {
            subscription?.onResponse(
                event({
                    state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
                    autoStopped: true,
                }),
            )
        })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        expect(mocks.stopSpeechInput).toHaveBeenCalledTimes(1)
        expect(draft.text()).toBe("auto stopped transcript")
    })

    it("closes the overlay, clears the recording and keeps the draft when transcription fails after host retries", async () => {
        const draft = makeComposer("typed before failure")
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        mocks.stopSpeechInput.mockRejectedValue(new Error("Speech transcription failed after 3 attempts."))
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.phase).toBe("recording"))
        await act(async () => {
            subscription?.onResponse(
                event({
                    state: SpeechInputState.SPEECH_INPUT_STATE_RECORDING,
                    frame: { offsetMs: 0, levelDb: -15 },
                }),
            )
        })

        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.errorMessage).toBe("Speech transcription failed after 3 attempts."))
        expect(result.current.phase).toBe("idle")
        expect(result.current.overlayStatus).toBeUndefined()
        expect(result.current.frames).toEqual([])
        expect(result.current.elapsedMs).toBe(0)
        expect(draft.setText).not.toHaveBeenCalled()
        expect(draft.text()).toBe("typed before failure")

        // A new user-initiated attempt clears the failure and starts fresh.
        const nextStart = deferred<SpeechInputEvent>()
        mocks.startSpeechInput.mockReturnValue(nextStart.promise)
        act(() => result.current.toggle())
        expect(result.current.errorMessage).toBeUndefined()
        expect(result.current.phase).toBe("starting")
    })

    it("handles a mid-recording host failure event and clears the recording", async () => {
        const draft = makeComposer("")
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.phase).toBe("recording"))

        await act(async () => {
            subscription?.onResponse(
                event({
                    snapshot: true,
                    state: SpeechInputState.SPEECH_INPUT_STATE_IDLE,
                    error: { code: "recorder_unavailable", message: "Microphone is unavailable." } as never,
                }),
            )
        })
        expect(result.current.phase).toBe("idle")
        expect(result.current.errorMessage).toBe("Microphone is unavailable.")
        expect(result.current.frames).toEqual([])
    })

    it("gives each microphone failure ten seconds, even on an identical retry", async () => {
        const draft = makeComposer("keep this draft")
        const failure = new Error("No audio input device is available.")
        mocks.startSpeechInput.mockRejectedValue(failure)
        const { result, unmount } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        vi.useFakeTimers()
        try {
            await act(async () => result.current.toggle())
            expect(result.current.errorMessage).toBe(failure.message)
            act(() => void vi.advanceTimersByTime(6_000))
            await act(async () => result.current.toggle())
            act(() => void vi.advanceTimersByTime(9_999))
            expect(result.current.errorMessage).toBe(failure.message)
            act(() => void vi.advanceTimersByTime(1))
            expect(result.current.errorMessage).toBeUndefined()
            expect(draft.text()).toBe("keep this draft")
            mocks.startSpeechInput.mockResolvedValue(recordingSnap())
            await act(async () => result.current.toggle())
            expect(result.current.phase).toBe("recording")
        } finally {
            unmount()
            vi.useRealTimers()
        }
    })

    it("clears the failure notice after the next input edits the draft", async () => {
        const draft = makeComposer("")
        mocks.startSpeechInput.mockRejectedValue(new Error("Speech recording could not start."))
        const { result, rerender } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        await act(async () => result.current.toggle())
        await waitFor(() => expect(result.current.errorMessage).toBe("Speech recording could not start."))
        expect(result.current.phase).toBe("idle")

        draft.edit()
        rerender()
        await waitFor(() => expect(result.current.errorMessage).toBeUndefined())
    })

    it("reconciles an active recording snapshot and ignores idle snapshots while transcribing", async () => {
        const draft = makeComposer("")
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        const stop = deferred<{ text: string }>()
        mocks.stopSpeechInput.mockReturnValue(stop.promise)
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("idle"))

        await act(async () => {
            subscription?.onResponse(
                recordingSnap([
                    { offsetMs: 0, levelDb: -20 },
                    { offsetMs: 100, levelDb: -25 },
                ]),
            )
        })
        expect(result.current.phase).toBe("recording")
        expect(result.current.frames).toHaveLength(2)
        expect(result.current.elapsedMs).toBeGreaterThanOrEqual(200)

        act(() => result.current.toggle())
        expect(result.current.phase).toBe("transcribing")
        await act(async () => {
            subscription?.onResponse(event({ snapshot: true, state: SpeechInputState.SPEECH_INPUT_STATE_IDLE }))
        })
        expect(result.current.phase).toBe("transcribing")
        await act(async () => stop.resolve({ text: "done" }))
        await waitFor(() => expect(result.current.phase).toBe("idle"))
        expect(draft.text()).toBe("done")
    })

    it("hides the control while disabled and marks it unavailable with no usable Profile", async () => {
        mocks.state.speechInputEnabled = false
        const draft = makeComposer("")
        const { result, rerender } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        expect(result.current.visible).toBe(false)
        expect(result.current.phase).toBe("unavailable")
        expect(mocks.listSpeechProfiles).not.toHaveBeenCalled()

        mocks.state.speechInputEnabled = true
        mocks.listSpeechProfiles.mockResolvedValue({ profiles: [], enabled: true, recorderAvailable: true })
        rerender()
        await waitFor(() => expect(result.current.visible).toBe(true))
        await waitFor(() => expect(result.current.phase).toBe("unavailable"))
    })

    it("keeps the control clickable so a failed microphone probe can request it again", async () => {
        mocks.listSpeechProfiles.mockResolvedValue({
            profiles: [{ profileId: "p1", name: "DeepSeek", provider: "deepseek", providerDisplayName: "DeepSeek" }],
            enabled: true,
            recorderAvailable: false,
        })
        mocks.startSpeechInput.mockResolvedValue(recordingSnap())
        const draft = makeComposer("")
        const { result } = renderHook(() => useSpeechInput(draft.composer), { wrapper })
        await waitFor(() => expect(result.current.phase).toBe("unavailable"))
        expect(result.current.visible).toBe(true)

        await act(async () => result.current.toggle())
        expect(mocks.startSpeechInput).toHaveBeenCalledTimes(1)
        await waitFor(() => expect(result.current.phase).toBe("recording"))
    })
})

describe("SpeechInput stories", () => {
    const storyMeta = SpeechStories.default as { component?: React.ComponentType }

    it("exports stories covering idle, recording, transcribing and error states", () => {
        expect(Object.keys(SpeechStories)).toEqual(
            expect.arrayContaining(["States", "Timeline", "ButtonGlyphs", "InteractiveFlow", "ErrorState"]),
        )
        const component = storyMeta.component
        expect(component).toBeTruthy()
        const { container } = render(
            <UiLanguageProvider language="en">{component ? createElement(component) : null}</UiLanguageProvider>,
        )
        const overlays = Array.from(container.querySelectorAll('[data-testid="speech-input-overlay"]'))
        const statuses = overlays.map((node) => node.getAttribute("data-status"))
        expect(statuses).toEqual(expect.arrayContaining(["starting", "recording", "transcribing"]))
        const phases = Array.from(container.querySelectorAll('[data-testid="speech-input-button"]')).map((node) =>
            node.getAttribute("data-phase"),
        )
        expect(phases).toEqual(expect.arrayContaining(["idle", "recording", "starting", "transcribing", "unavailable"]))
        expect(container.textContent).toContain("Voice input failed: transcription failed after 3 retries.")
    })

    it("renders the dedicated ErrorState story without an overlay and with the failure notice", () => {
        const ErrorStory = SpeechStories.ErrorState as unknown as { render?: () => React.ReactElement }
        const { container } = render(<UiLanguageProvider language="en">{ErrorStory.render?.()}</UiLanguageProvider>)
        expect(container.querySelector('[data-testid="speech-input-overlay"]')).toBeNull()
        expect(screen.getByRole("status").textContent).toContain("Voice input failed")
        expect(container.textContent).toContain("Refactor the composer action")
    })
})
