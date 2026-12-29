import type { IgnoreController } from "@core/ignore/IgnoreController"
import type { StateManager } from "@core/storage/StateManager"
import type { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import type { CommandExecutor } from "@integrations/terminal/CommandExecutor"
import type { ITerminalManager } from "@integrations/terminal/types"
import type { BackgroundSubagentProvider } from "../background/BackgroundContextInjector"
import type { TaskEnvironmentHost } from "../composition/TaskSessionPorts"
import { captureContext, type RoundContext } from "../environment/RoundContext"
import { TaskEnvironmentProjection, type TaskEnvironmentProjectionOptions } from "../environment/TaskEnvironmentProjection"
import type { ComposeEnvironmentPort, RoundEnvironment } from "../executors/compose/ProductionComposeAdapter"
import type { FocusChainInstructionPort } from "../focus-chain"
import type { TaskState } from "../kernel"
import type { MessageStateHandler } from "../message-state"
import type { TaskStateManager } from "../TaskStateManager"
import type { DefaultToolHandlerState } from "../tools/state/ToolHandlerState"
import type { TaskServices } from "../tools/types/TaskConfig"
import type { TaskApiHandlerOwner } from "./TaskApiHandlerOwner"
import type { TaskCommandDirectory } from "./TaskCommandDirectory"

export interface TaskEnvironmentOwnerOptions {
    readonly taskId: string
    readonly cwd: string
    readonly directory?: TaskCommandDirectory
    readonly host: TaskEnvironmentHost
    readonly stateManager: StateManager
    readonly settings: TaskStateManager
    readonly api: TaskApiHandlerOwner
    readonly messages: MessageStateHandler
    readonly toolState: DefaultToolHandlerState
    readonly services: Pick<TaskServices, "fileContextTracker" | "taskFileTracker">
    readonly ignoreController: IgnoreController
    readonly workspaceManager?: WorkspaceRootManager
    readonly terminals: ITerminalManager
    readonly commands: CommandExecutor
    readonly subagents: BackgroundSubagentProvider
    readonly readState: () => Readonly<TaskState>
    readonly focusChain?: FocusChainInstructionPort
    readonly getPromptSettings: TaskEnvironmentProjectionOptions["getPromptSettings"]
    readonly beforeRequest?: () => Promise<void>
}

/**
 * Task-scoped owner of the environment block appended to every composed round.
 *
 * Each draft captures its own directory, baseline and event receipts.
 */
export class TaskEnvironmentOwner implements ComposeEnvironmentPort {
    private readonly projection: TaskEnvironmentProjection

    constructor(private readonly options: TaskEnvironmentOwnerOptions) {
        this.projection = new TaskEnvironmentProjection({
            identity: { taskId: options.taskId, cwd: options.cwd },
            host: options.host,
            getPromptSettings: options.getPromptSettings,
            workspace: {
                stateManager: options.stateManager,
                manager: options.workspaceManager,
                ignoreController: options.ignoreController,
            },
            runtime: {
                getApi: () => options.api.current(),
                getMode: () => options.settings.mode,
                getPhase: () => options.readState().flow.phase,
            },
            conversation: { messages: options.messages, taskState: options.toolState, focusChain: options.focusChain },
            execution: { terminals: options.terminals, tools: options.subagents, commands: options.commands },
            tracking: { files: options.services.fileContextTracker, taskFiles: options.services.taskFileTracker },
        })
    }

    async render(input: { readonly signal: AbortSignal; readonly turnId?: string }): Promise<RoundEnvironment> {
        if (input.signal.aborted) throw input.signal.reason
        await this.options.beforeRequest?.()
        const directory = this.options.directory
        const workingDirectory = directory?.override
        const snapshot = await this.projection.build(true, undefined, {
            requestId: input.turnId,
            location: directory?.location,
            contextLocation: directory?.contextLocation,
        })
        input.signal.throwIfAborted()
        return { ...snapshot, workingDirectory }
    }

    reset() {
        this.options.directory?.refreshContext()
        this.projection.reset()
    }

    /**
     * The blocks the next round would carry, without consuming anything they report.
     *
     * A compaction measures the request it is condensing toward; that request
     * has not been sent, so the snapshots it describes must still be new to it.
     */
    async preview(input: { readonly signal: AbortSignal }): Promise<RoundContext | undefined> {
        if (input.signal.aborted) throw input.signal.reason
        const snapshot = await this.projection.build(true, undefined, {
            preview: true,
            location: this.options.directory?.location,
            contextLocation: this.options.directory?.contextLocation,
        })
        if (input.signal.aborted) throw input.signal.reason
        return captureContext(snapshot)
    }
}
