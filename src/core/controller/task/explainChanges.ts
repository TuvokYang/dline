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
    const session = controller.task
    // Completion is the reason to review this opening, not a cancellation signal.
    const openingChanged = () => controller.task !== session

    try {
        if (!session) throw new Error("No active task")
        const checkpointManager = session.owners.checkpoints
        if (!checkpointManager) throw new Error("Checkpoints not enabled")

        const changedFiles = await checkpointManager.getTaskChangesForCheckpoint(request.messageTs)
        if (openingChanged()) return Empty.create()
        if (changedFiles.length === 0) {
            HostProvider.window.showMessage({ type: ShowMessageType.INFORMATION, message: "No changes found to review" })
            return Empty.create()
        }

        const apiConfiguration = controller.stateManager.getApiConfiguration()
        if (!apiConfiguration) throw new Error("API configuration not available")
        const context = stringifyConversationHistory(await session.owners.messages.readConversationHistory())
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

interface ExplanationComment {
    file: ChangedFile
    startLine: number
    endLine: number
    text: string
}
