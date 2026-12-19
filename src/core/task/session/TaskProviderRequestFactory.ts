import { randomUUID } from "node:crypto"
import type { ToolUse } from "@core/assistant-message"
import { prepareWhenIdle } from "@core/IdlePreparation"
import { readSystemPromptComposition } from "@core/prompts/generators/system-prompt-composition"
import { ToolPromptGenerator } from "@core/prompts/generators/ToolPromptGenerator"
import { getPrompt } from "@core/prompts/i18n"
import { resolveFrozenPromptRuntime } from "@core/prompts/system-prompt-cache/FrozenPromptRuntime"
import type { StateManager } from "@core/storage/StateManager"
import { DEFAULT_API_PROVIDER } from "@shared/api"
import type { ClineStorageMessage } from "@shared/messages/content"
import { ServerTool } from "@shared/proto/dline/models/metadata"
import { DlineDefaultTool } from "@shared/tools"
import { startPerfPhase } from "@/services/telemetry/instrumentation/duration-recorder"
import { PerfDomain } from "@/services/telemetry/instrumentation/perf-domains"
import { estimateDurableComposition } from "../ContextWindowIndicatorProjection"
import { describeDirectory } from "../environment/EnvironmentManager"
import type { ConversationViewEntry, JournalConversationView } from "../executors/provider/service/JournalConversationView"
import type { ProviderJournalMessageMaterializer } from "../executors/provider/service/ProviderJournalMessageMaterializer"
import type {
    PreparedProviderRequest,
    ProviderRequestFactory,
    ProviderRequestFrame,
    ProviderRequestFramePort,
    ProviderRequestScope,
} from "../executors/provider/service/ProviderRequest"
import type { ProductionToolHandlerRuntime } from "../executors/tool/production/ProductionToolHandlerRuntime"
import { planProviderTool } from "../executors/tool/production/ProductionToolPlanner"
import type { ToolAdmissionSnapshot } from "../executors/tool/ToolAdmissionRegistry"
import type { TaskTurnAuthority } from "../explicit-instructions/TurnAuthority"
import type { ExplicitInstructionDeclaration } from "../explicit-instructions/types"
import type { TaskState } from "../kernel"
import { materialPlanId } from "../kernel/round-material"
import { deriveNewTaskFeedbackContinuationFromConversation } from "../new-task/new-task-continuation"
import { admittedDeclarationsOf, locateRestoredNewTaskApproval } from "../new-task/restored-new-task-approval"
import type { TaskPromptContextOwner } from "../prompt/TaskPromptContextOwner"
import type { TaskPromptLifecycle } from "../prompt/TaskPromptLifecycle"
import { createRequestApiScope, type NativeToolCallsPredicate } from "../RequestApiScope"
import { deriveReportBugContinuationFromEntries } from "../report-bug/report-bug-continuation"
import type { TaskPayloadStore } from "../stores"
import type { ProviderDraftEnvelope } from "../stores/payload/TaskPayloadEnvelopes"
import type { TaskStateManager } from "../TaskStateManager"
import type { TaskApiHandlerOwner } from "./TaskApiHandlerOwner"
import type { TaskCommandDirectory } from "./TaskCommandDirectory"

type Prefix = Omit<ProviderRequestFrame, "api">
type PreviewRound = Parameters<NonNullable<ProviderRequestFramePort["bindPreview"]>>[1]

interface PrefixIdentity {
    readonly key: string
    readonly frozen: TaskPromptLifecycle["frozen"]
}

interface WarmPrefix extends PrefixIdentity {
    readonly prefix: Prefix
    readonly attempt: AbortSignal
    readonly generation: number
}

interface RequestFrameCandidate extends PrefixIdentity {
    readonly prefix: Prefix
    readonly round: PreviewRound
    readonly through: number
    readonly measuredCount: number
    readonly environment?: string
}

function matchesTail(candidate: RequestFrameCandidate, messages: ClineStorageMessage[]): boolean {
    if (messages.length !== candidate.measuredCount) return false
    if (candidate.environment === undefined) return true
    const tail = messages.at(-1)?.content
    return Array.isArray(tail) && tail.length === 1 && tail[0].type === "text" && tail[0].text === candidate.environment
}

export interface TaskProviderRequestFactoryOptions {
    readonly taskIncarnationId: string
    readonly generation: () => number
    readonly recheck: (frame: ProviderRequestFrame, messages: ClineStorageMessage[]) => void
    readonly taskId: string
    readonly stateManager: StateManager
    readonly settings: TaskStateManager
    readonly api: TaskApiHandlerOwner
    readonly promptContext: TaskPromptContextOwner
    readonly prompt: TaskPromptLifecycle
    readonly directory?: TaskCommandDirectory
    /** The task's conversation, held in memory and read through the draft's position. */
    readonly conversation: JournalConversationView
    /** Reads the one-shot authority the round's admitted inputs carry. */
    readonly messages: ProviderJournalMessageMaterializer
    readonly authority: TaskTurnAuthority
    readonly tools: ProductionToolHandlerRuntime
    readonly readAdmissionSnapshot: (block: ToolUse, cwd?: string) => ToolAdmissionSnapshot | Promise<ToolAdmissionSnapshot>
    /** The same predicate the prompt and tool execution use, so all three route Web tools alike. */
    readonly usesNativeToolCalls: NativeToolCallsPredicate
}

/** Freezes one provider request from task-scoped owners and durable journal content. */
export class TaskProviderRequestFactory implements ProviderRequestFactory, ProviderRequestFramePort {
    private frameCandidate: RequestFrameCandidate | undefined
    private readonly previews = new WeakMap<ProviderRequestFrame, PrefixIdentity>()
    private warm?: WarmPrefix

    constructor(private readonly options: TaskProviderRequestFactoryOptions) {}

    async prepare(draft: ProviderDraftEnvelope, signal: AbortSignal): Promise<PreparedProviderRequest> {
        // Spans split the round's preparation so a stalled event loop between the
        // guard and the request can be attributed to the rebuild, the frame, or the
        // conversation read rather than to the provider stream.
        const span = startPerfPhase(PerfDomain.TurnPrepare, "request_prepare", { taskId: this.options.taskId })
        try {
            return await this.prepareRequest(draft, signal)
        } finally {
            span.stop()
        }
    }

    private async prepareRequest(draft: ProviderDraftEnvelope, signal: AbortSignal): Promise<PreparedProviderRequest> {
        // A request serves the Profile as it is persisted now: the Catalog, its
        // secret, or the model's window may have changed since the handler was built.
        if (signal.aborted) throw signal.reason
        const preview = this.frameCandidate
        this.frameCandidate = undefined
        await this.rebuildApi()
        signal.throwIfAborted()
        const candidate = preview && this.matchesDraft(preview, draft) ? preview : undefined
        const frame = await this.requestFrame(signal, candidate)
        const [messages, entries] = await Promise.all([this.conversationOf(draft), this.conversationEntriesOf(draft)])
        signal.throwIfAborted()
        if ((!candidate || !matchesTail(candidate, messages)) && frame.api.getProviderId?.() !== "unavailable") {
            this.options.recheck(frame, messages)
        }
        const turnId = draft.turnId ?? randomUUID()
        const authority = this.grantFromEvidence(
            turnId,
            await this.options.messages.collectAuthority(draft.inputPayloadRefs),
            messages,
            entries,
        )
        return {
            ...frame,
            messages,
            turnId,
            onTransport: (attempt) => {
                if (candidate?.frozen) this.schedulePrefix(candidate, frame, attempt)
            },
            ...(draft.workStartedAt === undefined ? {} : { options: { ...frame.options, workStartedAt: draft.workStartedAt } }),
            ...(authority === undefined ? {} : { authority }),
            modelInfo: {
                modelId: frame.api.getModel().id,
                providerId: frame.api.getProviderId?.() ?? DEFAULT_API_PROVIDER,
                mode: this.options.settings.mode,
            },
            // Every Profile, Mode or configuration change ends in a handler rebuild,
            // so handler identity is what tells whether this projection still applies.
            isCurrent: () => this.options.api.current() === frame.api,
            planTool: (tool) =>
                planProviderTool(
                    this.options.tools.coordinator,
                    tool,
                    this.options.readAdmissionSnapshot,
                    draft.workingDirectory,
                ),
        }
    }

    /**
     * Re-grant the authority a New Task approval restored after a restart needs.
     *
     * The approved call runs under the turn that planned it, but the grant that
     * turn received lived only in memory. The request it was planned from is
     * rebuilt from the journal and derives authority exactly as it did when sent,
     * limited to `new_task`: the one explicit-only call a restored kernel
     * approval can still execute. No evidence, no grant, so the call is denied.
     */
    async restoreNewTaskApproval(state: Readonly<TaskState>, payloads: TaskPayloadStore): Promise<void> {
        const turnId = state.turn.turnId
        if (turnId === undefined || this.options.authority.read(turnId) !== undefined) return
        const restored = await locateRestoredNewTaskApproval(state, () => this.options.conversation.entries(), payloads)
        if (!restored) return
        const [messages, entries] = await Promise.all([
            this.options.conversation.providerMessages(restored.through),
            this.options.conversation.entries(restored.through),
        ])
        this.grantFromEvidence(
            restored.turnId,
            admittedDeclarationsOf(entries, restored.turnId),
            messages,
            entries,
            DlineDefaultTool.NEW_TASK,
        )
    }

    /**
     * Grant one turn the authority its durable evidence carries.
     *
     * Authority is derived from durable admitted input and trusted continuation
     * evidence, so a recovered turn grants what the user still intends and no
     * rendered prompt text can mint access. New Task feedback re-authorizes its
     * paired handoff; an unfinished report intent re-authorizes report_bug until
     * the durable conversation records that tool call. `onlyTool` narrows the
     * grant to the declarations targeting that tool.
     */
    private grantFromEvidence(
        turnId: string,
        admitted: readonly ExplicitInstructionDeclaration[],
        messages: readonly ClineStorageMessage[],
        entries: readonly ConversationViewEntry[],
        onlyTool?: DlineDefaultTool,
    ) {
        const newTaskContinuation = deriveNewTaskFeedbackContinuationFromConversation(messages)
        const reportBugContinuation = deriveReportBugContinuationFromEntries(entries)
        const declarations = [
            ...admitted,
            ...(newTaskContinuation ? [newTaskContinuation] : []),
            ...(reportBugContinuation ? [reportBugContinuation] : []),
        ]
        return this.options.authority.grant(
            turnId,
            onlyTool === undefined ? declarations : declarations.filter((declaration) => declaration.targetTool === onlyTool),
        )
    }

    private async rebuildApi(): Promise<void> {
        const span = startPerfPhase(PerfDomain.TurnPrepare, "api_rebuild", { taskId: this.options.taskId })
        try {
            await this.options.api.rebuild({ validateCredentials: true })
        } finally {
            span.stop()
        }
    }

    /**
     * The frame this request is sent with: the guard's preview when its inputs
     * still hold, otherwise a fresh build. `reused` records which one happened,
     * because a discarded preview means the prompt was built twice this round.
     */
    private async requestFrame(signal: AbortSignal, candidate?: RequestFrameCandidate): Promise<ProviderRequestFrame> {
        const span = startPerfPhase(PerfDomain.TurnPrepare, "frame_build", {
            taskId: this.options.taskId,
            reused: candidate !== undefined,
        })
        try {
            return candidate ? { ...candidate.prefix, api: this.options.api.current() } : await this.buildFrame(signal, false)
        } finally {
            span.stop()
        }
    }

    /** The conversation the draft was composed with. */
    private conversationOf(draft: ProviderDraftEnvelope) {
        if (draft.journalThrough) return this.options.conversation.providerMessages(draft.journalThrough)
        return this.options.conversation.providerMessages()
    }

    private conversationEntriesOf(draft: ProviderDraftEnvelope) {
        if (draft.journalThrough) return this.options.conversation.entries(draft.journalThrough)
        return this.options.conversation.entries()
    }

    /**
     * The frame the last ordinary request was sent with.
     *
     * Resolved as a preview so a pending prompt refresh is left for the next
     * ordinary round: a refresh consumed here would move the prefix between the
     * compaction and the request it exists to serve. A scope resolves the frame
     * the task will use once it adopts that handler and Mode instead.
     */
    async frame(signal: AbortSignal, scope?: ProviderRequestScope): Promise<ProviderRequestFrame> {
        if (scope) return this.buildFrame(signal, true, scope)
        signal.throwIfAborted()
        const before = this.prefixKey()
        const warm = this.warm
        if (
            warm &&
            !warm.attempt.aborted &&
            warm.generation === this.options.generation() &&
            warm.frozen === this.options.prompt.frozen &&
            warm.key === before &&
            !this.options.prompt.getPendingRefreshReason()
        ) {
            const frame = { ...warm.prefix, tools: warm.prefix.tools?.slice(), api: this.options.api.current() }
            this.previews.set(frame, { key: before, frozen: warm.frozen })
            return frame
        }
        this.warm = undefined
        const frame = await this.buildFrame(signal, true)
        if (!this.options.prompt.getPendingRefreshReason() && before === this.prefixKey()) {
            this.previews.set(frame, { key: before, frozen: this.options.prompt.frozen })
        }
        return frame
    }

    private schedulePrefix(candidate: RequestFrameCandidate, frame: ProviderRequestFrame, attempt: AbortSignal): void {
        const { prompt } = this.options
        prepareWhenIdle(prompt, () => {
            const { key, frozen, round } = candidate
            if (
                attempt.aborted ||
                !frozen ||
                frozen !== prompt.frozen ||
                prompt.getPendingRefreshReason() ||
                this.options.api.current() !== frame.api ||
                round.generation !== this.options.generation() ||
                key !== this.prefixKey()
            )
                return
            if (
                this.warm?.key === key &&
                !this.warm.attempt.aborted &&
                this.warm.frozen === frozen &&
                this.warm.generation === round.generation
            )
                return
            // Never retain a handler, a turn grant, a draft, or conditional rule inputs in the warm slot.
            const tools = new ToolPromptGenerator().filterCachedDefaultTools(frozen.tools ?? undefined)?.slice()
            const systemPrompt = frozen.text + this.directorySuffix()
            const durableComposition = estimateDurableComposition({
                providerId: frame.api.getProviderId?.(),
                modelId: frame.api.getModel().id,
                systemPromptComposition: frame.systemPromptComposition,
                providerInput: { systemPrompt, tools, messages: [], serverTools: frame.options?.serverTools ?? [] },
            })
            const prefix = { ...candidate.prefix, systemPrompt, tools, durableComposition }
            this.warm = { prefix, attempt, generation: round.generation, key, frozen }
        })
    }

    bindPreview(
        frame: ProviderRequestFrame,
        round: PreviewRound,
        draft: ProviderDraftEnvelope,
        measuredCount: number,
        environment?: string,
    ): void {
        const identity = this.previews.get(frame)
        if (
            !identity ||
            !draft.journalThrough ||
            round.planId !== draft.materialPlan?.id ||
            round.planId !== materialPlanId(round.commandId)
        )
            return
        const { api: _api, ...prefix } = frame
        this.frameCandidate = { prefix, ...identity, round, through: draft.journalThrough.seq, measuredCount, environment }
    }

    private matchesDraft(candidate: RequestFrameCandidate, draft: ProviderDraftEnvelope): boolean {
        return (
            candidate.through === draft.journalThrough?.seq &&
            candidate.round.generation === this.options.generation() &&
            candidate.round.planId === draft.materialPlan?.id &&
            candidate.frozen === this.options.prompt.frozen &&
            !this.options.prompt.getPendingRefreshReason() &&
            candidate.key === this.prefixKey()
        )
    }

    private prefixKey(): string {
        const scope = this.requestScope()
        const { model, providerId, mode, customPrompt } = scope.providerInfo
        const settings = this.options.stateManager
        return JSON.stringify([
            this.options.taskIncarnationId,
            this.options.api.profileId,
            providerId,
            mode,
            customPrompt,
            model.id,
            model.info.capabilities,
            scope.selectedApiFormat,
            this.options.usesNativeToolCalls(scope.providerInfo),
            scope.webToolsEnabled,
            scope.webSearchRoutingPlan,
            scope.hostedImageGenerationPlan,
            this.options.prompt.version,
            this.options.directory?.contextLocation,
            this.options.settings.taskCapabilityToggles,
            settings.getGlobalSettingsKey("subagentsEnabled"),
            settings.getGlobalSettingsKey("mcpEnabled"),
            settings.getGlobalSettingsKey("mcpToolsOnDemandEnabled"),
            settings.getGlobalSettingsKey("browserSettings")?.disableToolUse,
        ])
    }

    private requestScope(scope?: ProviderRequestScope) {
        return createRequestApiScope(
            scope?.api ?? this.options.api.current(),
            scope?.mode ?? this.options.settings.mode,
            this.options.stateManager.getGlobalSettingsKey("customPrompt"),
            this.options.stateManager.getGlobalSettingsKey("clineWebToolsEnabled") === true,
            undefined,
            this.options.stateManager.getCanonicalSettingsKey("imageGenerationEnabled") === true,
            this.options.usesNativeToolCalls,
        )
    }

    private directorySuffix(): string {
        const location = this.options.directory?.contextLocation
        return location ? `\n\n${describeDirectory(location)}\n${getPrompt("runtimeEnvironment", "taskDirectoryRule")}` : ""
    }

    private async buildFrame(signal: AbortSignal, preview: boolean, scope?: ProviderRequestScope): Promise<ProviderRequestFrame> {
        signal.throwIfAborted()
        const requestScope = this.requestScope(scope)
        const { api } = requestScope
        const context = await this.options.promptContext.build(
            requestScope.providerInfo,
            requestScope.webToolsEnabled,
            requestScope.webSearchRoutingPlan,
            requestScope.selectedApiFormat,
        )
        const frozen = await this.options.prompt.resolvePrompt(context, preview)
        const runtime = resolveFrozenPromptRuntime(frozen, context)
        const selectedTools = new ToolPromptGenerator().generateToolsForRequest(
            context.promptProfile,
            context,
            frozen.tools ?? this.options.prompt.getLastTools(),
        )
        const tools = selectedTools ? [...selectedTools] : undefined
        const serverTools = Object.freeze([
            ...new Set([...runtime.webSearchRoutingPlan.serverTools, ...requestScope.hostedImageGenerationPlan.serverTools]),
        ])
        // Keep the opening's prefix out of the durable prompt cache. Only a successful
        // compaction advances contextLocation; ordinary changes travel in the journal.
        const suffix = this.directorySuffix()
        const composition = readSystemPromptComposition(frozen.composition)
        const systemPromptComposition = composition && {
            ...composition,
            totalBytes: composition.totalBytes + Buffer.byteLength(suffix, "utf8"),
        }
        return {
            api,
            systemPrompt: frozen.text + suffix,
            tools,
            options: { serverTools, taskNamespace: this.options.taskId, retryOwner: "task" },
            nativeTools: Boolean(tools?.length),
            delegationAvailable:
                tools !== undefined
                    ? tools.some(
                          (tool) =>
                              ("function" in tool ? tool.function?.name : "name" in tool ? tool.name : undefined) ===
                              DlineDefaultTool.USE_SUBAGENT,
                      )
                    : runtime.subagentsEnabled &&
                      context.promptProfile === "standard" &&
                      context.isSubagentRun !== true &&
                      !context.disableTools?.includes(DlineDefaultTool.USE_SUBAGENT),
            serverToolContext: {
                webSearchRoutingPlan: runtime.webSearchRoutingPlan,
                providerId: api.getProviderId?.() ?? DEFAULT_API_PROVIDER,
                imageGeneration: {
                    enabled: serverTools.includes(ServerTool.IMAGE_GENERATION),
                    providerId: api.getProviderId?.() ?? DEFAULT_API_PROVIDER,
                    modelId: api.getModel().id,
                },
            },
            // Schedule the turn according to the same policy as its frozen prompt.
            mode: runtime.parallelToolsEnabled ? "parallel" : "serial",
            profile: context.promptProfile,
            ...(systemPromptComposition ? { systemPromptComposition } : {}),
        }
    }
}
