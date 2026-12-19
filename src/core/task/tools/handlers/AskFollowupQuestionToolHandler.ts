import { getPrompt } from "@core/prompts/i18n"
import { showSystemNotification } from "@integrations/notifications"
import { findLastIndex } from "@shared/array"
import type { UiAskQuestion } from "@shared/ExtensionMessage"
import { DlineDefaultTool } from "@shared/tools"
import { telemetryService } from "@/services/telemetry"
import { ToolUse } from "../../../assistant-message"
import { formatResponse } from "../../../prompts/responses"
import type { InteractionOutcome } from "../../interaction/InteractionProtocol"
import { type ToolHandlerResult, withToolDocuments } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import { interactionId, interactionTurnId, type TaskConfig } from "../types/TaskConfig"
import { parseFollowup, restoredOptions } from "../utils/FollowupQuestion"
import { attachToolFeedbackFiles, sayFeedbackOnce, separateRoundFeedback } from "../utils/UserFeedbackUtils"

// Do not publish a partial question: its options cannot be validated until the call is complete.
export class AskFollowupQuestionToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.ASK

    getDescription(block: ToolUse): string {
        return `[${block.name} for '${block.params.question}']`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        const followup = parseFollowup(block.params)
        if (!followup) {
            config.taskState.consecutiveMistakeCount++
            return formatResponse.toolError(formatResponse.invalidFollowup())
        }
        config.taskState.consecutiveMistakeCount = 0

        // Show notification if enabled
        if (config.autoApprovalSettings.enableNotifications) {
            showSystemNotification({
                kind: "followup",
                target: { taskId: config.taskId, messageTs: block.ts },
                subtitle: getPrompt("toolHandlers", "askFollowupNotificationSubtitle"),
                message: followup.question.replace(/\n/g, " "),
            })
        }

        const outcome = await config.interactions.open({
            turnId: interactionTurnId(block),
            interactionId: interactionId(block),
            kind: "followup",
            presentation: JSON.stringify(followup),
            existingTs: block.ts,
        })
        return this.recordAnswer(config, followup.question, followup.options, outcome)
    }

    /** Consume a follow-up response without replaying notification or presentation setup. */
    async continueInteraction(config: TaskConfig, block: ToolUse, outcome: InteractionOutcome): Promise<ToolHandlerResult> {
        return this.recordAnswer(config, block.params.question ?? "", restoredOptions(block.params.options), outcome)
    }

    private async recordAnswer(config: TaskConfig, question: string, options: string[], outcome: InteractionOutcome) {
        const text = outcome.draft?.text
        const images = outcome.draft?.images
        const followupFiles = outcome.draft?.files
        const selectedOption =
            options.find((option) => text === option) ??
            options.filter((option) => text?.startsWith(`${option}: `)).sort((left, right) => right.length - left.length)[0]

        // Check if options contains the text response
        if (selectedOption) {
            telemetryService.captureOptionSelected(config.ulid ?? "", options.length, "act")

            // Valid option selected, update last followup message with selected option
            const clineMessages = config.messageState.clineMessages
            const lastFollowupMessageIndex = findLastIndex(clineMessages, (message) => message.ask === "followup")
            if (lastFollowupMessageIndex !== -1) {
                const updatedText = JSON.stringify({
                    question,
                    options,
                    selected: selectedOption,
                } satisfies UiAskQuestion)
                await config.callbacks.updateClineMessage(lastFollowupMessageIndex, { text: updatedText })
                await config.messageState.flushMessageUpdate(lastFollowupMessageIndex)
            }
        } else {
            telemetryService.captureOptionsIgnored(config.ulid ?? "", options.length, "act")
        }
        const separated = await separateRoundFeedback(config, outcome)
        if (separated) return separated
        await sayFeedbackOnce(config, "messageResponse", text, images, followupFiles, outcome)

        const attachments = await attachToolFeedbackFiles(followupFiles)
        return withToolDocuments(
            formatResponse.toolResult(`<feedback>\n${text}\n</feedback>`, images, attachments.text),
            attachments.documents,
        )
    }
}
