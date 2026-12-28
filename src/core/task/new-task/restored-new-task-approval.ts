import { Logger } from "@shared/services/Logger"
import { DlineDefaultTool } from "@shared/tools"
import { replayDurableToolResult } from "../DurableToolResult"
import { ProviderJournalMessageMaterializer } from "../executors/provider/service/ProviderJournalMessageMaterializer"
import { getExplicitInstructionPolicy, isExplicitOnlyTool } from "../explicit-instructions/policy"
import type { TaskTurnAuthority } from "../explicit-instructions/TurnAuthority"
import type { ExplicitInstructionDeclaration } from "../explicit-instructions/types"
import { restorableApprovals, type TaskState } from "../kernel"
import { settleRestoredApprovals } from "../kernel/recovery"
import { materialPlanId } from "../kernel/round-material"
import type { ConversationJournal, JournalEntry, TaskPayloadStore } from "../stores"
import { decodeTaskPayload } from "../stores/payload/TaskPayloadCodec"
import type {
    ProviderFinalEnvelope,
    RoundPreparedEnvelope,
    ToolInvocationEnvelope,
    ToolResultEnvelope,
    ToolTerminalManifestEnvelope,
} from "../stores/payload/TaskPayloadEnvelopes"
import { approvalInteractionId } from "../tools/approval-interaction"
import { deriveNewTaskFeedbackContinuation } from "./new-task-continuation"

interface ApprovalStores {
    readonly journal: ConversationJournal
    readonly payloads: TaskPayloadStore
}

type TurnBlock = TaskState["turn"]["blocks"][number]

/** Read only the admitted input refs and paired feedback, never prompt text or attachment bodies. */
async function requestEvidence(turnId: string, before: readonly JournalEntry[], payloads: TaskPayloadStore) {
    const previous = before.filter((entry) => entry.source === "provider").at(-1)
    const inputs = before.filter((entry) => entry.watermark.seq > (previous?.watermark.seq ?? 0))
    const checkpoint = inputs.filter((entry) => entry.operationId.startsWith("compose.prepared:")).at(-1)
    const refs: string[] = []
    if (checkpoint?.payloadRef) {
        // Direct inputs are journaled as round_material_input without a turn id. The prepared draft binds them.
        const prepared = decodeTaskPayload<RoundPreparedEnvelope>(await payloads.read(checkpoint.payloadRef))
        if (
            prepared.kind !== "round_prepared" ||
            checkpoint.operationId !== `compose.prepared:${prepared.composeCommandId}` ||
            prepared.draft.turnId !== turnId ||
            prepared.draft.materialPlan?.id !== materialPlanId(prepared.composeCommandId)
        )
            return []
        refs.push(...prepared.draft.inputPayloadRefs)
    } else {
        // Older and retained inputs can carry their turn identity directly.
        for (const entry of inputs) {
            if (entry.source === "intake" && entry.causation?.turnId === turnId && entry.payloadRef) refs.push(entry.payloadRef)
        }
    }
    const manifest = inputs.find((entry) => entry.operationId === `tool.terminal_manifest:${previous?.causation?.turnId}`)
    const declarations: ExplicitInstructionDeclaration[] = []
    if (manifest?.payloadRef && previous?.payloadRef) {
        const answers = decodeTaskPayload<ToolTerminalManifestEnvelope>(await payloads.read(manifest.payloadRef))
        const reply = decodeTaskPayload<ProviderFinalEnvelope>(await payloads.read(previous.payloadRef))
        if (
            answers.kind === "tool_terminal_manifest" &&
            reply.kind === "provider_final" &&
            answers.turnId === previous.causation?.turnId
        ) {
            if (!checkpoint) refs.push(...(answers.feedbackInputRefs ?? []))
            const revision = deriveNewTaskFeedbackContinuation({
                persistedRequest: false,
                assistantContent: (reply.content ?? []).filter((item) => item.type === "tool_use"),
                userContent: answers.results.flatMap((result) => replayDurableToolResult(result.content) ?? []),
            })
            if (revision) declarations.push(revision)
        }
    }
    return [...(await new ProviderJournalMessageMaterializer(payloads).collectAuthority(refs)), ...declarations]
}

/** A snapshot can lag a committed result. Never restore an already answered proposal. */
async function approvalEvidence(turnId: string, stores: ApprovalStores) {
    const { journal, payloads } = stores
    const entries = (await journal.project()).visibleMessages
    const replies = entries.filter(
        (entry) => entry.causation?.turnId === turnId && entry.operationId.startsWith("provider.final:"),
    )
    if (replies.length !== 1 || !replies[0].payloadRef) return undefined
    const final = decodeTaskPayload<ProviderFinalEnvelope>(await payloads.read(replies[0].payloadRef))
    if (final.kind !== "provider_final") return undefined
    const settled = new Set<string>()
    for (const entry of entries) {
        if (entry.source !== "tool" || entry.causation?.turnId !== turnId || !entry.payloadRef) continue
        const result = decodeTaskPayload<ToolResultEnvelope | ToolTerminalManifestEnvelope>(await payloads.read(entry.payloadRef))
        if (result.kind === "tool_result") settled.add(result.blockId)
        if (result.kind === "tool_terminal_manifest") return undefined
    }
    const before = entries.filter((entry) => entry.watermark.seq < replies[0].watermark.seq)
    const declarations = await requestEvidence(turnId, before, payloads)
    // Count only genuine proposals. A persisted refusal is never a competing use of a grant.
    const calls = new Map<string, number>()
    for (const plan of final.turnPlan.blocks) {
        const call = decodeTaskPayload<ToolInvocationEnvelope>(await payloads.read(plan.invocationRef))
        if (!call.explicitRefusal) calls.set(call.toolName, (calls.get(call.toolName) ?? 0) + 1)
    }
    return { plans: final.turnPlan.blocks, settled, declarations, calls }
}

/** History only verifies. The session restores authority for the same pending calls before any dialog is revealed. */
export async function restoreExplicitApprovals(
    state: TaskState,
    stores: ApprovalStores,
    authority?: TaskTurnAuthority,
): Promise<TaskState> {
    const approvals = restorableApprovals(state)
    const refused = new Set(Object.keys(approvals))
    const candidates = new Map<DlineDefaultTool, TurnBlock>()
    const turnId = state.turn.turnId
    try {
        for (const block of state.turn.blocks) {
            const approval = approvals[block.blockId]
            if (!approval) continue
            const call = decodeTaskPayload<ToolInvocationEnvelope>(await stores.payloads.read(block.invocationRef))
            const tool = call.toolName as DlineDefaultTool
            if (!isExplicitOnlyTool(tool) && tool !== DlineDefaultTool.CONDENSE && approval.presentationAsk !== "new_task") {
                refused.delete(block.blockId)
                continue
            }
            if (
                call.kind !== "tool_invocation" ||
                call.dlineTid !== block.blockId ||
                call.explicitRefusal ||
                approval.turnId !== turnId ||
                approval.blockId !== block.blockId ||
                approval.interactionId !== approvalInteractionId(block.blockId) ||
                (approval.presentationAsk === "new_task" && tool !== DlineDefaultTool.NEW_TASK)
            )
                continue
            candidates.set(tool, block)
        }
        if (!turnId || candidates.size === 0) return settleRestoredApprovals(state, refused)
        const evidence = await approvalEvidence(turnId, stores)
        if (!evidence) return settleRestoredApprovals(state, refused)
        const grants = new Map<string, ExplicitInstructionDeclaration>()
        const declined: string[] = []
        for (const [tool, block] of candidates) {
            if (evidence.settled.has(block.blockId) || evidence.calls.get(tool) !== 1) continue
            const plan = evidence.plans.find(
                (item) =>
                    item.blockId === block.blockId &&
                    item.invocationRef === block.invocationRef &&
                    item.attempt === block.attempt,
            )
            if (plan?.approval.kind !== "manual" || plan.approval.interactionId !== approvals[block.blockId].interactionId)
                continue
            const grant = evidence.declarations.find(
                (item) => item.targetTool === tool && getExplicitInstructionPolicy(item.type)?.targetTool === tool,
            )
            if (!grant) continue
            refused.delete(block.blockId)
            if (approvals[block.blockId].acceptedResponse?.actionId === "reject") declined.push(block.blockId)
            else grants.set(block.blockId, grant)
        }
        const restored = settleRestoredApprovals(state, refused, declined)
        const pending = restored.turn.manualApprovalBlockIds.flatMap((id) => grants.get(id) ?? [])
        if (pending.length) authority?.grant(turnId, pending)
        return restored
    } catch (error) {
        Logger.warn(`[Task ${state.taskId}] Could not verify pending approvals: ${String(error)}`)
        for (const block of candidates.values()) refused.add(block.blockId)
        return settleRestoredApprovals(state, refused)
    }
}
