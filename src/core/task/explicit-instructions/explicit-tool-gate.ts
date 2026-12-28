import { formatResponse } from "@core/prompts/responses"
import { DlineDefaultTool } from "@shared/tools"
import type { ToolExecutionResult } from "../tools/ToolExecutionResult"
import { isExplicitOnlyTool } from "./policy"
import type { ExplicitInstructionAuthorization, ExplicitInstructionConsumePort, ExplicitInstructionFailureCode } from "./types"

export type ExplicitToolGateResult =
    | { readonly ok: true; readonly authorization?: ExplicitInstructionAuthorization }
    | { readonly ok: false; readonly code: ExplicitInstructionFailureCode }

/** Planning and handler lookup only inspect; execution consumes the same request-scoped grant atomically. */
export function checkExplicitTool(
    name: string,
    port: ExplicitInstructionConsumePort | undefined,
    action: "inspect" | "consume",
): ExplicitToolGateResult {
    const tool = name as DlineDefaultTool
    if (tool === DlineDefaultTool.CONDENSE) return { ok: false, code: "explicit_instruction_retired" }
    if (!isExplicitOnlyTool(tool)) return { ok: true }
    if (!port) return { ok: false, code: "explicit_instruction_missing" }
    return action === "consume" ? port.consumeTool(tool) : port.inspectTool(tool)
}

/** An authorization failure is not a user's decline and must never authorize a revision. */
export function explicitToolFailure(tool: string, code: ExplicitInstructionFailureCode): ToolExecutionResult {
    return {
        response: formatResponse.toolError(formatResponse.explicitRefusal(tool, code)),
        failure: { stage: "authorization", code },
    }
}
