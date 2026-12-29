import type { ToolUse } from "@core/assistant-message"
import { getPrompt, renderPrompt } from "@core/prompts/i18n"
import { formatResponse } from "@core/prompts/responses"
import { DlineDefaultTool } from "@shared/tools"
import { Logger } from "@/shared/services/Logger"
import { type ToolHandlerResult, toolSuccess } from "../../../tools/ToolExecutionResult"
import { interactionId, interactionTurnId, type TaskConfig } from "../../../tools/types/TaskConfig"
import { parseFollowup } from "../../../tools/utils/FollowupQuestion"

/**
 * Resolve blanket interaction policy before a conversational handler opens its dialog.
 *
 * Handlers own validation and interaction mechanics; this boundary alone decides
 * whether YOLO may replace an interaction with an automatic outcome.
 */
export async function resolveToolInteractionPolicy(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult | undefined> {
    if (!config.yoloModeToggled || !config.interactions?.present) return undefined

    if (block.name === DlineDefaultTool.ASK) {
        const followup = parseFollowup(block.params)
        if (!followup) return undefined
        const { question } = followup
        await config.interactions.present({
            turnId: interactionTurnId(block),
            interactionId: interactionId(block),
            kind: "followup",
            presentation: JSON.stringify(followup),
            existingTs: block.ts,
        })
        const truncatedQuestion = `${question.substring(0, 100)}${question.length > 100 ? "..." : ""}`
        await config.callbacks.say("info", renderPrompt("toolHandlers", "yoloAutoRespond", { QUESTION: truncatedQuestion }))
        return toolSuccess(formatResponse.toolResult(renderPrompt("toolHandlers", "yoloToolResult", { QUESTION: question })))
    }

    if (block.name !== DlineDefaultTool.MAKE_PLAN || config.mode !== "plan") return undefined
    const response = block.params.response
    const needsMoreExploration = block.params.needs_more_exploration === "true"
    if (!response || needsMoreExploration) return undefined

    await config.interactions.present({
        turnId: interactionTurnId(block),
        interactionId: interactionId(block),
        kind: "make_plan",
        presentation: JSON.stringify({ response }),
        existingTs: block.ts,
    })
    const switchSuccessful = await config.callbacks.switchToActMode()
    if (!switchSuccessful) {
        Logger.warn(getPrompt("toolHandlers", "planYoloSwitchFailed"))
        return undefined
    }

    return toolSuccess(formatResponse.toolResult(getPrompt("toolHandlers", "planYoloSwitchToAct")))
}
