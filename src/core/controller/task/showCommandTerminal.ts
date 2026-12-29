import { Boolean as BooleanResponse } from "@shared/proto/dline/common"
import type { ShowCommandTerminalRequest } from "@shared/proto/dline/task"
import { HostProvider } from "@/hosts/host-provider"
import type { Controller } from ".."
import { currentOpening } from "./opened-task"

/** Never use an activity from a stale opening to select a live shell. */
export async function showCommandTerminal(controller: Controller, request: ShowCommandTerminalRequest): Promise<BooleanResponse> {
    const task = controller.task
    if (!task || currentOpening(controller, request) !== task) return BooleanResponse.create({ value: false })
    const terminalId = task.owners.commands.terminalForActivity(request.activityId)
    if (terminalId === undefined) return BooleanResponse.create({ value: false })
    const result = await HostProvider.workspace.openTerminalPanel({ taskId: task.taskId, terminalId })
    return BooleanResponse.create({ value: result.shown === true })
}
