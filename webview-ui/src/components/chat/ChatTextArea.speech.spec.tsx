import { act, fireEvent, render, screen, waitFor } from "@testing-library/react"
import { useEffect } from "react"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import ChatTextArea from "./ChatTextArea"
import { useComposerDraft } from "./input/semantic-composer/useComposerDraft"

const mocks = vi.hoisted(() => ({
    state: {} as Record<string, unknown>,
    requestSwitch: vi.fn(async () => {}),
    listSpeechProfiles: vi.fn(),
    subscribeToSpeechInput: vi.fn(),
    startSpeechInput: vi.fn(),
    stopSpeechInput: vi.fn(),
    cancelSpeechInput: vi.fn(),
    editorBlur: vi.fn(),
    editorKeyDown: vi.fn(),
}))

vi.mock("@/context/ExtensionStateContext", () => ({
    useExtensionState: () => mocks.state,
}))

vi.mock("@/context/PlatformContext", () => ({
    usePlatform: () => ({ togglePlanActKeys: "Meta+Shift+P" }),
}))

vi.mock("@/utils/hooks", () => ({
    useMetaKeyDetection: () => ["Meta", "⌘"],
    useShortcut: () => {},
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

vi.mock("@/components/ui/tooltip", async () => {
    const React = await import("react")
    const pass = ({ children }: { children?: React.ReactNode }) => React.createElement(React.Fragment, null, children)
    return { Tooltip: pass, TooltipTrigger: pass, TooltipContent: () => null }
})

vi.mock("@/components/chat/input/semantic-composer/SemanticComposerEditor", async () => {
    const React = await import("react")
    return {
        SemanticComposerEditor: React.forwardRef<unknown, Record<string, unknown>>(function EditorDouble(props, ref) {
            React.useImperativeHandle(ref, () => ({
                focus: () => {},
                blur: () => mocks.editorBlur(),
                element: null,
                offsetAtPoint: () => 0,
                revealCaret: () => {},
            }))
            const onKeyDown = props.onKeyDown as ((event: unknown) => void) | undefined
            const onFocus = props.onFocus as (() => void) | undefined
            return React.createElement("div", {
                "data-testid": (props.testId as string) ?? "chat-input",
                contentEditable: true,
                onFocus,
                onKeyDown: (event: unknown) => {
                    mocks.editorKeyDown(event)
                    onKeyDown?.(event)
                },
                suppressContentEditableWarning: true,
            })
        }),
    }
})

vi.mock("@/components/chat/input/useComposerMenus", () => ({
    useComposerMenus: () => ({
        slash: {
            open: false,
            entries: [],
            selectedIndex: 0,
            setSelectedIndex: () => {},
            select: () => {},
            containerRef: { current: null },
        },
        mention: {
            open: false,
            results: [],
            loading: false,
            queryItems: [],
            searchQuery: "",
            selectedIndex: 0,
            selectedType: "",
            setSelectedIndex: () => {},
            select: () => {},
            containerRef: { current: null },
        },
        handleKeyDown: () => false,
        onMenuMouseDown: () => {},
        onEditorBlur: () => {},
    }),
}))

vi.mock("@/components/chat/input/useComposerResourceInput", () => ({
    useComposerResourceInput: () => ({
        handleDrop: () => {},
        handlePaste: () => {},
        handlePastedText: () => false,
        selectResources: () => {},
    }),
}))

vi.mock("@/components/chat/mode-switch/useModeSwitch", () => ({
    useModeSwitch: () => ({
        requestSwitch: mocks.requestSwitch,
        cancelSwitch: () => {},
        confirmSwitch: () => {},
        isSwitchPending: false,
        displayMode: "act",
        statusText: undefined,
    }),
}))

vi.mock("@/components/chat/task-header/ModelSwitcher", () => ({ default: () => null }))
vi.mock("@/components/chat/ServersToggleModal", () => ({ default: () => null }))
vi.mock("@/components/agent-capabilities/ClineRulesToggleModal", () => ({ default: () => null }))
vi.mock("@/components/chat/input/ChatInputRuntimeControls", () => ({ ChatInputRuntimeControls: () => null }))
vi.mock("@/components/chat/UsageBar", () => ({ UsageBar: () => null }))
vi.mock("@/components/chat/mode-switch/ModeSwitchDialog", () => ({ ModeSwitchDialog: () => null }))
vi.mock("@/components/chat/ContextMenu", () => ({ default: () => null }))
vi.mock("@/components/chat/SlashCommandMenu", () => ({ default: () => null }))
vi.mock("@/components/chat/chat-view/components/ChatUiText", () => ({ ChatUiText: () => null }))

type Subscription = {
    onResponse: (event: unknown) => void
    onError: (error: Error) => void
    onComplete: () => void
}

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: unknown) => void
    const promise = new Promise<T>((res, rej) => {
        resolve = res
        reject = rej
    })
    return { promise, resolve, reject }
}

function baseState() {
    return {
        mode: "act",
        modeSwitch: undefined,
        stateRevision: 0,
        platform: "vscode",
        chatInputSendShortcut: "enter",
        navigateToSettings: vi.fn(),
        currentTaskItem: undefined,
        taskLockStatus: undefined,
        speechInputEnabled: true,
        speechProfileId: undefined,
        profileCatalogRevision: 1,
    }
}

function Harness({
    initialDraft = "",
    onSend,
    onCancelTask,
}: {
    initialDraft?: string
    onSend: (draft: unknown) => void
    onCancelTask?: () => Promise<void>
}) {
    const composer = useComposerDraft()
    useEffect(() => {
        if (initialDraft) composer.setText(initialDraft)
    }, [composer.setText, initialDraft])
    return (
        <UiLanguageProvider language="en">
            <pre data-testid="draft-text">{composer.flatText}</pre>
            <ChatTextArea
                attachmentsDisabled={false}
                composer={composer}
                imagesAllowed={false}
                onCancelTask={onCancelTask}
                onSend={onSend}
                placeholderText="Type a message"
                semanticCatalog={{} as never}
                sendingDisabled={false}
            />
        </UiLanguageProvider>
    )
}

beforeEach(() => {
    mocks.state = baseState()
    mocks.requestSwitch.mockClear()
    mocks.editorBlur.mockClear()
    mocks.editorKeyDown.mockClear()
    mocks.listSpeechProfiles.mockReset().mockResolvedValue({
        profiles: [{ profileId: "p1", name: "DeepSeek", provider: "deepseek", providerDisplayName: "DeepSeek" }],
        selectedProfileId: "p1",
        enabled: true,
        recorderAvailable: true,
    })
    mocks.subscribeToSpeechInput.mockReset().mockImplementation((_request: unknown, _callbacks: Subscription) => vi.fn())
    mocks.startSpeechInput.mockReset().mockResolvedValue({ state: 1, frames: [], snapshot: true, autoStopped: false })
    mocks.stopSpeechInput.mockReset().mockResolvedValue({ text: "Voice transcript" })
    mocks.cancelSpeechInput.mockReset().mockResolvedValue({})
})

describe("ChatTextArea voice input", () => {
    it("places the microphone button left of the send button", async () => {
        const { container } = render(<Harness onSend={vi.fn()} />)
        const speechButton = await screen.findByTestId("speech-input-button")
        await waitFor(() => expect(speechButton).toHaveAttribute("data-phase", "idle"))
        const sendButton = screen.getByTestId("send-button")
        expect(speechButton.parentElement).toBe(sendButton.parentElement)
        expect(speechButton.compareDocumentPosition(sendButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
        expect(container.querySelector('[data-testid="speech-input-overlay"]')).toBeNull()
    })

    it("hides the microphone button when voice input is disabled and keeps an unavailable control clickable", async () => {
        mocks.state.speechInputEnabled = false
        const { unmount } = render(<Harness onSend={vi.fn()} />)
        expect(screen.queryByTestId("speech-input-button")).toBeNull()
        expect(mocks.listSpeechProfiles).not.toHaveBeenCalled()
        unmount()

        mocks.state = baseState()
        mocks.listSpeechProfiles.mockResolvedValue({ profiles: [], enabled: true, recorderAvailable: true })
        render(<Harness onSend={vi.fn()} />)
        const button = await screen.findByTestId("speech-input-button")
        await waitFor(() => expect(button).toHaveAttribute("data-phase", "unavailable"))
        expect(button).toBeEnabled()
    })

    it("keeps the microphone button clickable to request the microphone again after a failed probe", async () => {
        mocks.listSpeechProfiles.mockResolvedValue({
            profiles: [{ profileId: "p1", name: "DeepSeek", provider: "deepseek", providerDisplayName: "DeepSeek" }],
            enabled: true,
            recorderAvailable: false,
        })
        render(<Harness onSend={vi.fn()} />)
        const button = await screen.findByTestId("speech-input-button")
        await waitFor(() => expect(button).toHaveAttribute("data-phase", "unavailable"))
        expect(button).toBeEnabled()

        fireEvent.click(button)
        await waitFor(() => expect(mocks.startSpeechInput).toHaveBeenCalledTimes(1))
        const overlay = await screen.findByTestId("speech-input-overlay")
        expect(overlay).toHaveAttribute("data-status", "recording")
    })

    it("covers and blocks the composer while recording and makes the send position cancel", async () => {
        const onSend = vi.fn()
        const onCancelTask = vi.fn(async () => {})
        render(<Harness initialDraft="Draft text" onCancelTask={onCancelTask} onSend={onSend} />)
        await waitFor(() => expect(screen.getByTestId("draft-text").textContent).toBe("Draft text"))
        const speechButton = await screen.findByTestId("speech-input-button")
        await waitFor(() => expect(speechButton).toHaveAttribute("data-phase", "idle"))

        fireEvent.click(speechButton)
        const overlay = await screen.findByTestId("speech-input-overlay")
        expect(overlay).toHaveAttribute("data-status", "recording")
        const sendButton = screen.getByTestId("send-button")
        expect(sendButton).toHaveAttribute("data-action", "cancel")

        const editor = screen.getByTestId("chat-input")
        const keyEvent = fireEvent.keyDown(editor, { key: "a" })
        expect(keyEvent).toBe(false)
        expect(mocks.editorKeyDown).not.toHaveBeenCalled()
        expect(fireEvent.paste(editor)).toBe(false)
        await waitFor(() => expect(mocks.editorBlur).toHaveBeenCalled())

        fireEvent.click(sendButton)
        await waitFor(() => expect(mocks.cancelSpeechInput).toHaveBeenCalledTimes(1))
        await waitFor(() => expect(screen.queryByTestId("speech-input-overlay")).toBeNull())
        expect(onCancelTask).not.toHaveBeenCalled()
        expect(screen.getByTestId("send-button")).toHaveAttribute("data-action", "send")
        expect(screen.getByTestId("draft-text").textContent).toBe("Draft text")
    })

    it("writes the transcript into the draft without sending and restores input afterwards", async () => {
        const onSend = vi.fn()
        const stop = deferred<{ text: string }>()
        mocks.stopSpeechInput.mockReturnValue(stop.promise)
        render(<Harness initialDraft="Existing draft" onSend={onSend} />)
        await waitFor(() => expect(screen.getByTestId("draft-text").textContent).toBe("Existing draft"))
        const speechButton = await screen.findByTestId("speech-input-button")
        await waitFor(() => expect(speechButton).toHaveAttribute("data-phase", "idle"))

        fireEvent.click(speechButton)
        await screen.findByTestId("speech-input-overlay")
        fireEvent.click(screen.getByTestId("speech-input-button"))
        await waitFor(() => expect(screen.getByTestId("speech-input-overlay")).toHaveAttribute("data-status", "transcribing"))
        expect(screen.getByTestId("send-button")).toHaveAttribute("data-action", "cancel")

        await act(async () => stop.resolve({ text: "Voice transcript" }))
        await waitFor(() => expect(screen.queryByTestId("speech-input-overlay")).toBeNull())
        expect(screen.getByTestId("draft-text").textContent).toBe("Existing draft Voice transcript")
        expect(onSend).not.toHaveBeenCalled()
        expect(screen.getByTestId("send-button")).toHaveAttribute("data-action", "send")

        const editor = screen.getByTestId("chat-input")
        expect(fireEvent.keyDown(editor, { key: "b" })).toBe(true)
        expect(mocks.editorKeyDown).toHaveBeenCalledTimes(1)
    })

    it("closes the overlay and shows the failure near the input after retries fail", async () => {
        mocks.stopSpeechInput.mockRejectedValue(new Error("Speech transcription failed after 3 attempts."))
        const onSend = vi.fn()
        render(<Harness initialDraft="Keep draft" onSend={onSend} />)
        await waitFor(() => expect(screen.getByTestId("draft-text").textContent).toBe("Keep draft"))
        const speechButton = await screen.findByTestId("speech-input-button")
        await waitFor(() => expect(speechButton).toHaveAttribute("data-phase", "idle"))

        fireEvent.click(speechButton)
        await screen.findByTestId("speech-input-overlay")
        fireEvent.click(screen.getByTestId("speech-input-button"))

        const notice = await screen.findByTestId("speech-input-notice")
        expect(notice.textContent).toBe("Voice input failed: Speech transcription failed after 3 attempts.")
        expect(screen.queryByTestId("speech-input-overlay")).toBeNull()
        expect(screen.getByTestId("draft-text").textContent).toBe("Keep draft")
        expect(onSend).not.toHaveBeenCalled()
        await waitFor(() => expect(screen.getByTestId("speech-input-button")).toHaveAttribute("data-phase", "idle"))
        expect(screen.getByTestId("send-button")).toHaveAttribute("data-action", "send")

        // The user can start again after the failure; the previous notice clears.
        fireEvent.click(screen.getByTestId("speech-input-button"))
        await waitFor(() => expect(screen.getByTestId("speech-input-overlay")).toHaveAttribute("data-status", "recording"))
        expect(screen.queryByTestId("speech-input-notice")).toBeNull()
    })
})
