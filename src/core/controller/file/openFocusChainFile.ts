import { openFile as openFileIntegration } from "@integrations/misc/open-file"
import { telemetryService } from "../../../services/telemetry"
import { Empty, StringRequest } from "../../../shared/proto/dline/common"
import { identifiedMarkdown } from "../../task/focus-chain/ChecklistIdentity"
import { ensureFocusChainFile } from "../../task/focus-chain/file-utils"
import { Controller } from ".."

/**
 * Opens or creates a focus chain checklist markdown file for editing
 * The file is stored at <globalStorage>/tasks/<taskId>/focus_chain_taskid_<taskId>.md
 */
export async function openFocusChainFile(controller: Controller, request: StringRequest): Promise<Empty> {
    if (!request.value) {
        throw new Error("Task ID is required")
    }

    const taskId = request.value

    const opening = controller.currentOpening()
    if (!opening || opening.taskId !== taskId) throw new Error("Checklist task changed")
    if (!controller.task && !(await controller.promoteHistoryDisplayForActivityControl(taskId, opening))) {
        throw new Error("Checklist task is read-only")
    }
    const task = controller.task
    if (!task?.writable || task.taskId !== taskId) throw new Error("No writable checklist for this task")
    const current = (await task.owners.focusChain?.readPage?.())?.current
    if (controller.task !== task || !task.writable) throw new Error("Checklist session changed")
    const focusChainFilePath = await ensureFocusChainFile(taskId, current && identifiedMarkdown(current.markdown, current))
    telemetryService.captureFocusChainListOpened(taskId)
    await openFileIntegration(focusChainFilePath)

    return Empty.create()
}
