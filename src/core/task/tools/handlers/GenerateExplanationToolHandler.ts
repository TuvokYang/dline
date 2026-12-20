import type { ToolUse } from "@core/assistant-message"
import {
    buildDiffContent,
    type ChangedFile,
    detectBinaryFile,
    openDiffView,
    setupCommentController,
    streamAIExplanationComments,
    stringifyConversationHistory,
} from "@core/controller/task/explainChangesShared"
import { getPrompt, renderPrompt } from "@core/prompts/i18n"
import { formatResponse } from "@core/prompts/responses"
import fs from "fs/promises"
import path from "path"
import simpleGit from "simple-git"
import { Logger } from "@/shared/services/Logger"
import { DlineDefaultTool } from "@/shared/tools"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { ToolResponse } from "../ToolResponse"
import type { TaskConfig } from "../types/TaskConfig"
import { notifyExplanationFailure } from "./explanation-notice"

function failure(config: TaskConfig, detail: string, response = detail): ToolResponse {
    notifyExplanationFailure(config, detail)
    return formatResponse.toolError(response)
}

export class GenerateExplanationToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.GENERATE_EXPLANATION

    getDescription(block: ToolUse): string {
        const title = block.params.title || "code changes"
        return `[${block.name} for '${title}']`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
        const title: string | undefined = block.params.title
        const fromRef: string | undefined = block.params.from_ref
        const toRef: string | undefined = block.params.to_ref // Optional - if not provided, compare to working directory

        // Validate required parameters
        if (!title) {
            config.taskState.consecutiveMistakeCount++
            return failure(config, formatResponse.missingToolParameterError("title"))
        }

        if (!fromRef) {
            config.taskState.consecutiveMistakeCount++
            return failure(config, formatResponse.missingToolParameterError("from_ref"))
        }

        config.taskState.consecutiveMistakeCount = 0

        try {
            const apiConfiguration = config.services.stateManager.resolveApiConfiguration(config.taskId).configuration
            if (!apiConfiguration) return failure(config, getPrompt("toolHandlers", "generateExplanationApiNotAvailable"))

            // Use simple-git to get the diff between the two refs
            const cwd = config.cwd
            const git = simpleGit(cwd)

            // Verify it's a git repository
            const isRepo = await git.checkIsRepo()
            if (!isRepo) {
                const errorMsg = `The current directory (${cwd}) is not a git repository. This tool requires git to compare changes.`
                return failure(config, errorMsg)
            }

            try {
                await git.revparse([fromRef])
            } catch {
                const errorMsg = `Invalid git reference '${fromRef}'. Please provide a valid commit hash, branch name, tag, or relative reference (e.g., HEAD~1).`
                return failure(config, errorMsg)
            }

            if (toRef) {
                try {
                    await git.revparse([toRef])
                } catch {
                    const errorMsg = `Invalid git reference '${toRef}'. Please provide a valid commit hash, branch name, tag, or relative reference.`
                    return failure(config, errorMsg)
                }
            }

            // Get the diff summary to find changed files
            const diffRange = toRef ? `${fromRef}..${toRef}` : fromRef
            const diffSummary = await git.diffSummary([diffRange])

            if (diffSummary.files.length === 0) {
                return formatResponse.toolResult(
                    renderPrompt("toolHandlers", "generateExplanationNoChanges", {
                        FROM_REF: fromRef,
                        TO_REF: toRef || "working directory",
                    }),
                )
            }

            // Get before/after content for each changed file
            const changedFiles: ChangedFile[] = []

            for (const file of diffSummary.files) {
                const filePath = file.file
                const absolutePath = path.join(cwd, filePath)

                // Skip binary files - they can't be displayed properly in diff view
                if (await detectBinaryFile(absolutePath)) {
                    continue
                }

                let beforeContent = ""
                try {
                    beforeContent = await git.show([`${fromRef}:${filePath}`])
                } catch {
                    // File didn't exist in the 'from' ref (new file)
                }

                let afterContent = ""
                if (toRef) {
                    try {
                        afterContent = await git.show([`${toRef}:${filePath}`])
                    } catch {
                        // File doesn't exist in the 'to' ref (deleted file)
                    }
                } else {
                    // Compare to working directory
                    try {
                        afterContent = await fs.readFile(absolutePath, "utf8")
                    } catch {
                        // File was deleted in working directory
                    }
                }

                changedFiles.push({
                    relativePath: filePath,
                    absolutePath,
                    before: beforeContent,
                    after: afterContent,
                })
            }

            if (changedFiles.length === 0) {
                return formatResponse.toolResult(
                    `All changed files between '${fromRef}' and '${toRef || "working directory"}' are binary files that cannot be displayed.`,
                )
            }

            // The conversation the model was actually sent, so the explanation shares its context.
            const conversationContext = stringifyConversationHistory(await config.messageState.readConversationHistory())

            // Set up the comment controller with reply handler
            const commentController = await setupCommentController(apiConfiguration, changedFiles, conversationContext)

            // Build the diff content for the AI
            const diffContent = buildDiffContent(changedFiles)

            // For 3+ files, cycle through each file showing comments as they stream
            // For 2 or fewer files, just open the multi-diff view directly
            const shouldRevealComments = changedFiles.length >= 3

            // If 2 or fewer files, open the diff view first so user sees it immediately
            if (!shouldRevealComments) {
                await openDiffView(title, changedFiles)
            }

            // Stream AI explanation comments
            // Each comment will open its virtual doc and scroll to show the comment (if 3+ files)
            const commentCount = await streamAIExplanationComments(
                apiConfiguration,
                diffContent,
                `${title}\n\n${conversationContext}`,
                changedFiles,
                // onCommentStart: Create the comment UI immediately when we know the location
                (filePath, startLine, endLine) => {
                    const matchingFile = changedFiles.find((f) => f.absolutePath === filePath)
                    commentController.startStreamingComment(
                        filePath,
                        startLine,
                        endLine,
                        matchingFile?.relativePath,
                        matchingFile?.after,
                        shouldRevealComments, // Only cycle through files if 3+ files
                    )
                },
                // onCommentChunk: Append text as it streams in
                (chunk) => {
                    commentController.appendToStreamingComment(chunk)
                },
                // onCommentEnd: Finalize the comment
                () => {
                    commentController.endStreamingComment()
                },
                // shouldAbort: Check if task was cancelled
                () => config.taskState.operationSignal.aborted,
            )

            // Check if we were aborted during streaming
            if (config.taskState.operationSignal.aborted) {
                // Close diff views and clear comments when cancelled
                commentController.clearAllComments()
                await commentController.closeDiffViews()
                return formatResponse.toolResult(getPrompt("toolHandlers", "generateExplanationCancelled"))
            }

            // After all comments are done, open the multi-diff view to show everything together (if 3+ files)
            if (shouldRevealComments) {
                await openDiffView(title, changedFiles)
            }

            const refDescription = toRef ? `'${fromRef}' and '${toRef}'` : `'${fromRef}' and working directory`
            return formatResponse.toolResult(
                `Successfully generated ${commentCount} explanation comment${commentCount === 1 ? "" : "s"} for ${changedFiles.length} changed file${changedFiles.length === 1 ? "" : "s"} between ${refDescription}. The diff view is now open with inline explanations.`,
            )
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "Unknown error"
            Logger.error("Error in generate_explanation:", errorMessage)
            return failure(config, errorMessage, `Failed to generate explanations: ${errorMessage}`)
        }
    }
}
