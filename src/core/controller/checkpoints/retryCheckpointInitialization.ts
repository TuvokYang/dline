import type { CheckpointRetryRequest } from "@shared/proto/dline/checkpoints"
import { Boolean } from "@shared/proto/dline/common"
import { Logger } from "@/shared/services/Logger"
import type { Controller } from "../index"
import { currentOpening } from "../task/opened-task"

/** Never promote a history display or retarget a click from a previous opening. */
export async function retryCheckpointInitialization(controller: Controller, request: CheckpointRetryRequest): Promise<Boolean> {
    const task = controller.task
    const taskId = task?.taskId ?? request.taskId
    Logger.info(`[Task ${taskId}] Checkpoint retry requested`)
    if (!task?.writable) {
        Logger.debug(`[Task ${taskId}] Checkpoint retry rejected: task is not writable`)
        return Boolean.create({ value: false })
    }
    if (currentOpening(controller, request) !== task) {
        Logger.debug(`[Task ${taskId}] Checkpoint retry rejected: request targets a previous opening`)
        return Boolean.create({ value: false })
    }
    if (!controller.stateManager.getGlobalSettingsKey("enableCheckpointsSetting")) {
        Logger.debug(`[Task ${taskId}] Checkpoint retry rejected: checkpoints are disabled`)
        return Boolean.create({ value: false })
    }
    const started = task.owners.checkpoints?.startRetry?.() ?? false
    Logger.info(`[Task ${taskId}] Checkpoint retry ${started ? "accepted" : "not accepted"}`)
    return Boolean.create({ value: started })
}
