import path from "node:path"
import { createIdentityFactory } from "@core/api/transform/block-identity"
import type { ToolUse } from "@core/assistant-message"
import type { StateManager } from "@core/storage/StateManager"
import { isMultiRootEnabled } from "@core/workspace/multi-root-utils"
import type { WorkspaceRootManager } from "@core/workspace/WorkspaceRootManager"
import { resolveMaxParallelSubagents } from "@shared/concurrency-limits"
import type { TaskCapabilityToggles } from "@shared/TaskCapabilityToggles"
import { DlineDefaultTool } from "@shared/tools"
import { resolveMcpServerAvailability } from "@/services/mcp/connection-error"
import type { TaskActivityStore } from "../activity/TaskActivityStore"
import type { BackgroundResultDeliveryPort } from "../background/BackgroundResultDeliveryPort"
import { approvalPolicySnapshotOf } from "../executors/policy/ProductionApprovalPolicyAdapter"
import type { PeerTaskSpawnPort, SpawnApproval } from "../executors/spawn/PeerTaskSpawnPort"
import { isAwayFeedbackTool } from "../executors/tool/production/AwayToolPolicy"
import type {
    ProductionToolConfigFactory,
    ProductionToolConfigFactoryInput,
} from "../executors/tool/production/DefaultProductionToolExecutionService"
import { materializeToolInvocation } from "../executors/tool/production/DefaultProductionToolExecutionService"
import type { ProductionToolHandlerRuntime } from "../executors/tool/production/ProductionToolHandlerRuntime"
import type { ToolAdmissionSnapshot } from "../executors/tool/ToolAdmissionRegistry"
import type { ToolApprovalFeedbackLedger } from "../executors/tool/ToolApprovalFeedbackLedger"
import type { ToolBlockStatePort } from "../executors/tool/ToolBlockStatePort"
import { TurnToolScheduler } from "../executors/tool/TurnToolScheduler"
import type { ExplicitInstructionConsumePort } from "../explicit-instructions/types"
import { ToolProgressOrder } from "../focus-chain/ToolProgressOrder"
import type { TaskState } from "../kernel"
import { LANE_FOREGROUND_TERMINAL } from "../kernel/turn/tool-lanes"
import type { MessageStateHandler } from "../message-state"
import { createRequestApiScope, type NativeToolCallsPredicate } from "../RequestApiScope"
import type { TaskPayloadStore } from "../stores"
import { decodeTaskPayload } from "../stores/payload/TaskPayloadCodec"
import type { ToolInvocationEnvelope } from "../stores/payload/TaskPayloadEnvelopes"
import type { TaskStateManager } from "../TaskStateManager"
import { resolveCommandTarget } from "../tools/handlers/command-workdirectory"
import type { DefaultToolHandlerState } from "../tools/state/ToolHandlerState"
import { SubagentFanoutBudget, usableSubagentLimit } from "../tools/subagent/SubagentFanoutBudget"
import { SubagentJobManager } from "../tools/subagent/SubagentJobManager"
import type { ToolDenial } from "../tools/ToolExecutionResult"
import { withdrawUnsettledCard } from "../tools/ToolExecutorCoordinator"
import type { TaskCallbacks, TaskConfig, TaskInteractionPorts, TaskServices } from "../tools/types/TaskConfig"
import { createUIHelpers } from "../tools/types/UIHelpers"
import type { TaskApiHandlerOwner } from "./TaskApiHandlerOwner"
import type { TaskCommandDirectory } from "./TaskCommandDirectory"

export interface TaskToolExecutionOwnerOptions {
    readonly taskId: string
    readonly taskIncarnationId: string
    readonly cwd: string
    /** The opening's confirmed directory; its selected worktree or root outranks the base cwd. */
    readonly directory?: TaskCommandDirectory
    readonly stateManager: StateManager
    readonly settings: TaskStateManager
    readonly messages: MessageStateHandler
    readonly payloads: TaskPayloadStore
    readonly activities: TaskActivityStore
    readonly backgroundResults: BackgroundResultDeliveryPort
    readonly api: TaskApiHandlerOwner
    readonly toolState: DefaultToolHandlerState
    readonly services: TaskServices
    readonly previews?: TaskConfig["previews"]
    readonly interactions: TaskInteractionPorts
    readonly callbacks: TaskCallbacks
    readonly readState: () => Readonly<TaskState>
    readonly readAwayActive?: () => boolean
    readonly readCapabilityToggles: () => TaskCapabilityToggles
    readonly getMcpServersForOwner?: TaskConfig["getMcpServersForOwner"]
    /** One-shot authority granted by the turn a block belongs to, if any. */
    readonly readTurnAuthority: (turnId: string | undefined) => ExplicitInstructionConsumePort | undefined
    readonly workspaceManager?: WorkspaceRootManager
    readonly peerTaskSpawner: PeerTaskSpawnPort
    readonly terminalExecutionMode: "vscodeTerminal" | "backgroundExec"
    readonly toolRuntime: ProductionToolHandlerRuntime
    readonly approvalFeedback: ToolApprovalFeedbackLedger
    /** The same predicate the prompt and provider request use, so a Web call runs where the model was told it would. */
    readonly usesNativeToolCalls: NativeToolCallsPredicate
}

/** Builds request-scoped handler configuration without depending on the legacy ToolExecutor. */
export class TaskToolExecutionOwner implements ProductionToolConfigFactory {
    private readonly identities = createIdentityFactory()
    private readonly blockState: ToolBlockStatePort
    /**
     * Task-scoped subagent concurrency allowance.
     *
     * Held by the owner rather than by one request-scoped config so nested and
     * successive fan-outs compete for the single user-configured limit instead
     * of receiving a fresh allowance per provider request.
     */
    private readonly subagentFanoutBudget: SubagentFanoutBudget
    /** Task-scoped background subagent jobs, kept alive across provider requests. */
    private readonly subagentJobManager = new SubagentJobManager()
    /**
     * Task-scoped WS-072 tool scheduler.
     *
     * Owned here, beside the subagent budget, so a `maxParallelToolCalls`
     * change reaches the turn that is currently queued instead of only the
     * next task.
     */
    readonly turnScheduler: TurnToolScheduler
    readonly progress: ToolProgressOrder

    /** The directory execution uses when an invocation did not bind one: the selected worktree or root. */
    private get defaultCwd(): string {
        return this.options.directory?.override ?? this.options.cwd
    }

    constructor(private readonly options: TaskToolExecutionOwnerOptions) {
        this.progress = new ToolProgressOrder(options.readState)
        this.turnScheduler = new TurnToolScheduler({
            readConfiguredLimit: () => this.options.stateManager.getGlobalSettingsKey("maxParallelToolCalls"),
            readTurn: () => this.options.readState().turn,
        })
        this.blockState = {
            wasRejected: (blockId) => this.blockPhase(blockId) === "rejected",
            isAwaitingApproval: (blockId) => this.blockPhase(blockId) === "awaiting_approval",
            hasAnyRejection: () => this.options.readState().turn.blocks.some((block) => block.phase === "rejected"),
        }
        this.subagentFanoutBudget = new SubagentFanoutBudget({
            limit: () =>
                usableSubagentLimit(
                    resolveMaxParallelSubagents(this.options.stateManager.getGlobalSettingsKey("maxParallelSubagents")),
                ),
        })
    }

    /** Re-run subagent admission after the configured limit changed. */
    notifySubagentConcurrencyLimitChanged(): void {
        this.subagentFanoutBudget.notifyLimitChanged()
    }

    /** Re-run tool admission for the active turn after the configured ceiling changed. */
    notifyToolConcurrencyLimitChanged(): void {
        this.turnScheduler.notifyLimitChanged()
    }

    /** Task-scoped background subagent jobs, exposed for environment projection. */
    getSubagentJobManager(): SubagentJobManager {
        return this.subagentJobManager
    }

    /** Rebind one persisted failed subagent activity to a fresh runner after reopen. */
    restoreSubagentActivityRetry(activityId: string): Promise<boolean> {
        const runtime = this.options.toolRuntime
        return runtime.restoreSubagentRetry(this.create({ coordinator: runtime.coordinator }), activityId)
    }

    /** Move a manually rejected tool's existing row into its handler-owned terminal presentation. */
    async presentDenial(invocationRef: string): Promise<void> {
        const { block, config } = await this.readInvocation(invocationRef)
        await this.options.toolRuntime.presentDenial(config, block)
    }

    /** Route one provider-owned incomplete block through its existing presentation handler. */
    presentPartial(block: ToolUse): Promise<void> {
        if (this.options.readAwayActive?.() && isAwayFeedbackTool(block.name)) return Promise.resolve()
        const runtime = this.options.toolRuntime
        return runtime.coordinator.presentPartial(block, createUIHelpers(this.create({ coordinator: runtime.coordinator })))
    }

    /** Withdraw a preview drawn before this call acquired its feedback-only disposition. */
    async settleAwayFeedback(block: ToolUse): Promise<void> {
        const row = this.options.messages.clineMessages.find((message) => message.ts === block.ts)
        if (!row?.partial) return
        await this.options.messages.removeMessagesByTs([row.ts])
        await this.options.callbacks?.postStateToWebview?.()
    }

    /** Withdraw a streaming preview card when a planned block never runs (skipped, cancelled, or halted). */
    async withdrawUnsettled(invocationRef: string): Promise<void> {
        const { block, config } = await this.readInvocation(invocationRef)
        await withdrawUnsettledCard(config, block)
    }

    /** The result a manually rejected tool reports to the model, in its handler's own words. */
    async describeDenial(invocationRef: string): Promise<ToolDenial> {
        const { block, config } = await this.readInvocation(invocationRef)
        return this.options.toolRuntime.describeDenial(config, block)
    }

    private async readInvocation(invocationRef: string) {
        const invocation = decodeTaskPayload<ToolInvocationEnvelope>(await this.options.payloads.read(invocationRef))
        if (invocation.kind !== "tool_invocation") throw new Error("InvalidToolInvocationPayload")
        // Presentation must use the frozen base without consuming execution-only approval feedback.
        const config = this.create({ coordinator: this.options.toolRuntime.coordinator })
        config.cwd = invocation.workingDirectory ?? config.cwd
        config.hasDirectorySelection = invocation.workingDirectory !== undefined
        return { block: materializeToolInvocation(invocation), config }
    }

    /**
     * Build one request-scoped handler configuration.
     *
     * Only the coordinator is required because every other value is owned by
     * the task, which lets retry and recovery paths reuse the same contract
     * without inventing a synthetic tool command.
     */
    create(
        input: Pick<ProductionToolConfigFactoryInput, "coordinator"> &
            Partial<Pick<ProductionToolConfigFactoryInput, "command" | "invocation">>,
    ): TaskConfig {
        const api = this.options.api.current()
        const mode = this.options.settings.mode
        const turnId = input.command?.turnId
        const blockId = input.invocation?.dlineTid
        const state = this.options.readState()
        const slot = state.turn.blocks.find((block) => block.blockId === blockId)
        const todoSource =
            slot && turnId && input.invocation
                ? {
                      turnId,
                      generation: state.generation,
                      blockId: slot.blockId,
                      attempt: slot.attempt,
                      index: slot.index,
                      tool: input.invocation.toolName,
                      functionId: input.invocation.functionId,
                  }
                : undefined
        const admissionOutcome = input.invocation && this.options.approvalFeedback.takeOutcome(input.invocation.dlineTid)
        const spawnRef = input.invocation?.toolName === DlineDefaultTool.SPAWN_TASK && input.command?.approvalSelectionRef
        const progress =
            turnId && blockId
                ? {
                      todoSource,
                      todoRevision:
                          input.invocation?.todoSelectionRequired && !admissionOutcome?.selection
                              ? undefined
                              : input.invocation?.todoRevision,
                      ...(input.invocation?.toolName === DlineDefaultTool.CHANGE_TODO_LIST
                          ? { prepareTodoUpdate: () => this.progress.prepareUpdate(turnId, blockId) }
                          : {}),
                      commitToolProgress: this.progress.bind(turnId, blockId),
                      ...(slot?.turnEnding ? { settlePrecedingProgress: () => this.progress.settleBefore(turnId, blockId) } : {}),
                  }
                : {}
        const requestScope = createRequestApiScope(
            api,
            mode,
            this.options.stateManager.getGlobalSettingsKey("customPrompt"),
            this.options.stateManager.getGlobalSettingsKey("clineWebToolsEnabled") === true,
            undefined,
            this.options.stateManager.getCanonicalSettingsKey("imageGenerationEnabled") === true,
            this.options.usesNativeToolCalls,
        )
        return {
            taskId: this.options.taskId,
            ulid: this.options.taskIncarnationId,
            cwd: input.invocation?.workingDirectory ?? this.defaultCwd,
            hasDirectorySelection: input.invocation?.workingDirectory !== undefined,
            mode,
            strictPlanModeEnabled: this.options.stateManager.getGlobalSettingsKey("strictPlanModeEnabled"),
            yoloModeToggled: this.options.stateManager.getGlobalSettingsKey("yoloModeToggled"),
            doubleCheckCompletionEnabled: this.options.stateManager.getGlobalSettingsKey("doubleCheckCompletionEnabled"),
            // A setting change while approval is pending must not move a parallel call onto a shared shell.
            vscodeTerminalExecutionMode:
                slot && input.invocation?.toolName === DlineDefaultTool.BASH
                    ? slot.lanes.includes(LANE_FOREGROUND_TERMINAL)
                        ? "vscodeTerminal"
                        : "backgroundExec"
                    : this.options.terminalExecutionMode,
            isSubagentExecution: false,
            webToolsEnabled: requestScope.webToolsEnabled,
            subagentsEnabled: this.options.stateManager.getGlobalSettingsKey("subagentsEnabled") === true,
            webSearchRoutingPlan: requestScope.webSearchRoutingPlan,
            workspaceManager: this.options.workspaceManager,
            isMultiRootEnabled: isMultiRootEnabled(this.options.stateManager),
            taskState: this.options.toolState,
            blockState: this.blockState,
            messageState: this.options.messages,
            api,
            services: this.options.services,
            previews: this.options.previews,
            autoApprovalSettings: this.options.stateManager.getGlobalSettingsKey("autoApprovalSettings"),
            browserSettings: this.options.stateManager.getGlobalSettingsKey("browserSettings"),
            focusChainSettings: this.options.stateManager.getGlobalSettingsKey("focusChainSettings"),
            capabilityToggles: this.options.readCapabilityToggles(),
            getMcpServersForOwner: this.options.getMcpServersForOwner,
            // An explicit-only tool may run only with the authority of the turn that
            // admitted the command; a restored retry carries no command and no turn,
            // so it is denied instead of inheriting someone else's authorization.
            explicitInstructions: this.options.readTurnAuthority(input.command?.turnId),
            interactions: this.options.interactions,
            ...(input.invocation ? { admissionOutcome } : {}),
            callbacks: this.options.callbacks,
            ...progress,
            coordinator: input.coordinator,
            identityFactory: this.identities,
            activityStore: this.options.activities,
            backgroundResults: this.options.backgroundResults,
            peerTaskSpawner: this.options.peerTaskSpawner,
            ...(spawnRef && {
                readSpawnApproval: async () => {
                    const approval = decodeTaskPayload<SpawnApproval>(await this.options.payloads.read(spawnRef))
                    if (approval.kind !== "spawn_approval" || approval.blockId !== blockId)
                        throw new Error("Invalid spawn approval")
                    return approval
                },
            }),
            subagentJobManager: this.subagentJobManager,
            subagentFanoutBudget: this.subagentFanoutBudget,
        }
    }

    async prepareAdmissionSnapshot(block: ToolUse, cwd?: string): Promise<ToolAdmissionSnapshot> {
        const snapshot = this.readAdmissionSnapshot(block, cwd)
        if (!snapshot.awayActive || block.name !== DlineDefaultTool.BASH || !block.params.command) return snapshot
        try {
            const target = await resolveCommandTarget({
                cwd: snapshot.cwd,
                command: block.params.command,
                workdirectory: block.params.workdirectory,
                workspaceManager: this.options.workspaceManager,
                isMultiRootEnabled: snapshot.isMultiRootEnabled,
            })
            if (!this.options.readAwayActive?.()) return this.readAdmissionSnapshot(block, cwd)
            return { ...snapshot, awayCommandScope: target.isWithinWorkspace ? "workspace" : "external" }
        } catch {
            // Invalid targets retain ordinary admission and the handler's existing error result.
            return { ...snapshot, awayCommandScope: undefined }
        }
    }

    readAdmissionSnapshot(block: ToolUse, cwd?: string): ToolAdmissionSnapshot {
        const workspaceRoots = this.options.workspaceManager?.getRoots()
        const isMcpCall = block.name === DlineDefaultTool.MCP_USE || block.name === DlineDefaultTool.MCP_ACCESS
        const mcpServerName = isMcpCall ? block.params.server_name : undefined
        const mcpServer = mcpServerName
            ? this.options.services.mcpHub.connections.find((connection) => connection.server.name === mcpServerName)?.server
            : undefined
        // Approval reads persisted policy, not live tool discovery: a disconnected or
        // authorization-failed server no longer has tools but keeps the user's grant.
        const mcpToolAutoApprove =
            block.name === DlineDefaultTool.MCP_USE && mcpServerName && block.params.tool_name
                ? this.options.services.mcpHub.isToolAutoApproved(mcpServerName, block.params.tool_name)
                : undefined
        const mcpServerUnavailable = mcpServerName ? resolveMcpServerAvailability(mcpServer) : undefined
        const policy = approvalPolicySnapshotOf(this.options.stateManager.getGlobalSettingsKey("autoApprovalSettings"), {
            yoloMode: this.options.stateManager.getGlobalSettingsKey("yoloModeToggled") === true,
            approveAll: this.options.stateManager.getGlobalSettingsKey("autoApproveAllToggled") === true,
        })
        return {
            taskId: this.options.taskId,
            ...(block.name === DlineDefaultTool.CHANGE_TODO_LIST
                ? { todoRevision: this.options.toolState.focusChainTiming?.revision ?? 0 }
                : {}),
            cwd: cwd ?? this.defaultCwd,
            terminalExecutionMode: this.options.stateManager.getGlobalStateKey("vscodeTerminalExecutionMode"),
            workspaceRoots: workspaceRoots?.length ? workspaceRoots.map((root) => root.path) : [this.options.cwd],
            workspaceRootEntries: workspaceRoots?.map((root) => ({
                name: root.name || path.basename(root.path),
                path: root.path,
            })),
            primaryWorkspaceRoot: this.options.workspaceManager?.getPrimaryRoot()?.path,
            isMultiRootEnabled: isMultiRootEnabled(this.options.stateManager),
            settings: policy.settings,
            blanket: policy.blanket ?? {},
            mcpToolAutoApprove,
            mcpServerUnavailable,
            awayActive: this.options.readAwayActive?.() === true,
        }
    }

    private blockPhase(blockId: string) {
        return this.options.readState().turn.blocks.find((block) => block.blockId === blockId)?.phase
    }
}
