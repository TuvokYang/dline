import type { UiMessage, UiSayTool } from "../ExtensionMessage"
import { DlineDefaultTool } from "../tools"

export const COMPACTION_TOOL_NAME = "summarizeTask"

const RENAMED_TOOL_ROW_KEYS: Readonly<Partial<Record<UiSayTool["tool"], DlineDefaultTool>>> = {
    actModeRespond: DlineDefaultTool.WORKING_RESPOND,
    statusUpdate: DlineDefaultTool.PHASE_REPORT,
}

/** The tool a finalized timeline row represents. Helper rows and compaction passes are excluded. */
export function messageToolKey(row: UiMessage): string | undefined {
    if (row.partial === true) return undefined
    const kind = row.type === "ask" ? row.ask : row.say
    switch (kind) {
        case "tool": {
            const name = declaredToolName(row.text)
            if (name === undefined || name === COMPACTION_TOOL_NAME) return undefined
            return RENAMED_TOOL_ROW_KEYS[name as UiSayTool["tool"]] ?? name
        }
        case "command":
            return "execute_command"
        case "use_mcp_server":
            return "use_mcp_tool"
        case "browser_action_launch":
            return "browser_action"
        case "use_subagents":
            return "use_subagents"
        case "load_mcp_documentation":
            return "load_mcp_documentation"
        case "followup":
            return row.type === "ask" ? "ask_followup_question" : undefined
        case "make_plan":
        case "generate_report":
        case "new_task":
        case "spawn_task":
        case "change_todo_list":
            return row.type === "ask" ? kind : undefined
        default:
            return undefined
    }
}

export function declaredToolName(text: string | undefined): string | undefined {
    if (!text) return undefined
    try {
        const payload = JSON.parse(text) as { tool?: unknown } | null
        const name = payload?.tool
        return typeof name === "string" && name.length > 0 ? name : undefined
    } catch {
        return undefined
    }
}
