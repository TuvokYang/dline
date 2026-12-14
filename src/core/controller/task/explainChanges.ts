import { UIMessage } from "@core/storage/UIMessage"
import { readTaskConversation } from "@core/task/conversation/TaskConversationReader"
import { readTaskCheckpointChanges } from "@integrations/checkpoints/task-changes"
import { Empty } from "@shared/proto/dline/common"
import { ExplainChangesRequest } from "@shared/proto/dline/task"
import { HostProvider } from "@/hosts/host-provider"
import { ShowMessageType } from "@/shared/proto/dline/host"
import { Logger } from "@/shared/services/Logger"
import { Controller } from ".."
import { sendRelinquishControlEvent } from "../ui/subscribeToRelinquishControl"
import {
    buildDiffContent,
    type ChangedFile,
    openDiffView,
    setupCommentController,
    streamAIExplanationComments,
    stringifyConversationHistory,
} from "./explainChangesShared"

/** Explains the Task-owned changes for the selected completion, then opens its annotated diff. */
export async function explainChanges(controller: Controller, request: ExplainChangesRequest): Promise<Empty> {
    const opening = controller.currentOpening()
    // Completion is the reason to review this opening, not a cancellation signal.
    const openingChanged = () => controller.currentOpening() !== opening

    try {
        if (!opening) throw new Error("No task is open to explain")

        const changedFiles = await readTaskChanges(controller, opening.taskId, request.messageTs)
        if (openingChanged()) return Empty.create()
        if (changedFiles.length === 0) {
            HostProvider.window.showMessage({ type: ShowMessageType.INFORMATION, message: "No changes found to review" })
            return Empty.create()
        }

        const { configuration: apiConfiguration } = controller.stateManager.resolveApiConfiguration(opening.taskId)
        const context = stringifyConversationHistory(await readTaskContext(controller, opening.taskId))
        if (openingChanged()) return Empty.create()

        const comments: ExplanationComment[] = []
        let current: ExplanationComment | undefined
        await streamAIExplanationComments(
            apiConfiguration,
            buildDiffContent(changedFiles),
            context,
            changedFiles,
            (filePath, startLine, endLine) => {
                const file = changedFiles.find((candidate) => candidate.absolutePath === filePath)
                current = file ? { file, startLine, endLine, text: "" } : undefined
            },
            (chunk) => {
                if (current) current.text += chunk
            },
            () => {
                if (current?.text.trim()) comments.push(current)
                current = undefined
            },
            openingChanged,
        )
        if (openingChanged()) return Empty.create()
        if (comments.length === 0) throw new Error("No inline explanations were returned for this completion")

        const review = await setupCommentController(apiConfiguration, changedFiles, context)
        if (openingChanged()) return Empty.create()
        for (const { file, startLine, endLine, text } of comments) {
            review.addReviewComment({
                filePath: file.absolutePath,
                relativePath: file.relativePath,
                fileContent: file.after,
                startLine,
                endLine,
                comment: text,
            })
        }
        await openDiffView("Explain Changes", changedFiles)
        return Empty.create()
    } catch (error) {
        if (!openingChanged()) {
            const message = error instanceof Error ? error.message : "Unknown error"
            Logger.error("Error in explainChanges:", message)
            HostProvider.window.showMessage({ type: ShowMessageType.ERROR, message: `Failed to explain changes: ${message}` })
        }
        return Empty.create()
    } finally {
        sendRelinquishControlEvent(controller)
    }
}

/**
 * The completion's files, read from the running Task when there is one and from
 * the task's own records otherwise: viewing a task must not require starting it.
 */
async function readTaskChanges(controller: Controller, taskId: string, messageTs: number): Promise<ChangedFile[]> {
    const checkpoints = controller.task?.owners.checkpoints
    if (checkpoints) {
        return await checkpoints.getTaskChangesForCheckpoint(messageTs)
    }

    const reader = await UIMessage.openWindow(taskId)
    try {
        const messages = reader.count > 0 ? (await reader.getPage(0, reader.count)).messages : []
        const outcome = await readTaskCheckpointChanges({
            taskId,
            messageTs,
            messages,
            enableCheckpoints: controller.stateManager.getGlobalSettingsKey("enableCheckpointsSetting"),
            fallbackRoots: await fallbackWorkspaceRoots(controller),
        })
        if (outcome.failures.length > 0) {
            const details = outcome.failures.map((failure) => `${failure.workspacePath}: ${failure.reason}`).join("\n")
            HostProvider.window.showMessage({
                type: ShowMessageType.WARNING,
                message: `Change review is partial:\n${details}`,
            })
        }
        return outcome.changedFiles
    } finally {
        await reader.close()
    }
}

/** The provider conversation the live Task sent, or the one the task journal recorded. */
async function readTaskContext(controller: Controller, taskId: string) {
    const task = controller.task
    return task ? await task.owners.messages.readConversationHistory() : await readTaskConversation(taskId)
}

/** Legacy reference sets recorded no roots, so the window's primary root stands in for them. */
async function fallbackWorkspaceRoots(controller: Controller): Promise<readonly string[]> {
    const manager = controller.getWorkspaceManager() ?? (await controller.ensureWorkspaceManager())
    const primaryRoot = manager?.getPrimaryRoot()?.path
    return primaryRoot ? [primaryRoot] : []
}

interface ExplanationComment {
    file: ChangedFile
    startLine: number
    endLine: number
    text: string
}
