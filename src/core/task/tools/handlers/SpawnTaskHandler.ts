import type { ToolUse } from "@core/assistant-message"
import { formatResponse } from "@core/prompts/responses"
import type { Mode } from "@shared/storage/types"
import { DlineDefaultTool } from "@/shared/tools"
import { approvalInteractionId, isApprovalRowOf } from "../approval-interaction"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { ToolResponse } from "../ToolResponse"
import { interactionId, interactionTurnId, type TaskConfig } from "../types/TaskConfig"

/** Reports whether a tool-provided startup mode is supported. */
function isSpawnTaskMode(value: string | undefined): value is Mode {
    return value === "plan" || value === "act"
}

/** Resolve inheritance from the parent, not the process-wide active task cursor. */
function inheritedBinding(config: TaskConfig, mode: Mode) {
    const { configuration } = config.services.stateManager.resolveApiConfiguration(config.taskId)
    const profile = mode === "plan" ? configuration.planModeProfile : configuration.actModeProfile
    const profileId = mode === "plan" ? configuration.planModeProfileId : configuration.actModeProfileId
    return { profile, profileId }
}

/** Starts one approved peer in its own editor tab. */
export class SpawnTaskHandler implements IToolHandler {
    readonly name = DlineDefaultTool.SPAWN_TASK

    getDescription(_block: ToolUse): string {
        return `[spawn_task]`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
        const params = block.params as Record<string, string | undefined>
        const taskDescription: string | undefined = params.task
        const requestedMode: string | undefined = params.mode
        const contextParam: string | undefined = params.context

        if (!taskDescription) {
            config.taskState.consecutiveMistakeCount++
            return await config.callbacks.sayAndCreateMissingParamError(this.name, "task", undefined, block.ts)
        }
        if (!requestedMode) {
            config.taskState.consecutiveMistakeCount++
            return await config.callbacks.sayAndCreateMissingParamError(this.name, "mode", undefined, block.ts)
        }
        if (!isSpawnTaskMode(requestedMode)) {
            config.taskState.consecutiveMistakeCount++
            return formatResponse.toolError(formatResponse.spawnTaskInvalidMode())
        }

        config.taskState.consecutiveMistakeCount = 0

        const signal = config.taskState.operationSignal
        if (signal.aborted) return formatResponse.toolError(formatResponse.spawnTaskAborted())
        const spawner = config.peerTaskSpawner
        if (!spawner) return formatResponse.toolError(formatResponse.spawnTaskFailed())

        try {
            const approval = await config.readSpawnApproval?.()
            if (approval && approval.mode !== requestedMode) return formatResponse.toolError(formatResponse.spawnTaskFailed())
            const binding = approval
                ? { profile: approval.selection.name, profileId: approval.profileId }
                : inheritedBinding(config, requestedMode)
            const profile = binding.profile || binding.profileId
            if (!profile) return formatResponse.toolError(formatResponse.spawnTaskFailed())

            // Reuse the approval anchor, including after a restore. An automatic grant has no anchor yet.
            const tid = interactionId(block)
            const recorded = config.messageState.clineMessages.find(
                (row) => row.ask === "spawn_task" && isApprovalRowOf(row.interactionId, tid),
            )
            if (!recorded || approval) {
                await config.interactions.present?.({
                    kind: "spawn_task_approval",
                    turnId: interactionTurnId(block),
                    interactionId: recorded?.interactionId ?? approvalInteractionId(tid),
                    presentation: JSON.stringify({
                        task: taskDescription,
                        mode: requestedMode,
                        context: contextParam,
                        approved: approval?.selection,
                    }),
                    existingTs: recorded?.ts ?? block.ts,
                })
            }
            if (signal.aborted) return formatResponse.toolError(formatResponse.spawnTaskAborted())
            const child = await spawner.spawn({
                task: taskDescription,
                mode: requestedMode,
                profile,
                ...(binding.profileId && { profileId: binding.profileId }),
                ...(approval && { overrides: approval.overrides }),
                ...(contextParam ? { context: contextParam } : {}),
                signal,
            })
            return formatResponse.toolResult(formatResponse.spawnTaskStarted(requestedMode, taskDescription, child.childTaskId))
        } catch {
            // Host failures may include Profile names, provider configuration or credentials.
            return formatResponse.toolError(signal.aborted ? formatResponse.spawnTaskAborted() : formatResponse.spawnTaskFailed())
        }
    }
}
