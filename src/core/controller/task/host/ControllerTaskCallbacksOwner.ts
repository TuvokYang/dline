import { randomUUID } from "node:crypto"
import type { Controller } from "@core/controller"
import { executeHook } from "@core/hooks/hook-executor"
import { getHookModelContext } from "@core/hooks/hook-model-context"
import { getHooksEnabledSafe } from "@core/hooks/hooks-utils"
import { formatResponse } from "@core/prompts/responses"
import type { StateManager } from "@core/storage/StateManager"
import { type FocusChainInstructionPort, FocusChainManager } from "@core/task/focus-chain"
import type { InteractionKind } from "@core/task/interaction/Interaction"
import type { MessageStateHandler } from "@core/task/message-state"
import type { PresentationIdSequence } from "@core/task/session/PresentationIdSequence"
import type { TaskApiHandlerOwner } from "@core/task/session/TaskApiHandlerOwner"
import type { TaskInteractionOwner } from "@core/task/session/TaskInteractionOwner"
import type { ChecklistChange } from "@core/task/telemetry/ChecklistDiff"
import type { DefaultToolHandlerState } from "@core/task/tools/state/ToolHandlerState"
import type { TaskCallbacks } from "@core/task/tools/types/TaskConfig"
import type { BegunCheckpointRow, CheckpointRowFields, HeldCheckpointRow } from "@integrations/checkpoints"
import type { ICheckpointManager } from "@integrations/checkpoints/types"
import type { CommandExecutor } from "@integrations/terminal/CommandExecutor"
import { BrowserSession } from "@services/browser/BrowserSession"
import { writeCommandRowFacts } from "@shared/commandRow"
import type { UiAsk, UiMessage, UiSay } from "@shared/ExtensionMessage"
import { type SubmittedInputRow, submittedRowFields } from "@shared/input-semantics/submitted-input"
import type { ClineContent } from "@shared/messages/content"
import { Logger } from "@shared/services/Logger"
import type { DlineDefaultTool } from "@shared/tools"
import type { ClineAskResponse } from "@shared/WebviewMessage"
import { sendPartialMessageEvent } from "../../ui/subscribeToPartialMessage"
import { liveMessage } from "../getResultInterval"

export interface ControllerTaskCallbacksOwnerOptions {
    readonly controller: Controller
    readonly taskId: string
    /** The opening these callbacks serve; rows they publish are attributed to it. */
    readonly taskInstanceId: string
    readonly stateManager: StateManager
    readonly messages: MessageStateHandler
    readonly interactions: TaskInteractionOwner
    /** The session's chat-row id sequence; every new row a tool shows draws its id from it. */
    readonly nextPresentationId: PresentationIdSequence
    readonly api: TaskApiHandlerOwner
    readonly toolState: DefaultToolHandlerState
    readonly canWrite: () => boolean
    readonly checklistAccess?: import("@core/task/focus-chain/ChecklistSession").ChecklistAccess
    readonly createBrowser: () => BrowserSession
    /**
     * Receive accepted checklist changes, so usage can count item-level TODO work.
     *
     * Optional: an execution surface that records no usage supplies none, and an
     * absent observer must remain distinguishable from one that saw no changes.
     */
    readonly observeChecklist?: (changes: readonly ChecklistChange[]) => void
}

function interactionKind(type: UiAsk | string): InteractionKind {
    switch (type) {
        case "tool":
            return "tool_approval"
        case "command":
        case "command_output":
            return "command_approval"
        case "browser_action_launch":
            return "browser_approval"
        case "use_mcp_server":
            return "mcp_approval"
        case "use_subagents":
            return "subagent_approval"
        case "spawn_task":
            return "spawn_task_approval"
        case "change_todo_list":
            return "change_todo_list"
        case "new_task":
            return "new_task"
        case "report_bug":
            return "report_bug"
        case "condense":
            return "condense"
        case "make_plan":
            return "make_plan"
        case "qna_respond":
            return "qna_response"
        case "generate_report":
            return "generate_report"
        case "status_acknowledgment":
            return "status_acknowledgment"
        case "api_req_failed":
            return "error_retry"
        case "mistake_limit_reached":
            return "mistake_limit"
        case "completion_result":
        case "resume_completed_task":
            return "completion"
        case "resume_task":
            return "resume"
        default:
            return "followup"
    }
}

function legacyResponse(actionId: string): ClineAskResponse {
    if (actionId === "approve" || actionId === "acknowledge" || actionId === "resume" || actionId === "retry") {
        return "yesButtonClicked"
    }
    if (actionId === "reject" || actionId === "stop") return "noButtonClicked"
    return "messageResponse"
}

/** Owns tool callback behavior without expanding the Task facade. */
export class ControllerTaskCallbacksOwner {
    readonly callbacks: TaskCallbacks
    readonly focusChainInstructions: FocusChainInstructionPort
    private commandExecutor?: CommandExecutor
    private checkpointManager?: ICheckpointManager
    private browser: BrowserSession
    private readonly focusChain: FocusChainManager

    constructor(private readonly options: ControllerTaskCallbacksOwnerOptions) {
        this.browser = options.createBrowser()
        this.focusChain = new FocusChainManager({
            taskId: options.taskId,
            taskState: options.toolState,
            getMode: () => options.controller.task?.owners.settings.mode ?? "plan",
            stateManager: options.stateManager,
            postStateToWebview: () => options.controller.postStateToWebview({ immediate: true }),
            say: (...args) => this.say(...args),
            focusChainSettings: options.stateManager.getGlobalSettingsKey("focusChainSettings"),
            canWrite: options.canWrite,
            checklistAccess: options.checklistAccess,
            requestsSinceProgress: () => {
                const rows = options.messages.clineMessages
                let lastProgress = rows.length - 1
                while (lastProgress >= 0 && rows[lastProgress].say !== "task_progress") lastProgress--
                return rows.slice(lastProgress + 1).filter((row) => row.say === "api_req_started").length
            },
            // The checklist is the only place item-level TODO work is visible, so
            // usage observes it here rather than re-parsing tool arguments.
            ...(options.observeChecklist === undefined ? {} : { observeChecklist: options.observeChecklist }),
            // Every committed checklist reaches the tab title through this one
            // notification, so a caller that replaces the plan cannot leave the
            // title describing the previous list.
            onChecklistChanged: () => void options.controller.syncPanelTitle(),
        })
        this.focusChainInstructions = {
            ready: () => this.focusChain.ready(),
            readPage: (...args) => this.focusChain.readPage(...args),
            setWorking: (working) => this.focusChain.setWorking(working),
            stopClock: () => this.focusChain.stopClock(),
            beginRequest: (requestId) => this.focusChain.beginRequest(requestId),
            project: (projectionOptions) => this.focusChain.projectInstructions(projectionOptions),
        }
        this.callbacks = {
            holdToolRow: async (row, existingTs) => {
                const ts = existingTs ?? options.nextPresentationId()
                const held = options.messages.holdClineMessage({
                    ts,
                    type: "say",
                    ask: undefined,
                    say: "tool",
                    text: JSON.stringify(row),
                })
                await this.publishRow(held, `running tool row ${ts}`)
                return ts
            },
            say: (...args) => this.say(...args),
            sayUserReply: (row) => this.sayUserReply(row),
            ask: (...args) => this.ask(...args),
            updateTodos: (plan, source, revision) => this.focusChain.updateTodos(plan, source, revision),
            saveCheckpoint: (completion, ts) => this.checkpointManager?.saveCheckpoint(completion, ts) ?? Promise.resolve(),
            beginWorkspaceMutation: () => this.checkpointManager?.beginWorkspaceMutation?.() ?? Promise.resolve(() => undefined),
            sayAndCreateMissingParamError: (tool, param, relPath, ts) => this.missingParameter(tool, param, relPath, ts),
            executeCommandTool: (command, timeout, executionOptions) =>
                this.requireCommandExecutor().execute(command, timeout, executionOptions),
            killCommandTool: (functionId) => this.requireCommandExecutor().cancelCommandByFunctionId(functionId),
            cancelRunningCommandTool: () => this.requireCommandExecutor().cancelBackgroundCommand(),
            doesLatestTaskCompletionHaveNewChanges: (completionMessageTs) =>
                this.checkpointManager?.doesLatestTaskCompletionHaveNewChanges(completionMessageTs) ?? Promise.resolve(false),
            updateFCListFromToolResponse: (progress, source) => this.focusChain.updateFCListFromToolResponse(progress, source),
            ...(options.observeChecklist === undefined ? {} : { observeChecklist: options.observeChecklist }),
            postStateToWebview: () => options.controller.postStateToWebview(),
            reinitExistingTaskFromId: (taskId) => options.controller.reinitExistingTaskFromId(taskId),
            cancelTask: () => this.requestCancellation(),
            updateTaskHistory: (update) => options.controller.updateTaskHistory(update as never),
            applyLatestBrowserSettings: () => this.applyLatestBrowserSettings(),
            switchToActMode: () => options.controller.togglePlanActMode("act"),
            setActiveHookExecution: async (execution) => {
                options.toolState.activeHookExecution = execution
                await options.controller.postStateToWebview()
            },
            clearActiveHookExecution: async () => {
                options.toolState.activeHookExecution = undefined
                await options.controller.postStateToWebview()
            },
            getActiveHookExecution: async () => options.toolState.activeHookExecution,
            runUserPromptSubmitHook: (content, context) => this.runUserPromptSubmitHook(content, context),
            updateClineMessage: (index, updates) => this.updateClineMessage(index, updates),
        }
    }

    /**
     * Cancel the task on behalf of work that runs inside it.
     *
     * Every caller of this callback (a PreToolUse hook, a PreCompact hook) runs
     * inside a halt participant, and the halt drains that participant's in-flight
     * work before the cancel settles. Awaiting the settled cancel would make the
     * caller wait for itself until the halt deadline expires. The runtime event
     * loop admits the cancel synchronously when it is requested, so every event the
     * caller produces after this returns is reduced behind the halt.
     */
    private requestCancellation(): Promise<void> {
        void this.options.controller.cancelTask().catch((error: unknown) => {
            Logger.error(`[Task ${this.options.taskId}] In-task cancellation failed:`, error)
        })
        return Promise.resolve()
    }

    /**
     * Patch a row a tool already showed, and show the patch.
     *
     * Persisting is not publishing: a follow-up answer marks its option as picked
     * on a row that is already on screen, and a patch that only reached storage
     * left the option unpressed until an unrelated reload. Delivery is not awaited
     * as a failure, because the change is already durable.
     */
    private async updateClineMessage(index: number, updates: Partial<UiMessage>): Promise<void> {
        const targetTs = this.options.messages.clineMessages[index]?.ts
        await this.options.messages.updateClineMessage(index, updates)
        const currentMessages = this.options.messages.clineMessages
        const indexedRow = currentMessages[index]
        const row =
            targetTs === undefined
                ? indexedRow
                : indexedRow?.ts === targetTs
                  ? indexedRow
                  : currentMessages.find((message) => message.ts === targetTs)
        if (!row) return
        await this.publishRow(row, `patched row ${index}`)
    }

    /** Deliver one in-memory row to the active surface without making delivery its durability boundary. */
    private async publishRow(row: UiMessage, description: string): Promise<void> {
        const opening = { taskId: this.options.taskId, taskInstanceId: this.options.taskInstanceId }
        const { controller } = this.options
        await sendPartialMessageEvent(controller, liveMessage(controller, opening, row), opening).catch((error: unknown) => {
            Logger.warn(
                `[Task ${this.options.taskId}] Could not publish ${description}: ${error instanceof Error ? error.message : String(error)}`,
            )
        })
    }

    /**
     * Store one partial row, then publish the row as it was stored.
     *
     * The store refuses a partial over a row that already settled and answers
     * with the settled row. Publishing the caller's own copy instead would put a
     * partial frame of a settled row on the stream after its final one.
     */
    private async publishStoredPartial(row: UiMessage, description: string): Promise<void> {
        const stored = (await this.options.messages.upsertClineMessageInMemory(row)) ?? row
        await this.publishRow(stored, description)
    }

    get browserSession(): BrowserSession {
        return this.browser
    }

    bindCommandExecutor(commandExecutor: CommandExecutor): void {
        this.commandExecutor = commandExecutor
    }

    bindCheckpointManager(checkpointManager: ICheckpointManager | undefined): void {
        this.checkpointManager = checkpointManager
    }

    async initialize(): Promise<void> {
        await this.focusChain.setupFocusChainFileWatcher()
        // A checklist loaded from disk changes the title's progress suffix.
        void this.options.controller.syncPanelTitle()
    }

    async dispose(): Promise<void> {
        await this.focusChain.dispose()
        await this.browser.dispose()
    }

    private async say(
        type: UiSay,
        text?: string,
        images?: string[],
        files?: string[],
        partial?: boolean,
        existingTs?: number,
        commandTs?: number,
        commandFacts?: { commandLine: string; workingDirectory?: string },
    ): Promise<number> {
        // A new row takes the next id of the session's sequence. A wall-clock id
        // can equal the id another owner just gave its row in the same
        // millisecond, and would then be taken for that row and overwrite it.
        const ts = existingTs ?? this.options.nextPresentationId()
        // commandTs is how a command_output row finds the command it belongs to;
        // dropping it here leaves the output orphaned and never rendered.
        const message: UiMessage = { ts, type: "say", say: type, text, images, files, partial, commandTs }
        // A command row is stored as its own facts. `text` keeps the command line
        // so a reader that predates the fields still shows what will run.
        if (type === "command") {
            Object.assign(
                message,
                writeCommandRowFacts({
                    command: commandFacts?.commandLine ?? text ?? "",
                    workingDirectory: commandFacts?.workingDirectory,
                    output: "",
                    requestsApproval: false,
                }),
            )
        }
        // The command executor moves a row from pending to running by finding it
        // pending, and the row only offers Cancel while it is pending or running.
        if (type === "command" && !partial) message.commandStatus = this.commandStatusAt(ts)
        if (partial) {
            await this.publishStoredPartial(message, `partial ${type} row ${ts}`)
        } else if (
            existingTs !== undefined &&
            this.options.messages.clineMessages.some((candidate) => candidate.ts === existingTs)
        ) {
            await this.options.messages.finalizeClineMessage(message)
            await this.publishRow(message, `finalized ${type} row ${ts}`)
        } else {
            await this.addRow(message, `added ${type} row ${ts}`)
        }
        return ts
    }

    /**
     * Register one `checkpoint_created` row in presentation order.
     *
     * The id is drawn and the row enters the store's write queue in one
     * synchronous step, so no row written later can sort ahead of it. Delivery
     * to the view follows the durable write and is not awaited as a failure.
     */
    beginCheckpointRow(fields: CheckpointRowFields): BegunCheckpointRow {
        return this.registerCheckpointRow({
            ts: this.options.nextPresentationId(),
            type: "say",
            say: "checkpoint_created",
            ...fields,
        })
    }

    /**
     * Show a `checkpoint_created` row in presentation order before its restore
     * point exists.
     *
     * The id is drawn now, so rows the round streams meanwhile sort after it. The
     * held row is partial and lives only in memory: the view shows it without
     * restore controls, and a crash leaves nothing behind to recover.
     */
    holdCheckpointRow(fields: CheckpointRowFields): HeldCheckpointRow {
        const ts = this.options.nextPresentationId()
        const held = this.options.messages.holdClineMessage({ ts, type: "say", say: "checkpoint_created", ...fields })
        void this.publishRow(held, `held checkpoint row ${ts}`)
        return {
            ts,
            fill: (filled) => this.registerCheckpointRow({ ...held, ...filled, partial: false }),
            withdraw: () => {
                // The view keeps a row it was sent until its window is refreshed.
                if (this.options.messages.removeTransientClineMessage(ts)) void this.options.controller.postStateToWebview()
            },
        }
    }

    /** The row enters the store's write queue before this returns; delivery to the view follows the durable write. */
    private registerCheckpointRow(row: UiMessage): BegunCheckpointRow {
        const registered = this.options.messages.beginDurableClineMessage(row)
        return {
            ts: row.ts,
            persistence: registered.persistence.then((stored) => {
                void this.publishRow(stored, `checkpoint row ${row.ts}`)
                return stored
            }),
        }
    }

    /** A user's reply row, carrying the facts of what they submitted. */
    private async sayUserReply(row: SubmittedInputRow): Promise<void> {
        const ts = this.options.nextPresentationId()
        await this.addRow(
            {
                ts,
                type: "say",
                say: "user_feedback",
                ...submittedRowFields(row),
            },
            `added user_feedback row ${ts}`,
        )
    }

    private async addRow(message: UiMessage, label: string): Promise<void> {
        // The view refetches its window by index, so a complete row inserted
        // behind one it already received can be skipped; dev pushed every new row.
        // The push is not awaited: the caller (an approved write saving its file,
        // for one) must not wait on the view, and a busy view delayed it by seconds.
        await this.options.messages.addToClineMessages(message)
        void this.publishRow(message, label)
    }

    /** A command row keeps the status its execution already reached; a new one waits to run. */
    private commandStatusAt(ts: number): UiMessage["commandStatus"] {
        return this.options.messages.clineMessages.find((candidate) => candidate.ts === ts)?.commandStatus ?? "pending"
    }

    private async ask(
        type: UiAsk,
        text?: string,
        partial?: boolean,
        options?: { existingTs?: number; onTsCreated?: (ts: number) => void },
    ): Promise<{ response: ClineAskResponse; text?: string; images?: string[]; files?: string[] }> {
        const ts = options?.existingTs ?? this.options.nextPresentationId()
        options?.onTsCreated?.(ts)
        if (partial === true) {
            const message: UiMessage = { ts, type: "ask", ask: type, text, partial: true }
            await this.publishStoredPartial(message, `partial ${type} row ${ts}`)
            // Partial handlers deliberately ignore this promise. Rejecting keeps the
            // preview presentation-only instead of manufacturing a host interaction
            // that would execute beside the canonical final tool call.
            throw new Error("Current ask promise was ignored")
        }
        const interactionId = `host:${randomUUID()}`
        const outcome = await this.options.interactions.open({
            turnId: `turn:${interactionId}`,
            interactionId,
            kind: interactionKind(type),
            presentation: text ?? "",
            existingTs: ts,
        })
        return {
            response: legacyResponse(outcome.actionId),
            text: outcome.draft?.text,
            images: outcome.draft?.images,
            files: outcome.draft?.files,
        }
    }

    private async missingParameter(_toolName: DlineDefaultTool, paramName: string, relPath?: string, existingTs?: number) {
        await this.settleRejectedCommandPreview(existingTs)
        const message = `${formatResponse.missingToolParameterError(paramName)}${relPath ? `\nPath: ${relPath}` : ""}`
        return formatResponse.toolError(message)
    }

    /**
     * Close the command preview a rejected call already streamed.
     *
     * A handler publishes its command row while the call is still streaming and
     * then rejects the call when a required parameter never arrives. That row is
     * the user's only evidence of the attempt, so leaving it partial keeps it
     * drawn as a command that is still working — and, now that the chat folds
     * finished work, as the one row that never joins its block. The command never
     * ran, so the honest terminal state is the failure the model is told about.
     */
    private async settleRejectedCommandPreview(ts: number | undefined): Promise<void> {
        if (ts === undefined) return
        const rejected = this.options.messages.clineMessages.find((candidate) => candidate.ts === ts)
        // Only a still-streaming command row is evidence of a call that never ran.
        // A row that already reached a terminal state keeps the state it reached.
        if (rejected?.say !== "command" || rejected.partial !== true) return
        const settled = await this.options.messages.finalizeClineMessage({
            ...rejected,
            partial: false,
            commandStatus: "failed",
        })
        await this.publishRow(settled, `settled rejected command row ${ts}`)
    }

    private async applyLatestBrowserSettings(): Promise<BrowserSession> {
        await this.browser.dispose()
        this.browser = this.options.createBrowser()
        return this.browser
    }

    private async runUserPromptSubmitHook(content: ClineContent[], _context: "initial_task" | "resume" | "feedback") {
        const prompt = content
            .filter((item): item is Extract<ClineContent, { type: "text" }> => item.type === "text")
            .map((item) => item.text)
            .join("\n")
        return executeHook({
            hookName: "UserPromptSubmit",
            hookInput: { userPromptSubmit: { prompt, attachments: [] } },
            isCancellable: true,
            say: (...args) => this.say(...args),
            setActiveHookExecution: this.callbacks.setActiveHookExecution,
            clearActiveHookExecution: this.callbacks.clearActiveHookExecution,
            messageStateHandler: this.options.messages,
            taskId: this.options.taskId,
            hooksEnabled: getHooksEnabledSafe(this.options.stateManager.getGlobalSettingsKey("hooksEnabled")),
            model: getHookModelContext(this.options.api.current(), this.options.stateManager, this.options.taskId),
        })
    }

    private requireCommandExecutor(): CommandExecutor {
        if (!this.commandExecutor) throw new Error("Task command executor is not bound")
        return this.commandExecutor
    }
}
