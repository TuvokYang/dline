import type { CheckpointRetryRequest } from "@shared/proto/dline/checkpoints"
import { Boolean } from "@shared/proto/dline/common"
import type { Controller } from "../index"
import { currentOpening } from "../task/opened-task"

/** Never promote a history display or retarget a click from a previous opening. */
export async function retryCheckpointInitialization(controller: Controller, request: CheckpointRetryRequest): Promise<Boolean> {
    const task = controller.task
    if (
        !task?.writable ||
        currentOpening(controller, request) !== task ||
        !controller.stateManager.getGlobalSettingsKey("enableCheckpointsSetting")
    ) {
        return Boolean.create({ value: false })
    }
    return Boolean.create({ value: task.owners.checkpoints?.startRetry?.() ?? false })
}
