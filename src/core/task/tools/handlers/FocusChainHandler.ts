import type { ToolUse } from "@core/assistant-message"
import { getPrompt } from "@core/prompts/i18n"
import { parseFocusChainItem } from "@shared/focus-chain-utils"
import { DlineDefaultTool } from "@/shared/tools"
import { FocusChainPrompts } from "../../focus-chain/prompts"
import type { FocusChainUpdateResult } from "../../focus-chain/update-result"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { ToolResponse } from "../ToolResponse"
import type { TaskConfig } from "../types/TaskConfig"

/**
 * Handles focus chain change tool.
 * Allows AI to request plan changes with user approval.
 */
export class FocusChainHandler implements IToolHandler {
    readonly name = DlineDefaultTool.CHANGE_TODO_LIST

    getDescription(block: ToolUse): string {
        return `[${block.name}] Request TODO list change`
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolResponse> {
        const newPlan = (block.params as Record<string, string>).new_plan?.trim()

        const outcome = config.admissionOutcome
        const focusChainPlan = this.selectPlan(newPlan ?? "", outcome && (outcome.selection?.values ?? []))
        if (focusChainPlan === undefined) return getPrompt("focusChain", "focusChainChangeMissing")
        if (!focusChainPlan) return getPrompt("focusChain", "focusChainChangeNoItemsApproved")
        if (
            !config.todoSource ||
            config.todoRevision === undefined ||
            (config.prepareTodoUpdate && !(await config.prepareTodoUpdate()))
        ) {
            return getPrompt("focusChain", "focusChainChangeStale")
        }
        const result = await config.callbacks.updateTodos(focusChainPlan, config.todoSource, config.todoRevision)
        return this.feedback(config, block, focusChainPlan, result)
    }

    private async feedback(
        config: TaskConfig,
        block: ToolUse,
        plan: string,
        result: FocusChainUpdateResult,
    ): Promise<ToolResponse> {
        if (result.kind === "failed" || result.kind === "rejected") return result.message
        if (result.kind === "ignored") return FocusChainPrompts.persistenceFailed
        if (result.kind === "unchanged") return getPrompt("focusChain", "focusChainChangeApproved")
        await config.callbacks.say(
            "tool",
            JSON.stringify({
                tool: "focusChainChanged",
                path: plan,
                content: block.params.reason ?? "",
                todoApproval: config.admissionOutcome ? "manual" : "automatic",
            }),
            undefined,
            undefined,
            false,
            block.ts,
        )
        return getPrompt("focusChain", "focusChainChangeApproved")
    }

    /** Build the approved plan from stable pending-item indices. */
    private selectPlan(plan: string, selection?: readonly string[]): string | undefined {
        const lines = plan
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter(Boolean)
        const title = lines.shift()
        if (!title?.startsWith("# ") || plan.includes("<!-- dline-") || title.startsWith("# Focus Chain List for Task")) return
        const selected = selection && new Set(selection)
        const result = [title]
        let pending = 0
        let kept = 0
        let section: string | undefined
        for (const line of lines) {
            if (line.startsWith("## ")) {
                section = line
                continue
            }
            const item = parseFocusChainItem(line)
            if (!item?.text || !/^- \[[ xX]\]\s+/.test(line)) return
            if (!item.checked) {
                const index = String(pending++)
                if (selected && !selected.has(index)) continue
                kept++
            }
            if (section) result.push(section)
            section = undefined
            result.push(`- [${item.checked ? "x" : " "}] ${item.text}`)
        }
        if (selected && pending && !kept) return ""
        return result.length > 1 ? result.join("\n") : undefined
    }
}
