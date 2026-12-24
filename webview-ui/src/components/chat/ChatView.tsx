import { combineApiRequests } from "@shared/combineApiRequests"
import { combineCommandSequences } from "@shared/combineCommandSequences"
import { combineErrorRetryMessages } from "@shared/combineErrorRetryMessages"
import { combineHookSequences } from "@shared/combineHookSequences"
import type { UiMessage } from "@shared/ExtensionMessage"
import { taskPhaseStillDelivers } from "@shared/InputQueueDelivery"
import { StringRequest } from "@shared/proto/dline/common"
import type { ModelInfo } from "@shared/proto/dline/models"
import { AskResponseRequest, CompactTaskRequest } from "@shared/proto/dline/task"
import { toProtoSemanticInputDocument } from "@shared/proto-conversions/input-semantics/document"
import { resolveInputMediaTypes } from "@shared/providers/input-media"
import { resolveProfileCatalogKey, resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { taskModelId, withTaskModel } from "@shared/providers/task-model"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { McpResponseModes } from "@/components/mcp/chat-display/McpResponseModes"
import { useApiProfiles } from "@/components/settings/providers/useApiProfiles"
import { useProviderModels } from "@/components/settings/providers/useProviderModels"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useShowNavbar } from "@/context/PlatformContext"
import { draftForProfile, useTaskDraftRuntime } from "@/context/TaskDraftRuntimeContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { FileServiceClient, SlashServiceClient, TaskServiceClient, UiServiceClient } from "@/services/grpc-client"
import { useInputSemanticCatalog } from "@/services/input-semantics/useInputSemanticCatalog"
import { getTaskViewKey } from "@/services/task-messages"
import { createInteractionDispatchGate } from "@/task-interaction/dispatch-gate"
import { InteractionHost } from "@/task-interaction/InteractionHost"
import { InteractionSelectionProvider, useInteractionSelection } from "@/task-interaction/interaction-selection"
import { isPresentationKind } from "@/task-interaction/renderer-registry"
import { composerResumesTask, dispatchTaskAction, enabledCancelAction } from "@/task-interaction/task-actions"
import {
    type AcceptedInteractionSettlement,
    buildInteractionRequest,
    canApplyAcceptedInteractionSettlement,
    canRestoreRejectedInteractionDraft,
    captureInteractionDraft,
    createAcceptedInteractionSettlement,
    findActiveInteractionAnchor,
    type InteractionDraft,
    isActiveInteractionSynchronized,
} from "@/task-interaction/types"
import { Navbar } from "../menu/Navbar"
import { TaskActivityNavigationProvider } from "./activity/TaskActivityNavigationContext"
import { DEFAULT_TASK_ACTIVITY_FILTERS, type TaskActivityFilters, TaskActivityPanel } from "./activity/TaskActivityPanel"
import { TaskActivityTabs, type TaskContentTab } from "./activity/TaskActivityTabs"
import { useTaskActivities } from "./activity/useTaskActivities"
import AutoApproveBar from "./auto-approve-menu/AutoApproveBar"
import {
    ChatLayout,
    convertHtmlToMarkdown,
    filterVisibleMessages,
    InputSection,
    MessagesArea,
    TaskSection,
    useChatState,
    useMessageHandlers,
    useScrollBehavior,
    useStoppedReasoningExpansion,
    WelcomeSection,
} from "./chat-view"
// Import utilities and hooks from the new structure
import { PendingApprovalCard } from "./chat-view/components/messages/PendingApprovalCard"
import { useComposerDraftKeepAlive } from "./chat-view/hooks/useComposerDraftKeepAlive"
import { useGroupedChatRows } from "./chat-view/hooks/useGroupedChatRows"
import { useSuccessorDraftTransfer } from "./chat-view/hooks/useSuccessorDraftTransfer"
import { useTaskFocus } from "./chat-view/hooks/useTaskFocus"
import { isTransitionRunning, useTransitionDraftRestore } from "./chat-view/hooks/useTransitionDraftRestore"
import { withoutFooterOwnedApproval } from "./chat-view/utils/footerOwnedApproval"
import { resolveActiveProfile, resolveTaskCurrency } from "./chat-view/utils/profileUtils"
import { tokensPerSecondFromPerMinute } from "./input/composer-action/output-speed"
import { appendAddToInput } from "./input/semantic-composer/add-to-input"
import { createCommandAtom } from "./input/semantic-composer/atoms"
import { type ComposerSegment, isBlankDraft, trimSegments } from "./input/semantic-composer/model"
import { composeComposerSubmission } from "./input/semantic-composer/projection"
import { composerSendBlock } from "./input/semantic-composer/send-draft"
import { useInputQueue } from "./input/useInputQueue"
import { isReportBugSemanticDocument, reportBugDetails, shouldUseLocalReportBugFallback } from "./report-bug-fallback"
import NewTaskButton from "./task-header/buttons/NewTaskButton"
import { resolveProfileDisplayState } from "./task-header/profileDisplayState"

interface ChatViewProps {
    isHidden: boolean
    showAnnouncement: boolean
    hideAnnouncement: () => void
    showHistoryView: () => void
}

const QUICK_WINS_HISTORY_THRESHOLD = 3
const EMPTY_MODEL_INFO: ModelInfo = { id: "", capabilities: {}, pricing: {} }
const MANUAL_COMPACT_COMMAND_ID = "command.compact"
const MANUAL_COMPACT_COMMAND = "/cmd:compact"
/** DispatchInteractionResponse.result when the task refused the draft's content itself rather than its timing. */
const INVALID_PAYLOAD_RESULT = "invalid_payload"

const ChatView = ({ isHidden, showAnnouncement, hideAnnouncement, showHistoryView }: ChatViewProps) => {
    const { t } = useUiTranslation()
    const showNavbar = useShowNavbar()
    const {
        version,
        clineMessages: messages,
        taskHistory,
        apiConfiguration,
        mode,
        userInfo,
        currentFocusChainChecklist,
        focusChainSettings,
        hooksEnabled,
        apiMetrics,
        lastApiReqTotalTokens: lastApiReqTotalTokensFromState,
        taskViewState,
        taskLockStatus,
        currentTaskItem,
        taskTitleMessage,
        taskFocus,
        navigateToChat,
        dismissHistoryTaskOpening,
        transitionDraft,
        modeSwitch,
        profileSwitch,
        aggressiveRendering,
    } = useExtensionState()
    const [contentTab, setContentTab] = useState<TaskContentTab>("chat")
    const [focusedActivityId, setFocusedActivityId] = useState<string>()
    const [compactCommandPending, setCompactCommandPending] = useState(false)
    const compactCommandPendingRef = useRef(false)
    const dispatchInteraction = useMemo(
        () => createInteractionDispatchGate(TaskServiceClient.dispatchInteraction.bind(TaskServiceClient)),
        [],
    )
    const [forceTruncateTaskRpcPending, setForceTruncateTaskRpcPending] = useState(false)
    const forceTruncateTaskRpcPendingRef = useRef(false)
    const [activityFilters, setActivityFilters] = useState<TaskActivityFilters>(DEFAULT_TASK_ACTIVITY_FILTERS)
    const task = taskTitleMessage
    // A closed task leaves `currentTaskItem` pointing at the history entry it
    // became, so falling back to it would keep claiming a task is open. The
    // welcome composer submits a new task, and a stale id made that submission
    // look like input for a task that is no longer there, so it was dropped.
    // The canonical view is the authority on whether a task is open at all; the
    // history item only supplies the id while the view is still catching up.
    const taskId = taskViewState?.taskId ?? (task ? currentTaskItem?.id : undefined)
    const taskInstanceId = taskViewState?.taskInstanceId
    const taskKey = getTaskViewKey(taskViewState)
    const [locallyClosedTaskKey, setLocallyClosedTaskKey] = useState<string>()
    const currentTaskClosedForDeletion =
        locallyClosedTaskKey !== undefined && (taskKey === locallyClosedTaskKey || taskKey === undefined)
    // The canonical opening owns the surface; its title is only a display
    // projection and can arrive later. Keep the title-only legacy fallback and
    // the local deletion fence without treating a stale history item as open.
    const hasTaskSurface = !currentTaskClosedForDeletion && Boolean(taskViewState?.taskId || task)
    const visibleTask = currentTaskClosedForDeletion ? undefined : task
    const contextCompactionActive = taskViewState?.contextCompaction?.active === true
    const { activeCount } = useTaskActivities(taskId, taskInstanceId)
    useEffect(() => {
        if (locallyClosedTaskKey && taskKey && locallyClosedTaskKey !== taskKey) {
            setLocallyClosedTaskKey(undefined)
        }
    }, [locallyClosedTaskKey, taskKey])
    // Navigation belongs to the task the reader is looking at. Promoting a
    // history display into the task's runtime starts a new opening of the same
    // task, and the Activities Retry that caused it must not send the reader
    // back to the Work tab. Closing and reopening still resets it, because the
    // task id passes through undefined in between.
    useEffect(() => {
        setContentTab("chat")
        setFocusedActivityId(undefined)
        setActivityFilters(DEFAULT_TASK_ACTIVITY_FILTERS)
    }, [taskId])
    // A pending command belongs to the opening that sent it.
    useEffect(() => {
        compactCommandPendingRef.current = false
        setCompactCommandPending(false)
        forceTruncateTaskRpcPendingRef.current = false
        setForceTruncateTaskRpcPending(false)
    }, [taskId, taskInstanceId])
    const handleContentTabChange = useCallback((nextTab: TaskContentTab) => {
        setContentTab(nextTab)
        if (nextTab === "chat") setFocusedActivityId(undefined)
    }, [])
    const showTaskChat = useCallback(() => {
        navigateToChat()
        handleContentTabChange("chat")
    }, [navigateToChat, handleContentTabChange])
    const takeTaskFocus = useTaskFocus(taskFocus, taskViewState, showTaskChat, isHidden)
    const navigateToActivity = useCallback((activityId: string) => {
        setFocusedActivityId(activityId)
        setContentTab("activity")
    }, [])
    const handleActivityFiltersChange = useCallback((nextFilters: TaskActivityFilters) => {
        setActivityFilters(nextFilters)
        setFocusedActivityId(undefined)
    }, [])
    const isProdHostedApp = userInfo?.apiBaseUrl === "https://app.dline.cc"
    const shouldShowQuickWins = isProdHostedApp && (!taskHistory || taskHistory.length < QUICK_WINS_HISTORY_THRESHOLD)

    // task is no longer at index 0 — it's sent separately via taskMessage and displayed in fixed header
    const modifiedMessages = useMemo(() => {
        // task is separate (taskMessage) — no need to slice
        const withHooks = hooksEnabled ? combineHookSequences(messages) : messages
        return combineErrorRetryMessages(combineApiRequests(combineCommandSequences(withHooks)))
    }, [messages, hooksEnabled])
    const interactionSynchronized = taskViewState
        ? isActiveInteractionSynchronized(modifiedMessages, taskViewState) &&
          (!taskViewState.activeInteraction || isPresentationKind(taskViewState.activeInteraction.presentationKind))
        : true
    // apiMetrics and lastApiReqTotalTokens are computed by the backend
    // and delivered via subscribeToState, independent of the message window.
    const lastApiReqTotalTokens = lastApiReqTotalTokensFromState

    // Use custom hooks for state management
    const chatState = useChatState(messages, taskKey)
    // The host owns delivery. InputSection overlays submissions awaiting a receipt.
    const inputQueue = useInputQueue(taskId)
    const { composer, activeQuote, setActiveQuote, restoreDraft, expandedRows, setExpandedRows, setExpandedFolds, composerRef } =
        chatState
    useStoppedReasoningExpansion(messages, taskViewState?.phase, taskId, setExpandedRows)
    const semanticCatalog = useInputSemanticCatalog()
    const draftSegments = composer.state.segments
    // Every surface that submits the draft - composer, footer, resume - reads this one
    // composition, under the draft's own document identity, so a held candidate stays
    // held whichever sends it and an accepted send is recognized as this draft.
    const draftSubmission = useMemo(
        () => composeComposerSubmission(draftSegments, { catalog: semanticCatalog, documentId: composer.documentId }),
        [composer.documentId, draftSegments, semanticCatalog],
    )
    const draftRevisionRef = useRef(0)
    const previousDraftSourceRef = useRef({ draftSegments, activeQuote })
    const previousDraftSource = previousDraftSourceRef.current
    if (previousDraftSource.draftSegments !== draftSegments || previousDraftSource.activeQuote !== activeQuote) {
        draftRevisionRef.current += 1
        previousDraftSourceRef.current = { draftSegments, activeQuote }
    }
    const draftRevision = draftRevisionRef.current
    // Attachments travel as resource nodes of the document; the flat arrays stay empty.
    // Rebuilt only when the draft changes: a streaming task renders far more often than the user edits.
    const interactionDraft: InteractionDraft = useMemo(
        () => ({
            text: draftSubmission.text,
            images: [],
            files: [],
            activeQuote,
            ownerRevision: draftRevision,
            ...(draftSubmission.semanticInput === undefined ? {} : { semanticInput: draftSubmission.semanticInput }),
        }),
        [activeQuote, draftRevision, draftSubmission],
    )
    const taskSessionRef = useRef({ taskId, taskInstanceId, epoch: 0 })
    if (taskSessionRef.current.taskId !== taskId || taskSessionRef.current.taskInstanceId !== taskInstanceId) {
        taskSessionRef.current = { taskId, taskInstanceId, epoch: taskSessionRef.current.epoch + 1 }
    }
    const sessionEpoch = taskSessionRef.current.epoch
    const currentTaskIdRef = useRef(taskId)
    const currentDraftRef = useRef(interactionDraft)
    const latestMessagesRef = useRef(messages)
    currentTaskIdRef.current = taskId
    currentDraftRef.current = interactionDraft
    latestMessagesRef.current = messages
    const { retire: retireComposer } = composer
    const clearOwnedDraft = useCallback(
        (settlement: AcceptedInteractionSettlement): void => {
            if (!canApplyAcceptedInteractionSettlement(currentTaskIdRef.current, currentDraftRef.current, settlement)) {
                return
            }
            retireComposer()
            setActiveQuote(null)
        },
        [retireComposer, setActiveQuote],
    )
    // A rejected dispatch can restore only a still-empty draft in the same
    // mounted task session, unless feedback for that interaction has already
    // been committed. A resumed task may reuse its id after a close.
    /** Put a refused send back into the composer; false when the composer has moved on and keeps what it holds. */
    const restoreRejectedDraft = useCallback(
        (settlement: AcceptedInteractionSettlement, submissionEpoch: number): boolean => {
            if (
                !canRestoreRejectedInteractionDraft(currentTaskIdRef.current, currentDraftRef.current, settlement, {
                    currentEpoch: taskSessionRef.current.epoch,
                    submissionEpoch,
                    messages: latestMessagesRef.current,
                })
            ) {
                return false
            }
            // The restored draft keeps what it held back, so an edit cannot turn a
            // pasted fragment into a command (WS-041 AC-09).
            restoreDraft(settlement.draft)
            return true
        },
        [restoreDraft],
    )
    const retainSuccessorDraft = useSuccessorDraftTransfer({
        taskId,
        projectedTaskId: taskViewState?.taskId,
        handoffSource: taskViewState?.handoffSource,
        composerBlank: isBlankDraft(draftSegments),
        restoreDraft,
    })
    useTransitionDraftRestore({
        taskId,
        transitionDraft,
        transitionRunning: isTransitionRunning(modeSwitch?.phase) || isTransitionRunning(profileSwitch?.phase),
        composerBlank: isBlankDraft(draftSegments),
        restoreDraft,
    })
    useComposerDraftKeepAlive({
        taskId,
        draft: interactionDraft,
        composerBlank: isBlankDraft(draftSegments),
        restoreDraft,
    })

    useEffect(() => {
        const handleCopy = async (e: ClipboardEvent) => {
            const targetElement = e.target as HTMLElement | null
            // If the copy event originated from an input or textarea,
            // let the default browser behavior handle it.
            if (
                targetElement &&
                (targetElement.tagName === "INPUT" || targetElement.tagName === "TEXTAREA" || targetElement.isContentEditable)
            ) {
                return
            }

            if (window.getSelection) {
                const selection = window.getSelection()
                if (selection && selection.rangeCount > 0) {
                    const range = selection.getRangeAt(0)
                    const commonAncestor = range.commonAncestorContainer
                    let textToCopy: string | null = null

                    // Check if the selection is inside an element where plain text copy is preferred
                    let currentElement =
                        commonAncestor.nodeType === Node.ELEMENT_NODE
                            ? (commonAncestor as HTMLElement)
                            : commonAncestor.parentElement
                    let preferPlainTextCopy = false
                    while (currentElement) {
                        if (currentElement.tagName === "PRE" && currentElement.querySelector("code")) {
                            preferPlainTextCopy = true
                            break
                        }
                        // Check computed white-space style
                        const computedStyle = window.getComputedStyle(currentElement)
                        if (
                            computedStyle.whiteSpace === "pre" ||
                            computedStyle.whiteSpace === "pre-wrap" ||
                            computedStyle.whiteSpace === "pre-line"
                        ) {
                            // If the element itself or an ancestor has pre-like white-space,
                            // and the selection is likely contained within it, prefer plain text.
                            // This helps with elements like the TaskHeader's text display.
                            preferPlainTextCopy = true
                            break
                        }

                        // Stop searching if we reach a known chat message boundary or body
                        if (
                            currentElement.classList.contains("chat-row-assistant-message-container") ||
                            currentElement.classList.contains("chat-row-user-message-container") ||
                            currentElement.tagName === "BODY"
                        ) {
                            break
                        }
                        currentElement = currentElement.parentElement
                    }

                    if (preferPlainTextCopy) {
                        // For code blocks or elements with pre-formatted white-space, get plain text.
                        textToCopy = selection.toString()
                    } else {
                        // For other content, use the existing HTML-to-Markdown conversion
                        const clonedSelection = range.cloneContents()
                        const div = document.createElement("div")
                        div.appendChild(clonedSelection)
                        const selectedHtml = div.innerHTML
                        textToCopy = await convertHtmlToMarkdown(selectedHtml)
                    }

                    if (textToCopy !== null) {
                        try {
                            FileServiceClient.copyToClipboard(StringRequest.create({ value: textToCopy })).catch((err) => {
                                console.error("Error copying to clipboard:", err)
                            })
                            e.preventDefault()
                        } catch (error) {
                            console.error("Error copying to clipboard:", error)
                        }
                    }
                }
            }
        }
        document.addEventListener("copy", handleCopy)

        return () => {
            document.removeEventListener("copy", handleCopy)
        }
    }, [])
    // Button state is now managed by useButtonState hook

    // handleFocusChange is already provided by chatState

    const draftRuntime = useTaskDraftRuntime()
    const { profiles, loaded: profilesLoaded, error: profilesError } = useApiProfiles()
    const profileDisplay = useMemo(
        () =>
            resolveProfileDisplayState({
                profiles,
                loaded: profilesLoaded,
                error: profilesError,
                profileId: mode === "plan" ? apiConfiguration?.planModeProfileId : apiConfiguration?.actModeProfileId,
                profileName: mode === "plan" ? apiConfiguration?.planModeProfile : apiConfiguration?.actModeProfile,
            }),
        [apiConfiguration, mode, profiles, profilesError, profilesLoaded],
    )
    const baseProfile = useMemo(
        () =>
            profileDisplay.kind === "selected" ? profileDisplay.profile : resolveActiveProfile(profiles, apiConfiguration, mode),
        [profileDisplay, profiles, apiConfiguration, mode],
    )
    const { models, defaultModelId } = useProviderModels(baseProfile ? resolveProfileCatalogKey(baseProfile) : "")
    const draftModelOverride = hasTaskSurface
        ? undefined
        : draftForProfile(draftRuntime?.drafts, mode, baseProfile?.id)?.modelOverride
    const activeModelOverride = hasTaskSurface ? taskModelId(apiConfiguration, mode) : draftModelOverride
    const activeProfile = useMemo(
        () =>
            baseProfile &&
            withTaskModel(baseProfile, activeModelOverride, {
                models,
                defaultModelId,
            }),
        [activeModelOverride, baseProfile, models, defaultModelId],
    )
    const submitLocalReportBug = useCallback(
        async (_draft: InteractionDraft, semanticDocument = draftSubmission.projection.document): Promise<boolean> => {
            if (
                !semanticDocument ||
                !isReportBugSemanticDocument(semanticDocument) ||
                !shouldUseLocalReportBugFallback(profileDisplay, taskViewState?.activeInteraction?.kind)
            ) {
                return false
            }
            await SlashServiceClient.reportBug(StringRequest.create({ value: reportBugDetails(semanticDocument) }))
            return true
        },
        [draftSubmission.projection.document, profileDisplay, taskViewState?.activeInteraction?.kind],
    )
    const selectedModelInfo = useMemo(() => {
        if (!activeProfile) {
            return EMPTY_MODEL_INFO
        }
        return resolveProfileModelInfo(activeProfile, { models, defaultModelId })
    }, [activeProfile, models, defaultModelId])
    const displayedApiMetrics = useMemo(
        () => ({
            ...(apiMetrics ?? { totalTokensIn: 0, totalTokensOut: 0, totalCost: 0 }),
            currency: resolveTaskCurrency(apiMetrics?.currency),
        }),
        [apiMetrics],
    )

    // The model's declared input media decide whether the file dialog offers images.
    const imagesAllowed = useMemo(
        () => [...resolveInputMediaTypes(selectedModelInfo)].some((mediaType) => mediaType.startsWith("image/")),
        [selectedModelInfo],
    )

    // Subscribe to show webview events from the backend
    useEffect(() => {
        const cleanup = UiServiceClient.subscribeToShowWebview(
            {},
            {
                onResponse: (event) => {
                    // Only focus if not hidden and preserveEditorFocus is false
                    if (!isHidden && !event.preserveEditorFocus) {
                        composerRef.current?.focus()
                    }
                },
                onError: (error) => {
                    console.error("Error in showWebview subscription:", error)
                },
                onComplete: () => {
                    console.log("showWebview subscription completed")
                },
            },
        )

        return cleanup
    }, [composerRef, isHidden])

    // Set up addToInput subscription
    const { engine: composerEngine } = composer
    // Read at event time, so a catalog refresh does not resubscribe the stream.
    const semanticCatalogRef = useRef(semanticCatalog)
    semanticCatalogRef.current = semanticCatalog
    useEffect(() => {
        const cleanup = UiServiceClient.subscribeToAddToInput(
            {},
            {
                onResponse: (event) => {
                    if (event.text) {
                        appendAddToInput(composerEngine, semanticCatalogRef.current, event)
                        // Focus the input with the caret on the new line, scrolled into view, for easy typing.
                        setTimeout(() => {
                            composerRef.current?.focus()
                            composerRef.current?.revealCaret()
                        }, 0)
                    }
                },
                onError: (error) => {
                    console.error("Error in addToInput subscription:", error)
                },
                onComplete: () => {
                    console.log("addToInput subscription completed")
                },
            },
        )

        return cleanup
    }, [composerEngine, composerRef])

    // Removed: useMount auto-focus and timer auto-focus.
    // Dline must not steal focus from the user's active input
    // (terminal, editor, etc.). Focus is managed explicitly via
    // subscribeToShowWebview (user-triggered) and addToInput (content-driven).

    const visibleMessages = useMemo(() => {
        return withoutFooterOwnedApproval(filterVisibleMessages(modifiedMessages), modifiedMessages, taskViewState)
    }, [modifiedMessages, taskViewState])

    // The pending row edits the selection in the chat; the footer submits the same state.
    const interactionAnchor = useMemo(
        () => (taskViewState ? findActiveInteractionAnchor(modifiedMessages, taskViewState) : undefined),
        [modifiedMessages, taskViewState],
    )
    const interactionSelection = useInteractionSelection(taskViewState, interactionAnchor)

    const renderPendingApprovalCard = useCallback(
        (message: UiMessage) => (
            <PendingApprovalCard chatState={chatState} lastModifiedMessage={modifiedMessages.at(-1)} message={message} />
        ),
        [chatState, modifiedMessages],
    )

    const lastProgressMessageText = useMemo(() => {
        if (!focusChainSettings.enabled) {
            return undefined
        }
        return currentFocusChainChecklist || undefined
    }, [focusChainSettings.enabled, currentFocusChainChecklist])

    const showFocusChainPlaceholder = useMemo(() => {
        // Show placeholder whenever focus chain is enabled and no checklist exists yet.
        return focusChainSettings.enabled && !lastProgressMessageText
    }, [focusChainSettings.enabled, lastProgressMessageText])

    // The fold header states a block's Provider cost, so the chat hands the fold
    // step the opening whose round records own those figures.
    const groupedMessages = useGroupedChatRows(
        modifiedMessages,
        visibleMessages,
        aggressiveRendering,
        taskViewState?.activeInteraction?.askMessageTs,
        taskViewState,
    )

    // Use scroll behavior hook
    const scrollBehavior = useScrollBehavior(
        messages,
        visibleMessages,
        groupedMessages,
        expandedRows,
        setExpandedRows,
        setExpandedFolds,
    )

    // Use message handlers hook (must come after scrollBehavior so we can pass disableAutoScrollRef)
    const messageHandlers = useMessageHandlers(messages, chatState, scrollBehavior.disableAutoScrollRef, taskId)
    const handleTaskClose = useCallback(async () => {
        // Retire the opening request before Close so a late RPC failure cannot reopen feedback.
        dismissHistoryTaskOpening()
        await messageHandlers.handleTaskCloseButtonClick()
    }, [dismissHistoryTaskOpening, messageHandlers.handleTaskCloseButtonClick])
    const handleDeleteConfirmed = useCallback(() => {
        // Deletion remains backend-owned, but the confirmed Task must leave the
        // presentation immediately rather than waiting for lock and disk cleanup.
        dismissHistoryTaskOpening()
        if (taskKey) setLocallyClosedTaskKey(taskKey)
    }, [dismissHistoryTaskOpening, taskKey])
    const submitInteractionDraft = useCallback(
        async (draft: InteractionDraft): Promise<AcceptedInteractionSettlement | undefined> => {
            if (!taskViewState?.input.enterAction || !interactionSynchronized) {
                return undefined
            }
            const capturedDraft = captureInteractionDraft(draft)
            const request = buildInteractionRequest(taskViewState, taskViewState.input.enterAction, capturedDraft)
            if (!request) {
                return undefined
            }
            const settlement = createAcceptedInteractionSettlement(request, capturedDraft)
            const submissionEpoch = taskSessionRef.current.epoch
            clearOwnedDraft(settlement)
            try {
                const response = await dispatchInteraction(request)
                if (!response.accepted) {
                    // A refused payload comes back unchanged, so without a reason the
                    // send would look like it silently did nothing (BUGFIX-228).
                    if (restoreRejectedDraft(settlement, submissionEpoch) && response.result === INVALID_PAYLOAD_RESULT) {
                        composer.reportSendRefusal("submission_rejected")
                    }
                    return undefined
                }
                return settlement
            } catch (error: unknown) {
                restoreRejectedDraft(settlement, submissionEpoch)
                throw error
            }
        },
        [
            clearOwnedDraft,
            composer.reportSendRefusal,
            dispatchInteraction,
            interactionSynchronized,
            restoreRejectedDraft,
            taskViewState,
        ],
    )
    const submitOrdinaryTaskDraft = useCallback(
        async (draft: InteractionDraft): Promise<undefined> => {
            const view = taskViewState
            if (!view || view.activeInteraction || view.input.enterAction !== "reply" || !interactionSynchronized) {
                return undefined
            }
            const capturedDraft = captureInteractionDraft(draft)
            // A task without an active interaction has no interaction identity to
            // settle against, so the ask itself is the causal anchor. Reusing the
            // settlement type keeps this path on the same clear/restore contract as
            // the interaction and footer paths instead of clearing inline.
            // This path is guarded to run only without an active interaction, so
            // there is no turn or interaction identity to carry; the empty ids say
            // exactly that. Task and draft identity still gate the rollback.
            const settlement: AcceptedInteractionSettlement = {
                taskId: view.taskId,
                turnId: "",
                interactionId: "",
                stateRevision: view.stateRevision,
                draft: capturedDraft,
            }
            const submissionEpoch = taskSessionRef.current.epoch
            clearOwnedDraft(settlement)
            try {
                await TaskServiceClient.askResponse(
                    AskResponseRequest.create({
                        responseType: "messageResponse",
                        text: capturedDraft.text,
                        images: capturedDraft.images,
                        files: capturedDraft.files,
                        ...(capturedDraft.semanticInput === undefined
                            ? {}
                            : { semanticInput: toProtoSemanticInputDocument(capturedDraft.semanticInput) }),
                    }),
                )
            } catch (error: unknown) {
                restoreRejectedDraft(settlement, submissionEpoch)
                throw error
            }
            return undefined
        },
        [clearOwnedDraft, interactionSynchronized, restoreRejectedDraft, taskViewState],
    )
    const taskInputEnabled = Boolean(taskViewState?.input.enabled && taskViewState.input.enterAction && interactionSynchronized)
    const taskIsReadOnly = taskLockStatus?.isLocked === true
    const activeContextTransition =
        modeSwitch?.phase === "preflighting" ||
        modeSwitch?.phase === "compacting" ||
        modeSwitch?.phase === "committing" ||
        profileSwitch?.phase === "preflighting" ||
        profileSwitch?.phase === "compacting" ||
        profileSwitch?.phase === "committing"
    // The queue is drained at a turn end or a tool round, and any working task
    // (streaming, executing tools, awaiting approval, between turns, resuming or
    // retrying, compacting, or transitioning mode/profile) must allow input to
    // enter the durable queue without blocking. Read-only, cancelling, and
    // aborted surfaces never accept new queued writes.
    const queueCanDeliver =
        taskViewState && !taskIsReadOnly && taskViewState.phase !== "cancelling" && taskViewState.phase !== "aborted"
            ? taskViewState.input.queueable === true ||
              taskPhaseStillDelivers(taskViewState.phase) ||
              contextCompactionActive ||
              activeContextTransition
            : false
    // The composer's action button cancels through the same task action the footer offers.
    const cancelAction = hasTaskSurface ? enabledCancelAction(taskViewState) : undefined
    const cancelTask = useMemo(
        () =>
            cancelAction && taskViewState
                ? () =>
                      dispatchTaskAction(taskViewState, cancelAction).catch((error: unknown) => {
                          console.error("Failed to cancel the task from the composer:", error)
                      })
                : undefined,
        [cancelAction, taskViewState],
    )
    // Resume lives on the composer's action button instead of the footer.
    const composerSubmitKind = hasTaskSurface && composerResumesTask(taskViewState) ? "resume" : "send"
    // While the task runs, the action button tints by the same generation rate
    // the task header reports as TPM.
    const outputTokensPerSecond =
        hasTaskSurface && queueCanDeliver ? tokensPerSecondFromPerMinute(apiMetrics?.tokensPerMinute) : undefined
    const canRenderCompactTask = Boolean(taskViewState?.taskId)
    const canRenderForceTruncate = taskViewState?.forceTruncateAvailable === true
    useEffect(() => {
        if (!contextCompactionActive || !compactCommandPendingRef.current) return
        compactCommandPendingRef.current = false
        setCompactCommandPending(false)
    }, [contextCompactionActive])
    // A working task has no dialog to answer, yet it can still compact beside the work in progress.
    const compactCanRun = taskInputEnabled || queueCanDeliver
    const compactTaskDisabled = !compactCanRun || contextCompactionActive || compactCommandPending || forceTruncateTaskRpcPending
    const forceTruncateTaskDisabled =
        !taskInputEnabled || contextCompactionActive || compactCommandPending || forceTruncateTaskRpcPending
    const submitCompactTask = useCallback(async (): Promise<boolean> => {
        if (!taskViewState?.taskId || !compactCanRun || contextCompactionActive || compactCommandPendingRef.current) {
            return false
        }
        // The header button means compaction, so it sends the command node itself
        // rather than text that only reads as the command under this catalog.
        const atom = createCommandAtom(semanticCatalog, MANUAL_COMPACT_COMMAND_ID, MANUAL_COMPACT_COMMAND)
        const segments: ComposerSegment[] = atom
            ? [{ kind: "atom", atom }]
            : [{ kind: "text", text: MANUAL_COMPACT_COMMAND, source: "typed" }]
        const command = composeComposerSubmission(segments, { catalog: semanticCatalog, documentId: crypto.randomUUID() })
        const draft = {
            text: command.text,
            images: [],
            files: [],
            ...(command.semanticInput === undefined ? {} : { semanticInput: command.semanticInput }),
        }

        compactCommandPendingRef.current = true
        setCompactCommandPending(true)
        let accepted = false
        try {
            // Compaction is an action, not an answer. The task carries a bare command
            // out at once beside whatever is open - a dialog keeps waiting, an
            // interrupted task stays paused, a working task goes on - instead of
            // answering, resuming or queueing anything for it.
            accepted = await inputQueue.enqueue(draft, "queued")
            return accepted
        } finally {
            if (!accepted) {
                compactCommandPendingRef.current = false
                setCompactCommandPending(false)
            }
        }
    }, [compactCanRun, contextCompactionActive, inputQueue.enqueue, semanticCatalog, taskViewState?.taskId])
    const submitForceTruncateTask = useCallback(async (): Promise<boolean> => {
        if (!taskViewState?.taskId || !taskInputEnabled || contextCompactionActive || forceTruncateTaskRpcPendingRef.current) {
            return false
        }
        forceTruncateTaskRpcPendingRef.current = true
        setForceTruncateTaskRpcPending(true)
        try {
            const response = await TaskServiceClient.compactTask(
                CompactTaskRequest.create({
                    forceTruncate: true,
                    taskId: taskViewState.taskId,
                    stateRevision: taskViewState.stateRevision,
                }),
            )
            return response.accepted
        } finally {
            forceTruncateTaskRpcPendingRef.current = false
            setForceTruncateTaskRpcPending(false)
        }
    }, [contextCompactionActive, taskInputEnabled, taskViewState])
    const submitFollowupOption = useCallback(
        async (message: UiMessage, option: string): Promise<void> => {
            const view = taskViewState
            const interaction = view?.activeInteraction
            if (
                !view ||
                !interactionSynchronized ||
                interaction?.kind !== "followup" ||
                interaction.taskAsk !== "followup" ||
                interaction.askMessageTs !== message.ts ||
                interaction.interactionId !== message.interactionId ||
                view.input.enterAction !== "reply"
            ) {
                return
            }
            const capturedDraft = captureInteractionDraft(currentDraftRef.current)
            const segments = composer.engine.getState().segments
            // An attachment still staging or failed would be lost, so the option
            // is refused like any send of this draft, and the composer says why.
            const block = composerSendBlock(segments)
            if (block) {
                composer.reportSendRefusal(block)
                return
            }
            // The option is model-authored text: it is held literal, and the user's
            // own text keeps whatever it still holds back (WS-041 AC-09).
            const composed = composeComposerSubmission(trimSegments(segments), {
                catalog: semanticCatalog,
                documentId: composer.documentId,
                literalPrefix: isBlankDraft(segments) ? option : `${option}: `,
            })
            const { semanticInput: _previous, ...plainDraft } = capturedDraft
            const responseDraft = {
                ...plainDraft,
                text: composed.text,
                ...(composed.semanticInput === undefined ? {} : { semanticInput: composed.semanticInput }),
            }
            const request = buildInteractionRequest(view, "reply", responseDraft)
            if (!request) return
            const settlement = createAcceptedInteractionSettlement(request, capturedDraft)
            clearOwnedDraft(settlement)
            await TaskServiceClient.dispatchInteraction(request)
        },
        [
            clearOwnedDraft,
            composer.documentId,
            composer.engine,
            composer.reportSendRefusal,
            interactionSynchronized,
            semanticCatalog,
            taskViewState,
        ],
    )

    const footerRef = useRef<HTMLElement>(null)
    const placeholderText = t(hasTaskSurface ? "chatInput.view.messagePlaceholder" : "chatInput.view.taskPlaceholder")

    return (
        <ChatLayout footerRef={footerRef} isHidden={isHidden}>
            <div className="chat-timeline flex flex-col flex-1 overflow-hidden">
                {showNavbar && <Navbar />}
                {visibleTask ? (
                    <TaskSection
                        apiMetrics={displayedApiMetrics}
                        compactTaskDisabled={compactTaskDisabled}
                        forceTruncateAvailable={canRenderForceTruncate}
                        forceTruncateTaskDisabled={forceTruncateTaskDisabled}
                        lastApiReqTotalTokens={lastApiReqTotalTokens}
                        lastProgressMessageText={lastProgressMessageText}
                        messageHandlers={{ ...messageHandlers, handleTaskCloseButtonClick: handleTaskClose }}
                        onCompactTask={canRenderCompactTask ? submitCompactTask : undefined}
                        onDeleteConfirmed={handleDeleteConfirmed}
                        onForceTruncateTask={canRenderForceTruncate ? submitForceTruncateTask : undefined}
                        selectedModelInfo={{
                            contextWindow: selectedModelInfo.capabilities?.contextWindow,
                            pricing: selectedModelInfo.pricing,
                            supportsPromptCache: selectedModelInfo.capabilities?.supportsPromptCache ?? false,
                            supportsImages: selectedModelInfo.capabilities?.supportsImages || false,
                        }}
                        showFocusChainPlaceholder={showFocusChainPlaceholder}
                        task={visibleTask}
                        taskId={taskViewState?.taskId}
                    />
                ) : hasTaskSurface ? (
                    <div className="flex items-center justify-between gap-2 px-4 py-2">
                        <span className="text-description text-sm" role="status">
                            {t("chatInput.view.loadingTask")}
                        </span>
                        <NewTaskButton onClick={handleTaskClose} />
                    </div>
                ) : (
                    <WelcomeSection
                        hideAnnouncement={hideAnnouncement}
                        shouldShowQuickWins={shouldShowQuickWins}
                        showAnnouncement={showAnnouncement}
                        showHistoryView={showHistoryView}
                        taskHistory={taskHistory}
                        version={version}
                    />
                )}
                {hasTaskSurface && (
                    <McpResponseModes opening={taskKey ?? taskId}>
                        <TaskActivityTabs activeCount={activeCount} onChange={handleContentTabChange} value={contentTab} />
                        {contentTab === "chat" ? (
                            visibleTask ? (
                                <TaskActivityNavigationProvider onNavigate={navigateToActivity}>
                                    <InteractionSelectionProvider value={interactionSelection}>
                                        <MessagesArea
                                            chatState={chatState}
                                            groupedMessages={groupedMessages}
                                            messageHandlers={messageHandlers}
                                            modifiedMessages={modifiedMessages}
                                            onFollowupOptionSelect={submitFollowupOption}
                                            scrollBehavior={scrollBehavior}
                                            takeTaskFocus={takeTaskFocus}
                                            task={visibleTask}
                                        />
                                    </InteractionSelectionProvider>
                                </TaskActivityNavigationProvider>
                            ) : null
                        ) : taskId ? (
                            <TaskActivityPanel
                                chatState={chatState}
                                filters={activityFilters}
                                focusActivityId={focusedActivityId}
                                messages={messages}
                                onFiltersChange={handleActivityFiltersChange}
                                taskId={taskId}
                                taskInstanceId={taskInstanceId}
                            />
                        ) : null}
                    </McpResponseModes>
                )}
            </div>
            <footer className="bg-background flex flex-col gap-[0.375rem] mt-3" ref={footerRef} style={{ gridRow: "2" }}>
                {hasTaskSurface && taskViewState ? (
                    <InteractionHost
                        dispatch={dispatchInteraction}
                        draft={interactionDraft}
                        messages={modifiedMessages}
                        onDraftAccepted={clearOwnedDraft}
                        onDraftRejected={(settlement) => restoreRejectedDraft(settlement, sessionEpoch)}
                        onSuccessorAccepted={retainSuccessorDraft}
                        renderApprovalCard={renderPendingApprovalCard}
                        selection={interactionSelection}
                        showTimeline={false}
                        view={taskViewState}
                    />
                ) : hasTaskSurface && !taskViewState ? (
                    <div role="alert">{t("chatInput.view.interactionUnavailable")}</div>
                ) : null}
                <div className="chat-surface mb-2">
                    <AutoApproveBar />
                    <InputSection
                        canQueueInput={hasTaskSurface ? queueCanDeliver : false}
                        chatState={chatState}
                        draft={interactionDraft}
                        enabled={hasTaskSurface ? taskInputEnabled : undefined}
                        imagesAllowed={imagesAllowed}
                        inputQueue={inputQueue.entries}
                        messageHandlers={messageHandlers}
                        onCancelQueuedInput={inputQueue.cancelEdit}
                        onCancelTask={cancelTask}
                        onCommitQueuedInput={inputQueue.commitEditWithOutcome}
                        onDraftAccepted={clearOwnedDraft}
                        onEditQueuedInput={inputQueue.beginEdit}
                        onEnqueueInput={inputQueue.enqueueWithOutcome}
                        onRemoveQueuedInput={inputQueue.remove}
                        onReorderQueuedInput={inputQueue.reorder}
                        onReportBugFallback={submitLocalReportBug}
                        onSetQueuedPaused={inputQueue.setPaused}
                        onSubmit={
                            hasTaskSurface
                                ? taskViewState?.activeInteraction
                                    ? submitInteractionDraft
                                    : submitOrdinaryTaskDraft
                                : undefined
                        }
                        onToggleQueuedMode={inputQueue.toggleMode}
                        outputTokensPerSecond={outputTokensPerSecond}
                        placeholderText={placeholderText}
                        queueOwner={hasTaskSurface ? taskKey : undefined}
                        scrollBehavior={scrollBehavior}
                        semanticCatalog={semanticCatalog}
                        shouldDisableFilesAndImages={Boolean(
                            hasTaskSurface &&
                                (!taskViewState ||
                                    !interactionSynchronized ||
                                    Boolean(
                                        taskViewState.activeInteraction &&
                                            !taskViewState.input.acceptsImages &&
                                            !taskViewState.input.acceptsFiles,
                                    )),
                        )}
                        submissionIdentity={
                            hasTaskSurface
                                ? (taskViewState?.activeInteraction?.interactionId ??
                                  `draft-${interactionDraft.ownerRevision ?? "unowned"}`)
                                : `draft-${interactionDraft.ownerRevision ?? "unowned"}`
                        }
                        submissionScope={hasTaskSurface ? taskId : undefined}
                        submitKind={composerSubmitKind}
                    />
                </div>
            </footer>
        </ChatLayout>
    )
}

export default ChatView
