// type that represents json data that is sent from extension to webview, called ExtensionMessage and has 'type' enum which can be 'plusButtonClicked' or 'settingsButtonClicked' or 'hello'

import type { CommandLocation, WorkspaceLocation } from "@shared/multi-root/types"
import { RemoteConfigFields } from "@shared/storage/state-keys"
import type { Environment } from "../config"
import type { AggressiveRenderingSetting } from "./AggressiveRendering"
import { AutoApprovalSettings } from "./AutoApprovalSettings"
import { ApiConfiguration } from "./api"
import { BrowserSettings } from "./BrowserSettings"
import type { ChatInputSendShortcut } from "./ChatInputSendShortcut"
import type { ResultInterval } from "./chat/resultInterval"
import { ClineRulesToggles } from "./cline-rules"
import type { CodeExecutionPresentationV1 } from "./code-execution-tools"
import type { CompactionFailureKind } from "./context-compaction-failure"
import type { ContextWindowIndicatorSnapshot } from "./context-window-indicator"
import { DlineFeatureSettings } from "./DlineFeatureSettings"
import { FocusChainSettings } from "./FocusChainSettings"
import type { FocusChainTiming } from "./focus-chain-utils"
import { HistoryItem } from "./HistoryItem"
import type { QueuedInputEntry } from "./InputQueue"
import type { ImageGenerationPresentationV1 } from "./image-generation"
import type { SubmittedInputFacts } from "./input-semantics/submitted-input"
import type { LoadCapabilityPayload } from "./load-capabilities"
import { McpDisplayMode } from "./McpDisplayMode"
import { ClineMessageModelInfo } from "./messages"
import type { ModeSwitchSnapshot } from "./mode-switch"
import type { PromptCacheHealthSnapshot } from "./PromptCacheHealth"
import type { PromptFreshnessSnapshot } from "./PromptFreshness"
import type { ProfileSwitchSnapshot } from "./profile-switch"
import type {
    HooksToggles,
    RefreshedSkills,
    RefreshedSubagents,
    SubagentCapabilitiesResponse,
    ToolGroup,
} from "./proto/dline/file"
import { OnboardingModelGroup } from "./proto/dline/state"
import type { TaskLockStatus } from "./proto/dline/task"
import type { SpawnSelection } from "./spawn-task"
import { Mode } from "./storage/types"
import type { TaskCapabilityToggles } from "./TaskCapabilityToggles"
import { TelemetrySetting } from "./TelemetrySetting"
import type { TransitionDraftProjection } from "./TransitionDraft"
import type { UiLanguagePreference } from "./UiLanguage"
import { UserInfo } from "./UserInfo"
import type { LocalSearchEngineId } from "./web-search"
import type { WebFetchPresentationV1, WebSearchPresentationV1 } from "./web-tools"
// webview will hold state
export interface ExtensionMessage {
    type: "grpc_response" // New type for gRPC responses
    grpc_response?: GrpcResponse
}

/**
 * One protobuf message serialized as a JSON object.
 *
 * Which message it is depends on the RPC that produced it, so this fixes only
 * what every response shares: a message is always an object, never a bare
 * scalar. The RPC's generated type supplies the concrete fields at the call
 * site.
 */
export type ProtoJsonMessage = object

export type GrpcResponse = {
    message?: ProtoJsonMessage // JSON serialized protobuf message
    request_id: string // Same ID as the request
    error?: string // Optional error message
    is_streaming?: boolean // Whether this is part of a streaming response
    sequence_number?: number // For ordering chunks in streaming responses
}

export type Platform = "aix" | "darwin" | "freebsd" | "linux" | "openbsd" | "sunos" | "win32" | "unknown"

export const DEFAULT_PLATFORM = "unknown"

export const COMMAND_CANCEL_TOKEN = "__cline_command_cancel__"

/** Transient checkpoint notice. Other checkpoint messages carry raw diagnostics. */
export const CHECKPOINT_SLOW_START = "checkpoint.initializing_slowly"

/** Canonical lifecycle status for a command timeline message. */
export type CommandStatus =
    | "pending"
    | "running"
    | "completed"
    | "failed"
    | "cancelled"
    | "skipped"
    | "interrupted"
    | "timeout"
    | "not_started"
    | "unverified"

/** A notification addresses a task and its stable message timestamp, never a page offset. */
export interface TaskFocusTarget {
    readonly taskId: string
    readonly messageTs?: number
}

/** Each click is delivered to exactly one opening, even when it repeats the same target. */
export interface TaskFocusRequest extends TaskFocusTarget {
    readonly taskInstanceId: string
    readonly requestId: string
}

export interface ExtensionState {
    /** Transient navigation intent; not a task command or a persisted setting. */
    taskFocus?: TaskFocusRequest
    /** Monotonic revision used to reject stale asynchronous state snapshots. */
    stateRevision: number
    /** Current task-local mode-switch transaction state. */
    modeSwitch?: ModeSwitchSnapshot
    /** Current task-local Profile transition state. */
    profileSwitch?: ProfileSwitchSnapshot
    isNewUser: boolean
    welcomeViewCompleted: boolean
    onboardingModels: OnboardingModelGroup | undefined
    apiConfiguration?: ApiConfiguration
    autoApprovalSettings: AutoApprovalSettings
    browserSettings: BrowserSettings
    remoteBrowserHost?: string
    preferredLanguage?: string
    /** Committed global preference, not the resolved display language. */
    uiLanguage: UiLanguagePreference
    /** Raw, optional metadata from the host; never a persisted preference. */
    hostDisplayLanguage?: string
    chatInputSendShortcut: ChatInputSendShortcut
    mode: Mode
    checkpointManagerErrorMessage?: string
    checkpointRetry?: "available" | "running"
    /** Task description displayed in fixed header; sent once, never repeated */
    taskTitleMessage?: UiMessage
    /** Total count of body messages (excluding task) for virtuoso totalCount */
    totalMessageCount?: number
    /** Destructive sequence revision used to refetch same-count message replacements. */
    messageWindowRevision?: number
    /**
     * Changes when the backend renumbers the shown conversation, so a window
     * fetched before no longer addresses the same rows by position and must be
     * replaced rather than merged.
     */
    messageIndexSpace?: number
    /** Index of the first item in the current window within the full message list */
    firstItemIndex?: number
    currentTaskItem?: HistoryItem
    currentFocusChainChecklist?: string | null
    focusChainTiming?: FocusChainTiming | null
    focusChainHistory?: string | null
    /**
     * Set when this payload was reduced because it exceeded the size a state
     * push may occupy. Some fields are then absent rather than empty, and the
     * webview must not read their absence as the user having no data.
     */
    stateDegraded?: boolean
    mcpMarketplaceEnabled?: boolean
    mcpDisplayMode: McpDisplayMode
    planActSeparateModelsSetting: boolean
    enableCheckpointsSetting?: boolean
    platform: Platform
    environment?: Environment
    shouldShowAnnouncement: boolean
    taskHistory: HistoryItem[]
    usageReportingSetting: TelemetrySetting
    errorReportingSetting: TelemetrySetting
    /** Complete task interaction projection derived only from runtime state. */
    taskViewState?: TaskViewState
    /** Input the user queued while the task was busy; the backend owns it. */
    inputQueue?: QueuedInputEntry[]
    /** A draft a Mode switch carried, kept until the dialog it answers takes it. */
    transitionDraft?: TransitionDraftProjection
    shellIntegrationTimeout: number
    terminalReuseEnabled?: boolean
    terminalOutputLineLimit: number
    terminalCommandTimeoutSeconds: number
    terminalCommandHandoffSeconds: number
    /** How long a provider stream may stay silent before it is treated as stalled (seconds). */
    streamIdleTimeoutSeconds?: number
    autoRetryUsageLimit?: boolean
    maxConsecutiveMistakes: number
    defaultTerminalProfile?: string
    vscodeTerminalExecutionMode: string
    backgroundCommandRunning?: boolean
    backgroundCommandTaskId?: string
    lastCompletedCommandTs?: number
    userInfo?: UserInfo
    version: string
    distinctId: string
    globalClineRulesToggles: ClineRulesToggles
    localClineRulesToggles: ClineRulesToggles
    localWorkflowToggles: ClineRulesToggles
    globalWorkflowToggles: ClineRulesToggles
    localCursorRulesToggles: ClineRulesToggles
    localWindsurfRulesToggles: ClineRulesToggles
    remoteRulesToggles?: ClineRulesToggles
    remoteWorkflowToggles?: ClineRulesToggles
    localAgentsRulesToggles: ClineRulesToggles
    mcpResponsesCollapsed?: boolean
    strictPlanModeEnabled?: boolean
    yoloModeToggled?: boolean
    useAutoCondense?: boolean
    autoCondenseTriggerPercent?: number
    autoCondenseMinReserveTokens?: number
    autoCondenseMaxReserveTokens?: number
    autoCondenseMaxContextTokens?: number
    /** Turns between periodic full environment rebuilds; 0 stops the periodic rebuild. */
    environmentResetInterval?: number
    subagentsEnabled?: boolean
    mcpEnabled?: boolean
    mcpToolsOnDemandEnabled?: boolean
    imageGenerationEnabled?: boolean
    speechInputEnabled?: boolean
    speechProfileId?: string
    clineWebToolsEnabled?: boolean
    localWebSearchEngine?: LocalSearchEngineId
    searxngSearchUrl?: string
    worktreesEnabled?: DlineFeatureSettings
    /** Future checkpoint roots outside the workspace; setting only, runtime wiring is intentionally deferred. */
    externalFileCheckpoints?: DlineFeatureSettings
    /** Chat folding level: the rollout offers the setting, the user picks the level. */
    aggressiveRendering?: AggressiveRenderingSetting
    /** Account sign-in and views: the rollout offers the setting, the user's setting turns the views on. */
    accountEnabled?: DlineFeatureSettings
    awayModeEnabled?: boolean
    autoAwayModeEnabled?: boolean
    /** Rollout availability only; it never enables either user preference. */
    awayModeGateEnabled?: boolean
    focusChainSettings: FocusChainSettings
    customPrompt?: string
    favoritedModelIds: string[]
    /** Version counter incremented when ModelRegistry reloads from disk (fs-watch). Webview uses this to re-fetch models. */
    providersVersion: number
    /** Process-local revision incremented after each local or externally observed Profile Catalog commit. */
    profileCatalogRevision: number
    // NEW: Add workspace information
    workspaceRoots: WorkspaceLocation[]
    commandDirectory?: CommandLocation & { taskId: string; taskInstanceId: string }
    primaryRootIndex: number
    isMultiRootWorkspace: boolean
    multiRootSetting: DlineFeatureSettings
    hooksEnabled?: boolean
    remoteConfigSettings?: Partial<RemoteConfigFields>
    /** Display metadata only. Shell values remain on the workspace-validated profile RPC. */
    capabilityFiles?: RefreshedSkills &
        RefreshedSubagents & {
            revision: number
            hooks?: HooksToggles
            shellRevision: number
            candidates?: SubagentCapabilitiesResponse
            tools?: ToolGroup[]
        }
    globalSkillsToggles?: Record<string, boolean>
    localSkillsToggles?: Record<string, boolean>
    remoteSkillsToggles?: Record<string, boolean>
    /** Task-local capability snapshot used for prompt construction and refresh. */
    taskCapabilityToggles?: TaskCapabilityToggles
    /** Configured tool-call concurrency ceiling, already clamped to its range. */
    maxParallelToolCalls?: number
    /** Configured subagent concurrency ceiling, already clamped to its range. */
    maxParallelSubagents?: number
    backgroundEditEnabled?: boolean
    optOutOfRemoteConfig?: boolean
    doubleCheckCompletionEnabled?: boolean
    lazyTeammateModeEnabled?: boolean
    showFeatureTips?: boolean
    showActiveTasksInEnvDetails?: boolean
    openAiCodexIsAuthenticated?: boolean
    /** API usage metrics, computed from all messages by the backend */
    apiMetrics?: {
        totalTokensIn: number
        totalTokensOut: number
        totalCacheWrites?: number
        totalCacheReads?: number
        totalCost: number
        cacheHitRate?: number // Overall cache hit rate percentage (0-100)
        currency?: string // Billing currency code
        activeSeconds?: number
        requestsPerMinute?: number
        tokensPerMinute?: number
        rpmBasis?: "execution_duration" | "provider_duration" | "legacy_active_seconds" | "unavailable"
        executionCount?: number
    }
    /** Authoritative segmented context-window indicator for the active Task. */
    contextWindowIndicator?: ContextWindowIndicatorSnapshot
    /** Compatibility total derived from contextWindowIndicator's four segments. */
    lastApiReqTotalTokens?: number
    /** Current Task-local prompt cache health snapshot. */
    promptCacheHealth?: PromptCacheHealthSnapshot
    /** Current Task-local frozen prompt freshness snapshot. */
    promptFreshness?: PromptFreshnessSnapshot
    /** Account-level usage/balance info queried from provider API */
    accountUsage?: AccountUsageData
    /** Task lock status indicating if the current task is locked by another instance */
    taskLockStatus?: TaskLockStatus
}

/**
 * Account-level usage or balance information.
 * Shared type used by both core API handlers and webview UI.
 * Kept in sync with proto AccountUsage message.
 */
export interface AccountUsageData {
    /** Profile and provider that own this snapshot. Populated by the usage service boundary. */
    profileId?: string
    providerId?: string
    currency: string
    remainingBalance?: number
    toppedUpBalance?: number
    grantedBalance?: number
    planType?: string
    allowed?: boolean
    limitReached?: boolean
    /** Usage quota windows for quota-mode providers (e.g., Codex, Copilot) */
    quotas?: AccountUsageQuotaData[]
    /** Optional provider-owned reset credits exposed through the shared usage capability. */
    resetCredits?: AccountUsageResetCreditData[]
    resetCreditsAvailableCount?: number
    /**
     * ISO timestamp of the read that produced this snapshot.
     *
     * A snapshot is held until the user refreshes it, so the surfaces state its
     * age instead of implying the numbers are current.
     */
    retrievedAt?: string
    isAvailable?: boolean
    dailyInputTokens?: number
    dailyOutputTokens?: number
    dailyCacheHitTokens?: number
    dailyCacheMissTokens?: number
    /**
     * Usage measured from this installation's own committed facts.
     *
     * It is separate from the remote balance above rather than merged into it: the
     * balance is read from the provider, these numbers are this installation's own
     * record, and a surface must be able to show one while the other is unavailable.
     */
    local?: AccountUsageLocalData
    /**
     * Why the latest read failed, when it did.
     *
     * A failed read says nothing about the account, so the snapshot above keeps
     * standing and a surface reports the failure beside it instead of hiding it.
     */
    lastError?: string
    /** ISO timestamp of the failed attempt, so the failure can be placed in time. */
    lastAttemptAt?: string
}

/**
 * Today's usage derived from facts this installation already committed.
 *
 * Every field is a measured value. A missing number means the source did not report
 * it, which is why `usageReported` exists instead of treating zero as absent, and why
 * `degraded` accompanies numbers that may be incomplete.
 */
export interface AccountUsageLocalData {
    /** Fresh input; cache reads and writes are reported separately and never overlap it. */
    inputTokens: number
    /** Generated output, already including thoughts tokens. */
    outputTokens: number
    thoughtsTokens?: number
    cacheWriteTokens?: number
    cacheReadTokens?: number
    /** Input the provider reported as cache hits and misses, when it reports them. */
    cacheHitTokens?: number
    cacheMissTokens?: number
    /** True when the provider reported usage at all; absence is not zero. */
    usageReported: boolean
    /** Inclusive legacy input folded in from the pre-migration day ledger. */
    legacyInputTokens?: number
    /** True when an older day total contributes and cannot be split by model or key. */
    legacyPartial?: boolean
    /** True when the source could not be read completely, so the numbers are incomplete. */
    degraded?: boolean
    /** ISO timestamp of the read that produced these numbers. */
    retrievedAt?: string
}

/** Single provider-owned reset credit that can be consumed through the shared usage action. */
export interface AccountUsageResetCreditData {
    id: string
    grantedAt?: string
    expiresAt?: string
}

/** Single usage quota window */
export interface AccountUsageQuotaData {
    type: string
    label: string
    used: number
    limit: number
    windowSeconds?: number
    resetAt?: string
    resetLabel?: string
    /**
     * Compact label for space-constrained surfaces such as the chat input bar.
     *
     * Supplied by the provider because providers name their windows
     * differently: a calendar week is not a rolling seven days.
     */
    shortLabel?: string
}

export interface CompactionConversationRange {
    logicalTurnRange: readonly [startIndex: number, endIndex: number]
    apiConversationRange: readonly [startIndex: number, endIndex: number]
    preCompactionApiEndIndex: number
}

/** Stable producer identity for a checkpoint presentation row. */
export type CheckpointSource =
    | { readonly kind: "round_start"; readonly turnId: string }
    | { readonly kind: "pre_compaction" }
    | {
          readonly kind: "pre_edit"
          readonly toolTs: number
          readonly toolName: string
          readonly dlineTid?: string
      }

export interface UiMessage {
    ts: number
    /** Projection-only committed source ordinal, never persisted in the message body. */
    messageIndex?: number
    type: "ask" | "say"
    ask?: UiAsk
    say?: UiSay
    text?: string
    reasoning?: string
    images?: string[]
    files?: string[]
    partial?: boolean
    commandStatus?: CommandStatus
    commandOutputIncomplete?: boolean
    /**
     * The command line a `command` row runs, kept apart from its directory and output.
     *
     * A row that predates this field states everything in `text`; `readCommandRow`
     * reads either shape. Writers set it through `writeCommandRowFacts` so no
     * writer assembles the text itself.
     */
    command?: string
    /** The directory a `command` row runs in, when the row states one. */
    commandWorkingDirectory?: string
    /** What a `command` row printed. Empty when the command produced no output. */
    commandOutput?: string
    /**
     * Whether the row asks the user to approve the command.
     *
     * Only a legacy row encodes this as a `REQ_APP` suffix on its command line;
     * reading it out of a command's own text would misread `echo REQ_APP`.
     */
    commandAsksApproval?: boolean
    /** Whether this command currently owns the foreground turn or is detached in the background. */
    commandExecutionMode?: CommandExecutionMode
    /** Legacy persisted handoff flag; current UI uses the backend-projected footer action. */
    commandCanMoveToBackground?: boolean
    /** Stable identity of the interaction that owns this ask presentation. */
    interactionId?: string
    /** Distinguishes directly submitted input from input delivered by InputQueue. */
    userInputKind?: "direct" | "queued"
    /** Original InputQueue delivery pool for queued user input. */
    queuedInputMode?: "queued" | "steering"
    /**
     * What each input in a user's row said and did when it was submitted, one
     * entry per input (a queued batch holds several). History renders from these
     * facts instead of reading `text` against the current catalog; a legacy row
     * without them is shown as plain text.
     */
    submittedInputs?: readonly SubmittedInputFacts[]
    /** Stable identity shared by the command message, activity, background record, and cancellation entry. */
    activityId?: string
    /** ts of the associated command message (set on command_output messages) */
    commandTs?: number
    exitCode?: number
    logPath?: string
    /** Ordered shadow revisions aligned with checkpointWorkspaceRoots. Legacy scalar values are promoted on read. */
    lastCheckpointHash?: string[]
    /** Workspace root identities captured with lastCheckpointHash so root reordering cannot misroute a restore. */
    checkpointWorkspaceRoots?: string[]
    isCheckpointCheckedOut?: boolean
    /**
     * Whether this completion produced workspace changes that can be diffed.
     *
     * Carried as its own field rather than encoded into `text`, because the
     * completion row is rewritten as an ask presentation using the model's
     * original result text, which would drop any marker appended to it.
     */
    completionHasChanges?: boolean
    /** Transport-only usage from the task's settled transcript, not a second durable total. */
    resultInterval?: ResultInterval
    isOperationOutsideWorkspace?: boolean
    conversationHistoryIndex?: number
    /**
     * Journal position the conversation stood at when the row was written.
     *
     * A restore returns the journal to exactly this point. The row's
     * `conversationHistoryIndex` alone cannot: a compacted conversation passes
     * through the same length more than once. Backend-only; never sent to the Webview.
     */
    conversationJournalSeq?: number
    /**
     * On a pre-edit checkpoint row: the round checkpoint row whose conversation
     * this row restores. Its own hash restores the files to just before the edit.
     */
    checkpointAnchorTs?: number
    /** Producer identity used to associate a restore point with its owning turn or tool card. */
    checkpointSource?: CheckpointSource
    conversationHistoryDeletedRange?: [number, number] // for when conversation history is truncated for API requests
    /** Canonical pre-compaction range stored only on a durable completed compaction card. */
    compactionConversationRange?: CompactionConversationRange
    modelInfo?: ClineMessageModelInfo
    imageGeneration?: ImageGenerationPresentationV1
}

export type CommandExecutionMode = "foreground" | "background"

export type UiAsk =
    | "followup"
    | "make_plan"
    | "act_mode_respond"
    | "command"
    | "command_output"
    | "completion_result"
    | "tool"
    | "api_req_failed"
    | "resume_task"
    | "resume_completed_task"
    | "mistake_limit_reached"
    | "browser_action_launch"
    | "use_mcp_server"
    | "new_task"
    | "spawn_task"
    | "condense"
    | "change_todo_list"
    | "qna_respond"
    | "summarize_task"
    | "report_bug"
    | "use_subagents"
    | "status_acknowledgment"
    | "generate_report"

export type UiSay =
    | "task"
    | "error"
    | "error_retry"
    | "api_req_started"
    | "api_req_finished"
    | "text"
    | "reasoning"
    | "qna_respond"
    | "completion_result"
    | "user_feedback"
    | "user_feedback_diff"
    | "api_req_retried"
    | "command"
    | "command_output"
    | "tool"
    | "shell_integration_warning"
    | "shell_integration_warning_with_suggestion"
    | "browser_action_launch"
    | "browser_action"
    | "browser_action_result"
    | "mcp_server_request_started"
    | "mcp_server_response"
    | "mcp_notification"
    | "use_mcp_server"
    | "diff_error"
    | "deleted_api_reqs"
    | "clineignore_error"
    | "command_permission_denied"
    | "checkpoint_created"
    | "load_mcp_documentation"
    | "generate_explanation"
    | "info" // Added for general informational messages like retry status
    | "task_progress"
    | "hook_status"
    | "hook_output_stream"
    | "subagent"
    | "use_subagents"
    | "subagent_usage"
    | "conditional_rules_applied"
    | "partial_tool_result"
    | "state_snapshot"

/**
 * Task UI phase classifications for frontend footer/input state.
 */
export type TaskUiPhase =
    | "idle"
    | "working"
    | "awaiting_input"
    | "awaiting_approval"
    | "awaiting_acknowledgment"
    | "awaiting_resume"
    | "awaiting_error_recovery"
    | "completed"
    | "cancelled"

/**
 * Action types available to user in task UI.
 */
export interface TaskUiAction {
    type:
        | "approve"
        | "reject"
        | "cancel"
        | "resume"
        | "retry"
        | "process_anyway"
        | "start_new_task"
        | "primary"
        | "secondary"
        | "utility"
    label: string
    enabled: boolean
}

/**
 * Unified task UI state derived from TaskSnapshot.
 * This is the single source of truth for footer buttons and input state.
 */
export interface TaskUiState {
    phase: TaskUiPhase
    inputEnabled: boolean
    cancelEnabled: boolean
    showFooter: boolean
    actions: TaskUiAction[]
    activeAsk?: UiAsk
    activeFunctionId?: string
    message?: string
    reason: string
}

/** Runtime phases projected without message-derived classification. */
export type TaskViewPhase =
    | "idle"
    | "initializing"
    | "waiting_for_task"
    | "streaming"
    | "awaiting_approval"
    | "executing"
    | "between_turns"
    | "resuming"
    | "cancelling"
    | "aborted"
    | "completed"
    | "paused"

/** Action identifiers supported by the causal task interaction protocol. */
export type TaskViewActionType =
    | "approve"
    | "reject"
    | "reply"
    | "resume"
    | "retry"
    | "process_anyway"
    | "start_new_task"
    | "acknowledge"
    | "stop"
    | "confirm_utility"
    | "continue_in_background"
    | "cancel"
    | "stop_away"

/** Payload required when dispatching one projected action. */
export type TaskViewPayloadPolicy = "none" | "draft" | "selection" | "draft_and_selection"

/** One footer action projected from runtime state. */
export interface TaskViewAction {
    type: TaskViewActionType
    label: string
    appearance: "primary" | "secondary" | "danger"
    enabled: boolean
    payloadPolicy: TaskViewPayloadPolicy
    dispatchTarget: "interaction" | "task"
    /** Stable command identity required by command-scoped task actions. */
    activityId?: string
}

/** Input capabilities projected for the current active interaction. */
export interface TaskInputViewState {
    enabled: boolean
    acceptsText: boolean
    acceptsImages: boolean
    acceptsFiles: boolean
    enterAction?: TaskViewActionType
    /**
     * Whether input sent now is queued and still delivered. Set by the task, so
     * a completion whose reply dialog is still opening takes input while a
     * finished task does not.
     */
    queueable?: boolean
}

/** Causal identity and presentation anchor for one active interaction. */
export interface ActiveInteractionView {
    taskId: string
    turnId: string
    interactionId: string
    kind: string
    status: "opening" | "awaiting" | "resolving"
    stateRevision: number
    taskAsk: UiAsk
    presentationKind: string
    askMessageTs: number
    /** Text from the verified ask anchor, retained while that row is outside the loaded Webview window. */
    presentationText?: string
    /** Backend registered the exact ask anchor in durable write order even if the Webview window has not loaded it yet. */
    anchorVerified?: boolean
    /**
     * The anchor exists only in the backend projection of a recovery dialog and
     * is never served as a chat row, so no page of the conversation contains it.
     */
    anchorSynthetic?: boolean
    /** Absolute backend deadline. The Webview only displays it and never settles it. */
    deadline?: { kind: "ask" | "command_approval" | "external_command"; deadlineAt: number }
}

/** Footer content owned exclusively by the backend task projection. */
export interface TaskFooterViewState {
    actions: TaskViewAction[]
}

/** Active context-compaction ownership projected by the backend Session. */
export interface TaskContextCompactionViewState {
    active: true
    operationId: string
}

/** The source Task and New Task interaction that opened a successor Task. */
export interface TaskHandoffSource {
    taskId: string
    /** The `dline_tid` of the approved new_task interaction in the source Task. */
    interactionId: string
}

/** Complete backend projection consumed by the Webview interaction host. */
export interface TaskViewState {
    taskId: string
    /** Ephemeral canonical Task opening; never stored in a runtime snapshot. */
    taskInstanceId?: string
    /** Set only on the opening a New Task handoff started; ephemeral like `taskInstanceId`. */
    handoffSource?: TaskHandoffSource
    phase: TaskViewPhase
    stateRevision: number
    activeInteraction?: ActiveInteractionView
    /** Committed task-local mode, not a user setting or a Webview-owned toggle. */
    away?: { source: "command" | "ask_timeout" }
    contextCompaction?: TaskContextCompactionViewState
    /** True only while terminal automatic-compaction recovery offers explicit history truncation. */
    forceTruncateAvailable?: boolean
    input: TaskInputViewState
    footer: TaskFooterViewState
}

export interface UiSayTool {
    todoApproval?: "manual" | "automatic"
    filesystemOperation?: import("./filesystem-operation").FilesystemOperationPresentation
    preview?: import("./preview").PreviewMessage
    tool:
        | "editedExistingFile"
        | "newFileCreated"
        | "fileDeleted"
        | "readFile"
        | "listFilesTopLevel"
        | "listFilesRecursive"
        | "listCodeDefinitionNames"
        | "searchFiles"
        | "webFetch"
        | "webSearch"
        | "codeExecution"
        | "summarizeTask"
        | "useSkill"
        | "loadCapability"
        | "findReferences"
        | "renameSymbol"
        | "replaceText"
        | "focusChainChanged"
        | "statusUpdate"
        | "actModeRespond"
        | "killCommand"
        | "generateImage"
        | "filesystemOperation"
        | "preview"
        /** A tool without a dedicated presentation; its approval shows a neutral card. */
        | "genericTool"
    path?: string
    /** Activity target associated with a command result presentation. */
    activityId?: string
    diff?: string
    content?: string | string[]
    /** Lifecycle for one conversation-compaction execution-unit card. */
    compactionStatus?: "preparing" | "waiting" | "receiving" | "running" | "retrying" | "failed" | "completed"
    /** Distinguishes an ordinary rolling Pass from a cumulative-summary refit. */
    compactionUnitKind?: "pass" | "summary_refit" | "failure"
    /** Stable zero-based index within the unit kind for one operation. */
    compactionUnitIndex?: number
    /** True only after this execution-unit card has been committed to durable message history. */
    compactionDurable?: boolean
    /**
     * Last conversation-journal entry the summary replaced.
     *
     * Written by the Task runtime, whose provider conversation lives in the
     * journal rather than in API history rows, so this watermark (not an API
     * row index) is what a Restore from the card rewinds to.
     */
    compactionJournalBoundary?: { readonly seq: number }
    /** Actionable compaction failure detail. */
    error?: string
    /** Content-free classification of the latest failed compaction attempt on this card. */
    compactionFailureKind?: CompactionFailureKind
    /** One-based retry attempt currently scheduled. */
    retryAttempt?: number
    /** Maximum automatic retry attempts. */
    maxRetryAttempts?: number
    /** Stable compaction operation owning this Pass card. */
    compactionOperationId?: string
    /** Zero-based immutable Pass index within the compaction operation. */
    compactionPassIndex?: number
    /** Immutable source-history identity used to resume an interrupted rolling compaction. */
    compactionSourceHistoryHash?: string
    /** Complete logical turns already represented by this card's cumulative summary. */
    compactionCoveredTurnCount?: number
    /** First source message the cumulative summary does not cover; stable when a turn was split across Passes. */
    compactionCoveredMessageIndex?: number
    /** Number of accepted rolling Passes represented by the resumable checkpoint. */
    compactionResumePassIndex?: number
    /** Carry ceiling calibrated for the next Pass, retained across task reopen. */
    compactionSummaryCarryLimitTokens?: number
    /** Zero-based Provider attempt index currently owning this card update. */
    compactionAttemptIndex?: number
    /** Request-scoped authorization attempt identity for stale-event rejection. */
    compactionAttemptId?: string
    /** Checkpoint immediately before this accepted Pass. */
    compactionPrePassCheckpointId?: string
    /** Checkpoint head immediately after this accepted Pass. */
    compactionPostPassCheckpointId?: string
    /** CAS head identity required when restoring the pre-Pass checkpoint. */
    compactionExpectedHeadCheckpointId?: string
    /** CAS chain revision required when restoring the pre-Pass checkpoint. */
    compactionExpectedChainRevision?: number
    /** Branch identity for diagnostics and stale-card rejection. */
    compactionBranchId?: string
    webSearch?: WebSearchPresentationV1
    webFetch?: WebFetchPresentationV1
    imageGeneration?: ImageGenerationPresentationV1
    /** Provider-hosted sandbox run: the code sent, what it printed, and how it ended. */
    codeExecution?: CodeExecutionPresentationV1
    regex?: string
    filePattern?: string
    operationIsLocatedInWorkspace?: boolean
    /** Starting line numbers in the original file where each SEARCH block matched */
    startLineNumbers?: number[]
    /** Inclusive line range actually returned by read_file (for UI summaries). */
    readLineStart?: number
    readLineEnd?: number
    /** Error message when diff construction fails (e.g. SEARCH block not matched) */
    diffError?: string
    /** Per-block error messages, same index as startLineNumbers for multi-block diffs. */
    blockErrors?: (string | undefined)[]
    /** Structured match entries for rename / replace_text tools. */
    matches?: Array<{
        file: string
        line: number
        column: number
        originalText: string
        newText: string
        diff: string
    }>
    /** Structured reference entries for find_references tool. */
    references?: Array<{
        file: string
        line: number
        character: number
        context: string
    }>
    /** Symbol name for find_references tool. */
    symbolName?: string
    /** File count for batch tools. */
    files?: number
    /** Change/reference count for batch tools. */
    count?: number
    /** True when the backend capped the result set, so count is a lower bound. */
    truncated?: boolean
    /** Whether the operation is a dry-run preview. */
    dryRun?: boolean
    /** Structured payload for load_mcp/load_skill/load_workflow rendering. */
    loadCapability?: LoadCapabilityPayload
}

export interface UiSayHook {
    hookName: string // Name of the hook (e.g., "PreToolUse", "PostToolUse")
    toolName?: string // Tool name if applicable (for PreToolUse/PostToolUse)
    status: "running" | "completed" | "failed" | "cancelled" // Execution status
    exitCode?: number // Exit code when completed
    hasJsonResponse?: boolean // Whether a JSON response was parsed
    // Pending tool information (only present during PreToolUse "running" status)
    pendingToolInfo?: {
        tool: string // Tool name (e.g., "write_to_file", "execute_command")
        path?: string // File path for file operations
        command?: string // Command for execute_command
        content?: string // Content preview (first 200 chars)
        diff?: string // Diff preview (first 200 chars)
        regex?: string // Regex pattern for search_files
        url?: string // URL for web_fetch or browser_action
        mcpTool?: string // MCP tool name
        mcpServer?: string // MCP server name
        resourceUri?: string // MCP resource URI
    }
    // Structured error information (only present when status is "failed")
    error?: {
        type: "timeout" | "validation" | "execution" | "cancellation" // Type of error
        message: string // User-friendly error message
        details?: string // Technical details for expansion
        scriptPath?: string // Path to the hook script
    }
}

export type HookOutputStreamMeta = {
    /** Which hook configuration the script originated from (global vs workspace). */
    source: "global" | "workspace"
    /** Full path to the hook script that emitted the output. */
    scriptPath: string
}

// must keep in sync with system prompt
export const browserActions = ["launch", "click", "type", "scroll_down", "scroll_up", "close"] as const
export type BrowserAction = (typeof browserActions)[number]

export interface UiSayBrowserAction {
    action: BrowserAction
    coordinate?: string
    text?: string
}

export interface UiSayGenerateExplanation {
    title: string
    fromRef: string
    toRef: string
    status: "generating" | "complete" | "error"
    error?: string
}

export type SubagentExecutionStatus = "pending" | "running" | "completed" | "failed" | "timeout" | "cancelled"

export type SubagentInjectionState = "pending" | "injected" | "consumed"

export interface SubagentStatusItem {
    index: number
    prompt: string
    status: SubagentExecutionStatus
    toolCalls: number
    inputTokens: number
    outputTokens: number
    cacheWriteTokens?: number
    cacheReadTokens?: number
    cacheHitRate?: number
    totalCost: number
    currency: string
    contextTokens: number
    contextWindow: number
    contextUsagePercentage: number
    jobId?: string
    subagentName?: string
    /**
     * Profile this item was resolved to, when one applies.
     *
     * Shown so a batch that mixes Profiles is readable per item, and recorded
     * on the retry recipe so a replay reproduces the same binding.
     */
    profileName?: string
    task?: string
    context?: string
    background?: boolean
    backgroundHandoffAvailable?: boolean
    timeoutSeconds?: number
    startedAt?: number
    finishedAt?: number
    injectionState?: SubagentInjectionState
    latestToolCall?: string
    result?: string
    error?: string
}

export interface UiSaySubagentStatus {
    kind?: "single" | "batch"
    status: SubagentExecutionStatus
    total: number
    completed: number
    successes: number
    failures: number
    toolCalls: number
    inputTokens: number
    outputTokens: number
    contextWindow: number
    maxContextTokens: number
    maxContextUsagePercentage: number
    items: SubagentStatusItem[]
    jobId?: string
    batchJobId?: string
    background?: boolean
    timeoutSeconds?: number
    injectionState?: SubagentInjectionState
}

export type BrowserActionResult = {
    screenshot?: string
    logs?: string
    currentUrl?: string
    currentMousePosition?: string
}

export interface UiSayMcpServerResponse {
    type: "mcp_server_response"
    requestTs: number
    responses: string[]
    /** Absent on legacy rows; response prose is not a failure status. */
    isError?: boolean
}

export interface UiAskUseMcpServer {
    serverName: string
    type: "use_mcp_tool" | "access_mcp_resource"
    toolName?: string
    arguments?: string
    uri?: string
}

export interface UiAskUseSubagents {
    prompts: string[]
    /**
     * Per-item approval detail for a batch.
     *
     * A batch exists to run differently configured work at once, so the user
     * approving it has to see which agent and Profile each item resolved to.
     * A single batch-level name would hide exactly the distinction being
     * approved, including whichever items bound a different Profile.
     */
    items?: Array<{
        /**
         * Position of this item in the original request.
         *
         * Planning compacts the runnable array, so an array offset no longer
         * identifies the requested item. The card orders runnable and rejected
         * rows against each other, and only the original position keeps those
         * two sets comparable.
         */
        index?: number
        task: string
        context: string
        subagentName?: string
        /** Profile bound to this item, when one was resolved. */
        profileName?: string
        jobId?: string
        /** Deadline seconds resolved for this item, after inheriting the batch option. */
        timeoutSeconds?: number
    }>
    /**
     * Requested items that failed planning and will not run.
     *
     * A mixed batch is approved as a whole, so the user has to see that it is
     * narrower than the model asked for; dropping these silently would present
     * a partial batch as the complete request.
     */
    rejected?: Array<{
        index: number
        error: string
    }>
    kind?: "single" | "batch"
    subagentName?: string
    task?: string
    context?: string
    /** @deprecated Use context. */
    content?: string
    background?: boolean
    timeoutSeconds?: number
    error?: string
    message?: string
    /**
     * Activity identity of the run this row represents, once one exists.
     *
     * This row is emitted before the run starts, so it carries no live figures of
     * its own. Carrying the job id lets the renderer read metrics, controls, and
     * status from the owning activity instead of showing a frozen zero snapshot
     * when the row outlives its brief pre-start window.
     */
    jobId?: string
}

export interface UiMakePlanResponse {
    response: string
}

export interface UiQnaResponse {
    response: string
}

export interface UiAskQuestion {
    question: string
    options?: string[]
    selected?: string
}

/** Presentation of a pending `new_task` handoff: the successor's task and the context it starts with. */
export interface UiAskNewTask {
    task: string
    context: string
}

export interface UiAskSpawnTask {
    task: string
    mode: Mode
    context?: string
    approved?: SpawnSelection
}

export interface UiApiReqInfo {
    request?: string
    /** Canonical context occupancy after provider usage normalization. */
    contextTokens?: number
    /** Absolute request-pressure estimate captured before Provider admission. */
    estimatedContextTokens?: number
    /** UTF-8 request bytes after binary media payloads are removed. */
    estimatedTextBytes?: number
    /** Independently estimated image/document/audio/video tokens. */
    estimatedMediaTokens?: number
    providerId?: string
    modelId?: string
    apiFormat?: number
    /** Distinguishes reliable Provider usage from a request-pressure estimate. */
    contextTokensSource?: "provider" | "estimate"
    /**
     * Input (fresh + cache write + cache read) of the attempt that produced the
     * turn. `tokensIn` and the cache fields sum every retried attempt for billing.
     */
    contextInputTokens?: number
    tokensIn?: number
    tokensOut?: number
    cacheWrites?: number
    cacheReads?: number
    cost?: number
    cacheHitRate?: number // Cache hit rate as percentage (0-100)
    currency?: string // Billing currency code
    inputPrice?: number // Price per 1M input tokens
    outputPrice?: number // Price per 1M output tokens
    cancelReason?: UiApiReqCancelReason
    streamingFailedMessage?: string
    retryStatus?: {
        attempt: number
        maxAttempts: number
        delaySec: number
        errorSnippet?: string
    }
}

export interface UiSubagentUsageInfo {
    source: "subagents"
    tokensIn: number
    tokensOut: number
    cacheWrites: number
    cacheReads: number
    cost: number
    currency?: string
}

/**
 * Why a recorded request row did not settle as an ordinary answer.
 *
 * `generation_loop` is the runtime stopping a reply that kept repeating itself.
 * It is recorded separately from `user_cancelled` because the user did not stop
 * it, and the reason is what keeps an automatic stop from reading as a failure.
 */
export type UiApiReqCancelReason = "streaming_failed" | "user_cancelled" | "retries_exhausted" | "generation_loop"

export const COMPLETION_RESULT_CHANGES_FLAG = "HAS_CHANGES"
