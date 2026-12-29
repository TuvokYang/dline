import { getProfileModelInfo, resolveTaskProfile } from "@core/api/model-info"
import { readApiProfiles } from "@core/controller/file/getApiProfiles"
import { resolveProfileReference } from "@core/profiles/profile-binding"
import { validateApiProfileCredentials } from "@core/task/ApiProfileRecovery"
import type { SpawnApproval } from "@core/task/executors/spawn/PeerTaskSpawnPort"
import type { ActiveTaskSession } from "@core/task/session/ActiveTaskSession"
import { decodeTaskPayload } from "@core/task/stores/payload/TaskPayloadCodec"
import type { ToolInvocationEnvelope } from "@core/task/stores/payload/TaskPayloadEnvelopes"
import type { SpawnTaskChoice } from "@shared/proto/dline/task"
import { validTaskModel } from "@shared/providers/task-model"
import { type SpawnOverrides, spawnSelection } from "@shared/spawn-task"
import { isOpenAiServiceTier } from "@shared/storage/types"
import { profileServiceTierEnabled } from "@shared/task-provider-overrides"
import { resolveTaskThinkingConfig, validateTaskReasoningOverride } from "@shared/task-reasoning"
import { DlineDefaultTool } from "@shared/tools"

/** The call, not the Webview or the parent's current mode, owns the startup mode. */
export async function prepareSpawnApproval(
    session: ActiveTaskSession,
    blockId: string,
    choice: SpawnTaskChoice,
): Promise<SpawnApproval | undefined> {
    const block = session.state().turn.blocks.find((item) => item.blockId === blockId)
    if (!block) return undefined
    const invocation = decodeTaskPayload<ToolInvocationEnvelope>(await session.payloads.read(block.invocationRef))
    if (
        invocation.kind !== "tool_invocation" ||
        invocation.toolName !== DlineDefaultTool.SPAWN_TASK ||
        invocation.dlineTid !== blockId
    )
        return undefined
    const { mode } = invocation.input
    if (mode !== "act" && mode !== "plan") return undefined

    const { profileId, modelId, effort, budgetTokens, serviceTier } = choice
    const binding = resolveProfileReference(readApiProfiles(), profileId)
    if (binding.status !== "resolved" || binding.migratedFromLegacyName) return undefined
    const { profile } = binding
    if (!profile.enabled || !profile.usedFor.includes(mode)) return undefined
    if ((await validateApiProfileCredentials(profile)).status !== "valid") return undefined
    if (modelId !== undefined && !validTaskModel(modelId)) return undefined
    if (serviceTier !== undefined && (!profileServiceTierEnabled(profile) || !isOpenAiServiceTier(serviceTier))) return undefined
    if (effort !== undefined && budgetTokens !== undefined) return undefined

    const selected = resolveTaskProfile(profile, modelId)
    const model = getProfileModelInfo(selected)
    if (effort !== undefined || budgetTokens !== undefined) {
        const reasoning = effort !== undefined ? { kind: "effort" as const, effort } : { kind: "budget" as const, budgetTokens }
        if (!validateTaskReasoningOverride(reasoning, resolveTaskThinkingConfig(model.capabilities)).valid) return undefined
    }
    // Store only validated values. In particular, the catalog object includes credentials.
    const overrides: SpawnOverrides = { modelId, effort: effort?.trim(), budgetTokens, serviceTier }
    return { kind: "spawn_approval", blockId, mode, profileId, selection: spawnSelection(selected, model, overrides), overrides }
}
