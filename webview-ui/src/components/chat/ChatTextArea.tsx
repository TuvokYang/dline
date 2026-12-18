import { DEFAULT_CHAT_INPUT_SEND_SHORTCUT } from "@shared/ChatInputSendShortcut"
import type { InputSemanticCatalog } from "@shared/input-semantics/catalog"
import { Mode } from "@shared/storage/types"
import { AtSignIcon, PlusIcon } from "lucide-react"
import type React from "react"
import { forwardRef, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from "react"
import styled from "styled-components"
import ContextMenu from "@/components/chat/ContextMenu"
import { CHAT_CONSTANTS } from "@/components/chat/chat-view/constants"
import { ModeSwitchDialog } from "@/components/chat/mode-switch/ModeSwitchDialog"
import type { TransitionDraftComposer } from "@/components/chat/mode-switch/transitionDraft"
import { useModeSwitch } from "@/components/chat/mode-switch/useModeSwitch"
import SlashCommandMenu from "@/components/chat/SlashCommandMenu"
import ModelSwitcher from "@/components/chat/task-header/ModelSwitcher"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { usePlatform } from "@/context/PlatformContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { cn } from "@/lib/utils"
import { composerShortcutLabels, isSteerShortcut, shouldSendChatInput } from "@/utils/chat-input-shortcut"
import { useMetaKeyDetection, useShortcut } from "@/utils/hooks"
import { isSafari } from "@/utils/platformUtils"
import ClineRulesToggleModal from "../agent-capabilities/ClineRulesToggleModal"
import {
    CHAT_INPUT_LINE_HEIGHT,
    CHAT_INPUT_MAX_HEIGHT_RATIO,
    CHAT_INPUT_MIN_ROWS,
    CHAT_INPUT_PADDING_Y_PX,
} from "./chat-input-height"
import { ChatUiText } from "./chat-view/components/ChatUiText"
import { ChatInputRuntimeControls } from "./input/ChatInputRuntimeControls"
import { ComposerBoundary } from "./input/ComposerMenu"
import { ComposerActionButton } from "./input/composer-action/ComposerActionButton"
import type { ComposerSubmitKind } from "./input/composer-action/composer-action"
import type { InputQueuePanelMode } from "./input/InputQueuePanel"
import type { ChipAction } from "./input/semantic-composer/dom"
import { composerHighlights } from "./input/semantic-composer/highlights"
import {
    type ComposerAtom,
    type ComposerSegment,
    contentLength,
    flatTextOf,
    resourceAtomsOf,
    selectionRange,
} from "./input/semantic-composer/model"
import { type ComposerProjection, projectComposerDocument } from "./input/semantic-composer/projection"
import { openResource, retryResource } from "./input/semantic-composer/resource-staging"
import { SemanticComposerEditor, type SemanticComposerEditorHandle } from "./input/semantic-composer/SemanticComposerEditor"
import { type ComposerSendDraft, captureComposerSend, describeSendBlock } from "./input/semantic-composer/send-draft"
import type { ComposerDraft } from "./input/semantic-composer/useComposerDraft"
import { SpeechInputButton } from "./input/speech/SpeechInputButton"
import { SpeechInputOverlay } from "./input/speech/SpeechInputOverlay"
import { useSpeechInput } from "./input/speech/useSpeechInput"
import { useComposerMenus } from "./input/useComposerMenus"
import { useComposerResourceInput } from "./input/useComposerResourceInput"
import ServersToggleModal from "./ServersToggleModal"
import { UsageBar } from "./UsageBar"

const { MAX_IMAGES_AND_FILES_PER_MESSAGE } = CHAT_CONSTANTS

/** Swallows keyboard and paste events before the editor sees them while voice input owns the composer. */
function blockSpeechComposerInput(event: React.SyntheticEvent) {
    event.preventDefault()
    event.stopPropagation()
}

/**
 * Above this length (~20K characters) the composer stops re-lexing the draft on every keystroke for
 * highlights, so pasting 100KB+ stays responsive. Sending still lexes it once; there is no input limit.
 */
const MAX_HIGHLIGHTED_INPUT_LENGTH = 20_000
/** Highlights only need entity ranges, so their projection does not take the draft's document identity. */
const HIGHLIGHT_DOCUMENT_ID = "composer-highlight"
const TRANSIENT_NOTICE_MS = 3000
/** What a mode switch carries when the draft cannot travel with it; the draft then stays in the composer. */
const EMPTY_SEND_DRAFT: ComposerSendDraft = { segments: [], text: "", images: [], files: [] }

const COMPOSER_PADDING_Y = 2 * CHAT_INPUT_PADDING_Y_PX
const COMPOSER_MIN_HEIGHT = `calc(${CHAT_INPUT_MIN_ROWS} * ${CHAT_INPUT_LINE_HEIGHT} + ${COMPOSER_PADDING_Y}px)`
const COMPOSER_MAX_HEIGHT = `calc(${CHAT_INPUT_MAX_HEIGHT_RATIO} * (${CHAT_INPUT_MIN_ROWS} * ${CHAT_INPUT_LINE_HEIGHT} + ${COMPOSER_PADDING_Y}px))`

const PLAN_MODE_COLOR = "var(--composer-plan, var(--vscode-activityWarningBadge-background))"
const ACT_MODE_COLOR = "var(--composer-act, var(--vscode-focusBorder))"

type TransientNotice = "rejected_files" | "oversized_images" | "refused_text" | "attachment_limit"

const TRANSIENT_NOTICE_KEYS = {
    rejected_files: "chatInput.composer.rejectedFiles",
    oversized_images: "chatInput.composer.oversizedImages",
    refused_text: "chatInput.composer.refusedText",
} as const

interface ChatTextAreaProps {
    /** The draft this composer edits; the chat view owns it. */
    composer: ComposerDraft
    sendingDisabled: boolean
    placeholderText: string
    onSend: (draft: ComposerSendDraft) => void
    /**
     * Hands a draft to the queue in the given mode: a send made while sending is
     * disabled waits as `queued`, the steer shortcut as `steering`. Absent when
     * nothing can take it.
     */
    onSendBlocked?: (draft: ComposerSendDraft, mode: InputQueuePanelMode) => void
    /** Whether a blocked send will be delivered later, so the action button offers to queue it. */
    queueAvailable?: boolean
    /** Stops the running task; absent while the task offers no cancel. */
    onCancelTask?: () => Promise<void>
    /** What a send does to the task, shown by the action button; `send` when omitted. */
    submitKind?: ComposerSubmitKind
    /** The model's output rate while a response streams, which tints the action button. */
    outputTokensPerSecond?: number
    /** True when the current interaction cannot take attachments at all. */
    attachmentsDisabled: boolean
    /** Whether the active model reads images natively, so the file dialog offers them. */
    imagesAllowed: boolean
    onFocusChange?: (isFocused: boolean) => void
    /** The catalog every submission of this view is composed against. */
    semanticCatalog: InputSemanticCatalog
}

const SwitchContainer = styled.div<{ disabled: boolean }>`
	display: flex;
	align-items: center;
	background-color: color-mix(in srgb, var(--vscode-foreground) 7%, transparent);
	border-radius: var(--radius-chat);
	overflow: hidden;
	cursor: ${(props) => (props.disabled ? "not-allowed" : "pointer")};
	opacity: ${(props) => (props.disabled ? 0.5 : 1)};
	transform: scale(1);
	transform-origin: right center;
	margin-left: 0;
	user-select: none; // Prevent text selection
`

const Slider = styled.div.withConfig({
    shouldForwardProp: (prop) => !["isAct", "isPlan"].includes(prop),
})<{ isAct: boolean; isPlan?: boolean }>`
	position: absolute;
	height: 100%;
	width: 50%;
	background-color: ${(props) => (props.isPlan ? PLAN_MODE_COLOR : ACT_MODE_COLOR)};
	transition: transform 0.2s ease;
	transform: translateX(${(props) => (props.isAct ? "100%" : "0%")});
`

const ButtonGroup = styled.div`
	display: flex;
	align-items: center;
	gap: 4px;
	flex: 1 1 0;
	min-width: 0;

	@container composer (max-width: 310px) {
		gap: var(--compact-control-gap);
	}
`

const ButtonContainer = styled.div`
	display: flex;
	align-items: center;
	justify-content: center;
	gap: 3px;
	font-size: 10px;
	height: 100%;
	white-space: nowrap;
	min-width: 0;
	width: 100%;
`

/** A notice that hides itself after a few seconds; showing it again restarts the timer. */
function useTransientNotice(): [TransientNotice | undefined, (notice: TransientNotice) => void, () => void] {
    const [notice, setNotice] = useState<TransientNotice>()
    const timerRef = useRef<ReturnType<typeof setTimeout>>()
    const clear = useCallback(() => {
        if (timerRef.current) clearTimeout(timerRef.current)
        timerRef.current = undefined
        setNotice(undefined)
    }, [])
    const show = useCallback((next: TransientNotice) => {
        if (timerRef.current) clearTimeout(timerRef.current)
        setNotice(next)
        timerRef.current = setTimeout(() => {
            timerRef.current = undefined
            setNotice(undefined)
        }, TRANSIENT_NOTICE_MS)
    }, [])
    useEffect(() => () => timerRef.current && clearTimeout(timerRef.current), [])
    return [notice, show, clear]
}

/**
 * The chat composer: a semantic editor whose commands, mentions and attachments
 * are atoms of the draft, plus the controls around it.
 *
 * This component only wires parts together. The draft and its history live in
 * the engine the chat view owns; menus, attachment input and the send snapshot
 * each have their own module, so none of them reads or writes the DOM text.
 */
const ChatTextArea = forwardRef<SemanticComposerEditorHandle, ChatTextAreaProps>(
    (
        {
            composer,
            sendingDisabled,
            placeholderText,
            onSend,
            onSendBlocked,
            queueAvailable = true,
            onCancelTask,
            submitKind,
            outputTokensPerSecond,
            attachmentsDisabled,
            imagesAllowed,
            onFocusChange,
            semanticCatalog,
        },
        ref,
    ) => {
        const { t } = useUiTranslation()
        const {
            mode,
            modeSwitch,
            stateRevision,
            platform,
            chatInputSendShortcut,
            navigateToSettings,
            currentTaskItem,
            taskLockStatus,
        } = useExtensionState()
        const { engine, draftId, documentId } = composer
        const segments = composer.state.segments
        const speech = useSpeechInput(composer)
        const speechActive = speech.overlayStatus !== undefined
        const editorRef = useRef<SemanticComposerEditorHandle>(null)
        useEffect(() => {
            if (speechActive) editorRef.current?.blur()
        }, [speechActive])
        const handle = useMemo<SemanticComposerEditorHandle>(
            () => ({
                focus: () => editorRef.current?.focus(),
                blur: () => editorRef.current?.blur(),
                get element() {
                    return editorRef.current?.element ?? null
                },
                offsetAtPoint: (x, y) => editorRef.current?.offsetAtPoint(x, y),
                revealCaret: () => editorRef.current?.revealCaret(),
            }),
            [],
        )
        useImperativeHandle(ref, () => handle, [handle])

        const [isFocused, setIsFocused] = useState(false)
        const [isDraggingOver, setIsDraggingOver] = useState(false)
        const [shownTooltipMode, setShownTooltipMode] = useState<Mode | null>(null)
        const [transientNotice, showTransientNotice, clearTransientNotice] = useTransientNotice()
        // The draft owns why its last send was refused, so a refusal reported by
        // another send path (the queue, an interaction option) is explained here too.
        const { sendRefusal, reportSendRefusal } = composer
        const [, metaKeyChar] = useMetaKeyDetection(platform)

        // --- highlights, read from the same projection a send uses ---
        const projectionCacheRef = useRef<{ segments: readonly ComposerSegment[]; projection: ComposerProjection }>()
        const projectionOf = useCallback(
            (next: readonly ComposerSegment[]): ComposerProjection | undefined => {
                if (flatTextOf(next).length > MAX_HIGHLIGHTED_INPUT_LENGTH) return undefined
                const cached = projectionCacheRef.current
                if (cached?.segments === next) return cached.projection
                const projection = projectComposerDocument(next, { catalog: semanticCatalog, documentId: HIGHLIGHT_DOCUMENT_ID })
                projectionCacheRef.current = { segments: next, projection }
                return projection
            },
            [semanticCatalog],
        )
        // A new catalog revision re-reads every entity, so the cache must not outlive it.
        useEffect(() => {
            projectionCacheRef.current = undefined
        }, [semanticCatalog])
        const decorate = useCallback(
            (next: readonly ComposerSegment[]) => composerHighlights(projectionOf(next), semanticCatalog).decorations,
            [projectionOf, semanticCatalog],
        )
        const { heldCandidates } = useMemo(
            () => composerHighlights(projectionOf(segments), semanticCatalog),
            [projectionOf, segments, semanticCatalog],
        )

        // --- attachments ---
        const resourceCount = useMemo(() => resourceAtomsOf(segments).length, [segments])
        const freeSlots = MAX_IMAGES_AND_FILES_PER_MESSAGE - resourceCount
        const attachmentsEnabled = !attachmentsDisabled && freeSlots > 0
        const menus = useComposerMenus({ engine, catalog: semanticCatalog, onPicked: handle.focus })
        const resourceInput = useComposerResourceInput({
            engine,
            draftId,
            catalog: semanticCatalog,
            attachmentsEnabled,
            freeSlots,
            imagesAllowed,
            onRejectedFiles: () => showTransientNotice("rejected_files"),
            onOversizedImages: () => showTransientNotice("oversized_images"),
            onRefusedText: () => showTransientNotice("refused_text"),
            onAttachmentLimit: () => showTransientNotice("attachment_limit"),
        })
        const handleChipAction = useCallback(
            (atom: ComposerAtom, action: ChipAction) => {
                if (atom.kind !== "resource") return
                if (action === "open") void openResource(draftId, atom)
                else if (action === "retry") retryResource(engine, atom.entityId)
            },
            [draftId, engine],
        )

        // --- sending ---
        const trySend = useCallback(() => {
            // Nothing can take a send while sending is disabled and no queue is
            // attached; the draft stays, and the user is told why.
            if (sendingDisabled && (!onSendBlocked || !queueAvailable || submitKind === "resume")) {
                if (contentLength(engine.getState().segments) > 0) reportSendRefusal("input_not_ready")
                return
            }
            const capture = captureComposerSend(engine.getState().segments, { catalog: semanticCatalog, documentId })
            if (!capture.ok) {
                reportSendRefusal(capture.block)
                return
            }
            if (contentLength(engine.getState().segments) === 0 && submitKind !== "resume") return
            if (sendingDisabled) {
                onSendBlocked?.(capture.draft, "queued")
                return
            }
            setIsFocused(false)
            onSend(capture.draft)
        }, [
            documentId,
            engine,
            onSend,
            onSendBlocked,
            queueAvailable,
            reportSendRefusal,
            semanticCatalog,
            sendingDisabled,
            submitKind,
        ])

        /**
         * Hand the draft to the queue as steering input, as the steer shortcut
         * asks, even while the task would take a send now. With nothing running
         * to steer, the draft simply goes out.
         */
        const trySteer = useCallback(() => {
            const draftSegments = engine.getState().segments
            if (contentLength(draftSegments) === 0) return
            const capture = captureComposerSend(draftSegments, { catalog: semanticCatalog, documentId })
            if (!capture.ok) {
                reportSendRefusal(capture.block)
                return
            }
            if (onSendBlocked && queueAvailable) {
                onSendBlocked(capture.draft, "steering")
                return
            }
            if (sendingDisabled) {
                reportSendRefusal("input_not_ready")
                return
            }
            setIsFocused(false)
            onSend(capture.draft)
        }, [documentId, engine, onSend, onSendBlocked, queueAvailable, reportSendRefusal, semanticCatalog, sendingDisabled])

        const handleKeyDown = useCallback(
            (event: React.KeyboardEvent<HTMLDivElement>) => {
                // Safari reports InputEvent.isComposing as false throughout, so keyCode 229 identifies composition there.
                const isComposing = isSafari ? event.nativeEvent.keyCode === 229 : (event.nativeEvent?.isComposing ?? false)
                if (isSteerShortcut(event, isComposing)) {
                    event.preventDefault()
                    trySteer()
                    return
                }
                if (menus.handleKeyDown(event, isComposing)) return
                if (shouldSendChatInput(event, chatInputSendShortcut ?? DEFAULT_CHAT_INPUT_SEND_SHORTCUT, isComposing)) {
                    event.preventDefault()
                    trySend()
                }
            },
            [chatInputSendShortcut, menus, trySend, trySteer],
        )

        // --- mode switch ---
        // A switch carries the whole composed draft, resources included, as their
        // document nodes. A draft still staging a resource cannot be captured and
        // stays in the composer instead of travelling with the switch.
        const modeSwitchDraft = useMemo(() => {
            const capture = captureComposerSend(segments, { catalog: semanticCatalog, documentId })
            return capture.ok ? capture.draft : EMPTY_SEND_DRAFT
        }, [documentId, segments, semanticCatalog])
        // Segments are immutable, so a composer still holding the very segments a
        // switch captured holds that draft unedited; any edit or send replaced them.
        const transitionComposer = useMemo<TransitionDraftComposer<ComposerSendDraft>>(
            () => ({
                holds: (captured) => captured.segments === engine.getState().segments,
                retire: composer.retire,
            }),
            [composer.retire, engine],
        )
        const modeSwitchFlow = useModeSwitch({
            mode,
            stateRevision,
            modeSwitch,
            draft: modeSwitchDraft,
            submitDraftAfterSwitch: currentTaskItem !== undefined,
            onSend: (capturedDraft) => onSend(capturedDraft),
            composer: transitionComposer,
        })
        const onModeToggle = useCallback(() => {
            const targetMode: Mode = mode === "plan" ? "act" : "plan"
            void modeSwitchFlow.requestSwitch(targetMode).finally(() => handle.focus())
        }, [handle, mode, modeSwitchFlow.requestSwitch])
        useShortcut(usePlatform().togglePlanActKeys, onModeToggle, { disableTextInputs: false }) // important that we don't disable the text input here

        /** Start a mention at the caret, as if the user had typed the at-sign there. */
        const handleContextButtonClick = useCallback(() => {
            // Read the caret before focusing: focusing may move the browser's caret before the editor restores it.
            const { start, end } = selectionRange(engine.getState().selection)
            handle.focus()
            const before = flatTextOf(engine.getState().segments)[start - 1]
            const text = before === undefined || /\s/.test(before) ? "@" : " @"
            engine.apply({ type: "insert_text", text, source: "typed", range: { start, end } })
        }, [engine, handle])

        // --- drag and drop ---
        const handleDragLeave = (event: React.DragEvent) => {
            event.preventDefault()
            // Leaving into a child is still inside the drop zone; only a real exit ends the highlight.
            if (!(event.currentTarget as HTMLElement).contains(event.relatedTarget as Node)) setIsDraggingOver(false)
        }
        const handleDrop = (event: React.DragEvent) => {
            if (speechActive) {
                event.preventDefault()
                return
            }
            setIsDraggingOver(false)
            clearTransientNotice()
            resourceInput.handleDrop(event, editorRef.current?.offsetAtPoint(event.clientX, event.clientY))
        }
        // A drag that ends outside the composer never sends dragleave here.
        useEffect(() => {
            const handleGlobalDragEnd = () => setIsDraggingOver(false)
            document.addEventListener("dragend", handleGlobalDragEnd)
            return () => document.removeEventListener("dragend", handleGlobalDragEnd)
        }, [])

        // Replace Meta with the platform specific key and uppercase the command letter.
        const togglePlanActKeys = usePlatform()
            .togglePlanActKeys.replace("Meta", metaKeyChar)
            .replace(/.$/, (match) => match.toUpperCase())

        const notice: { testId: string; text: string } | undefined = sendRefusal
            ? {
                  testId: "composer-send-blocked-notice",
                  text: describeSendBlock(sendRefusal, { taskReadOnly: taskLockStatus?.isLocked === true }, t),
              }
            : heldCandidates.length > 0
              ? {
                    testId: "pasted-candidate-notice",
                    text: t("chatInput.composer.pastedCandidate", { candidates: heldCandidates.join(", ") }),
                }
              : undefined

        return (
            <div
                className="chat-composer @container/composer"
                style={{
                    outline:
                        isDraggingOver && !transientNotice
                            ? "2px dashed var(--vscode-focusBorder)"
                            : isFocused
                              ? `1px solid ${mode === "plan" ? PLAN_MODE_COLOR : "var(--vscode-focusBorder)"}`
                              : undefined,
                }}>
                {speech.errorMessage && (
                    <div
                        aria-live="polite"
                        className="px-4 pt-1.5 text-xs leading-snug break-words text-error"
                        data-testid="speech-input-notice"
                        role="status">
                        {t("chatInput.speech.failed", { message: speech.errorMessage })}
                    </div>
                )}
                {/* In the flow between the controls above and the input, so it never covers the auto-approve bar and wraps instead of being cut off. */}
                {notice && (
                    <div
                        aria-live="polite"
                        className="px-4 pt-1.5 text-xs leading-snug break-words text-(--vscode-editorWarning-foreground)"
                        data-testid={notice.testId}
                        role="status">
                        {notice.text}
                    </div>
                )}
                {/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: capture handlers block input before the editor while the voice overlay owns the composer. */}
                {/* biome-ignore lint/a11y/noStaticElementInteractions: capture handlers block input before the editor while the voice overlay owns the composer. */}
                <div
                    className="relative flex"
                    onBeforeInputCapture={speechActive ? blockSpeechComposerInput : undefined}
                    onCutCapture={speechActive ? blockSpeechComposerInput : undefined}
                    onDragEnter={(event) => {
                        event.preventDefault()
                        // File names and types are unreliable until the drop, so they are checked there.
                        setIsDraggingOver(true)
                    }}
                    onDragLeave={handleDragLeave}
                    onDragOver={(event) => {
                        event.preventDefault()
                        if (!isDraggingOver) setIsDraggingOver(true)
                    }}
                    onDrop={handleDrop}
                    onKeyDownCapture={speechActive ? blockSpeechComposerInput : undefined}
                    onPasteCapture={speechActive ? blockSpeechComposerInput : undefined}>
                    {transientNotice && (
                        <div className="absolute inset-0 bg-[rgba(var(--vscode-errorForeground-rgb),0.1)] border-2 border-error rounded-chat flex items-center justify-center z-10 pointer-events-none">
                            <span className="text-error font-bold text-xs text-center">
                                {transientNotice === "attachment_limit"
                                    ? t("chatInput.composer.attachmentLimit", { limit: MAX_IMAGES_AND_FILES_PER_MESSAGE })
                                    : t(TRANSIENT_NOTICE_KEYS[transientNotice])}
                            </span>
                        </div>
                    )}
                    {menus.slash.open && (
                        <div ref={menus.slash.containerRef}>
                            <SlashCommandMenu
                                entries={[...menus.slash.entries]}
                                onMouseDown={menus.onMenuMouseDown}
                                onSelect={menus.slash.select}
                                selectedIndex={menus.slash.selectedIndex}
                                setSelectedIndex={menus.slash.setSelectedIndex}
                            />
                        </div>
                    )}
                    {menus.mention.open && (
                        <div ref={menus.mention.containerRef}>
                            <ContextMenu
                                dynamicSearchResults={menus.mention.results}
                                isLoading={menus.mention.loading}
                                onMouseDown={menus.onMenuMouseDown}
                                onSelect={menus.mention.select}
                                queryItems={menus.mention.queryItems}
                                searchQuery={menus.mention.searchQuery}
                                selectedIndex={menus.mention.selectedIndex}
                                selectedType={menus.mention.selectedType}
                                setSelectedIndex={menus.mention.setSelectedIndex}
                            />
                        </div>
                    )}
                    <SemanticComposerEditor
                        ariaLabel={t("chatInput.composer.input")}
                        className="rounded-t-chat border-0 bg-transparent"
                        composerId={draftId}
                        decorate={decorate}
                        engine={engine}
                        onBlur={(event) => {
                            menus.onEditorBlur(event)
                            setIsFocused(false)
                            onFocusChange?.(false)
                        }}
                        onChipAction={handleChipAction}
                        onFocus={() => {
                            if (speechActive) {
                                editorRef.current?.blur()
                                return
                            }
                            setIsFocused(true)
                            onFocusChange?.(true)
                        }}
                        onKeyDown={handleKeyDown}
                        onPaste={resourceInput.handlePaste}
                        onPasteText={resourceInput.handlePastedText}
                        placeholder={transientNotice ? "" : placeholderText}
                        ref={editorRef}
                        style={{
                            width: "100%",
                            boxSizing: "border-box",
                            color: "var(--vscode-input-foreground)",
                            fontFamily: "var(--vscode-font-family)",
                            fontSize: "var(--vscode-editor-font-size)",
                            lineHeight: CHAT_INPUT_LINE_HEIGHT,
                            minHeight: `min(${COMPOSER_MIN_HEIGHT}, var(--composer-limit, 100vh))`,
                            maxHeight: `min(${COMPOSER_MAX_HEIGHT}, var(--composer-limit, 100vh))`,
                            overflowX: "hidden",
                            overflowY: "auto",
                            // A visible scrollbar shows that long input continues beyond the visible rows.
                            scrollbarWidth: "thin",
                            scrollbarGutter: "stable",
                            // The standard scrollbar properties bypass the webview's ::-webkit-scrollbar theme,
                            // so the colors must be set here or the track renders as an untinted system gutter.
                            scrollbarColor: "var(--vscode-scrollbarSlider-background) transparent",
                            paddingBlock: CHAT_INPUT_PADDING_Y_PX,
                            paddingLeft: "1rem",
                            paddingRight: speech.visible ? 60 : 36,
                            flex: 1,
                            zIndex: 1,
                            outline: "none",
                        }}
                        testId="chat-input"
                    />
                    {speech.overlayStatus && (
                        <SpeechInputOverlay elapsedMs={speech.elapsedMs} frames={speech.frames} status={speech.overlayStatus} />
                    )}
                    {isFocused && segments.length === 0 && !speechActive && !transientNotice && (
                        <div className="text-xs absolute bottom-2 left-4 right-20 text-input-placeholder truncate pointer-events-none z-1">
                            {t("chatInput.composer.hint")}
                        </div>
                    )}
                    <div className="absolute bottom-1.5 right-3 z-30 flex items-center gap-1 text-xs">
                        {speech.visible && <SpeechInputButton onToggle={speech.toggle} phase={speech.phase} />}
                        <ComposerActionButton
                            onCancel={speechActive ? speech.cancel : onCancelTask}
                            onSend={trySend}
                            outputTokensPerSecond={outputTokensPerSecond}
                            shortcuts={composerShortcutLabels(chatInputSendShortcut)}
                            state={
                                speechActive
                                    ? {
                                          canSend: false,
                                          canQueue: false,
                                          canCancel: true,
                                          hasContent: segments.length > 0,
                                      }
                                    : {
                                          canSend: !sendingDisabled,
                                          submitKind,
                                          canQueue: Boolean(onSendBlocked) && queueAvailable,
                                          canCancel: Boolean(onCancelTask),
                                          hasContent: segments.length > 0,
                                      }
                            }
                        />
                    </div>
                </div>
                <div className="composer-toolbar flex items-center gap-2 whitespace-nowrap px-3 pb-2.5 @max-[310px]/composer:gap-(--compact-control-gap) @max-[310px]/composer:px-1">
                    <ButtonGroup className="z-10 min-h-6">
                        <Tooltip>
                            <TooltipContent>{t("chatInput.composer.addContext")}</TooltipContent>
                            <TooltipTrigger asChild>
                                <button
                                    aria-label={t("chatInput.composer.addContext")}
                                    className="chat-input-control-outline inline-flex size-[18.5px] shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-foreground shadow-none transition-colors duration-150 hover:bg-toolbar-hover focus-visible:bg-toolbar-hover"
                                    data-testid="context-button"
                                    onClick={handleContextButtonClick}
                                    // Keep the editor's caret: a button that takes focus first would move it.
                                    onMouseDown={(event) => event.preventDefault()}
                                    type="button">
                                    <ButtonContainer>
                                        <AtSignIcon size={12} />
                                    </ButtonContainer>
                                </button>
                            </TooltipTrigger>
                        </Tooltip>

                        <Tooltip>
                            <TooltipContent>{t("chatInput.composer.addFiles")}</TooltipContent>
                            <TooltipTrigger asChild>
                                <button
                                    aria-label={t("chatInput.composer.addFiles")}
                                    className="chat-input-control-outline inline-flex size-[18.5px] shrink-0 cursor-pointer items-center justify-center rounded-sm border-0 bg-transparent p-0 text-foreground shadow-none transition-colors duration-150 hover:bg-toolbar-hover focus-visible:bg-toolbar-hover disabled:cursor-not-allowed disabled:opacity-50"
                                    data-testid="files-button"
                                    disabled={!attachmentsEnabled}
                                    onClick={resourceInput.selectResources}
                                    type="button">
                                    <ButtonContainer>
                                        <PlusIcon size={13} />
                                    </ButtonContainer>
                                </button>
                            </TooltipTrigger>
                        </Tooltip>

                        <ServersToggleModal editorRef={editorRef} />

                        <ClineRulesToggleModal editorRef={editorRef} />

                        <ComposerBoundary editorRef={editorRef}>
                            <ChatInputRuntimeControls
                                profileControl={
                                    <ModelSwitcher
                                        draft={modeSwitchDraft}
                                        draftComposer={transitionComposer}
                                        onOpenSettings={() => navigateToSettings("api-config")}
                                    />
                                }
                            />
                        </ComposerBoundary>

                        <UsageBar />
                    </ButtonGroup>
                    {/* Tooltip for Plan/Act toggle remains outside the conditional rendering */}
                    <div className="ml-auto flex shrink-0 items-center">
                        <ModeSwitchDialog
                            onCancel={modeSwitchFlow.cancelSwitch}
                            onConfirm={modeSwitchFlow.confirmSwitch}
                            onRetry={() => {
                                if (modeSwitch?.targetMode) void modeSwitchFlow.requestSwitch(modeSwitch.targetMode)
                            }}
                            state={modeSwitch ?? { phase: "idle" }}
                        />
                        <Tooltip>
                            <TooltipContent
                                className="text-xs px-2 flex flex-col gap-1"
                                hidden={shownTooltipMode === null}
                                side="top">
                                {t(
                                    shownTooltipMode === "act"
                                        ? "chatInput.mode.actDescription"
                                        : "chatInput.mode.planDescription",
                                )}
                                <p className="text-description/80 text-xs mb-0">
                                    <ChatUiText
                                        slots={{
                                            shortcut: <kbd className="text-muted-foreground mx-1">{togglePlanActKeys}</kbd>,
                                        }}
                                        text={t("chatInput.mode.toggleShortcut", { shortcut: "{shortcut}" })}
                                    />
                                </p>
                            </TooltipContent>
                            <TooltipTrigger
                                className="chat-input-control-outline rounded-chat border-0 bg-transparent p-0"
                                disabled={modeSwitchFlow.isSwitchPending}
                                onClick={onModeToggle}>
                                <SwitchContainer data-testid="mode-switch" disabled={modeSwitchFlow.isSwitchPending}>
                                    <Slider
                                        isAct={modeSwitchFlow.displayMode === "act"}
                                        isPlan={modeSwitchFlow.displayMode === "plan"}
                                    />
                                    {(["plan", "act"] as const).map((m) => (
                                        <div
                                            aria-checked={modeSwitchFlow.displayMode === m}
                                            className={cn(
                                                "pt-0.5 pb-px px-2 z-10 text-xs w-1/2 text-center bg-transparent @max-[250px]/composer:px-1",
                                                modeSwitchFlow.displayMode === m
                                                    ? "text-[color:var(--composer-active-text,var(--vscode-button-foreground))]"
                                                    : "text-input-foreground",
                                            )}
                                            key={m}
                                            onMouseLeave={() => setShownTooltipMode(null)}
                                            onMouseOver={() => setShownTooltipMode(m)}
                                            role="switch">
                                            {modeSwitchFlow.statusText && m === modeSwitchFlow.displayMode
                                                ? modeSwitchFlow.statusText
                                                : t(m === "plan" ? "chatInput.mode.plan" : "chatInput.mode.act")}
                                        </div>
                                    ))}
                                </SwitchContainer>
                            </TooltipTrigger>
                        </Tooltip>
                    </div>
                </div>
            </div>
        )
    },
)

export default ChatTextArea
