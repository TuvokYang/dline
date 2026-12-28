import { randomUUID } from "node:crypto"
import type { ToolUse } from "@core/assistant-message"
import { DlineDefaultTool } from "@shared/tools"
import { isTurnEndingToolUse } from "../../../assistant-message-order"
import { checkExplicitTool } from "../../../explicit-instructions/explicit-tool-gate"
import type { ExplicitInstructionConsumePort } from "../../../explicit-instructions/types"
import { getInteraction, specializedToolApprovalKind } from "../../../interaction/InteractionRegistry"
import {
    type DialogActionRule,
    type ProviderTurnApproval,
    type ProviderTurnBlockPlan,
    resolveLaneContext,
    resolveToolLanes,
} from "../../../kernel"
import { approvalInteractionId } from "../../../tools/approval-interaction"
import { commandWorkspaceHint } from "../../../tools/handlers/command-workdirectory"
import type { ToolExecutorCoordinator } from "../../../tools/ToolExecutorCoordinator"
import type { PlannedProviderTool } from "../../provider/service/ProviderRequest"
import type { ToolAdmissionSnapshot } from "../ToolAdmissionRegistry"
import { isAwayFeedbackTool } from "./AwayToolPolicy"

/** The block plan fields a tool decides before admission, named on the kernel contract both executors share. */
type PlannedTool = Pick<ProviderTurnBlockPlan, "attempt" | "lanes" | "turnEnding" | "approval" | "disposition"> &
    Pick<PlannedProviderTool, "todoRevision" | "explicitRefusal">

function riskFacts(
    block: ToolUse,
    admission: Extract<ReturnType<ToolExecutorCoordinator["prepareAdmission"]>, { outcome: "admitted" }>,
): Record<string, string | number | boolean> {
    const facts: Record<string, string | number | boolean> = { toolName: block.name }
    const scope = admission.scope
    if (scope?.isExternalPath !== undefined) facts.isExternalPath = scope.isExternalPath
    if (scope?.readsPreviewFile) facts.readsPreviewFile = true
    if (scope?.awayCommand !== undefined) facts.awayCommand = scope.awayCommand
    if (scope?.isSafeCommand !== undefined) facts.isSafeCommand = scope.isSafeCommand
    if (scope?.isToolAutoApproveEnabled !== undefined) facts.isToolAutoApproveEnabled = scope.isToolAutoApproveEnabled
    if (scope?.filesystemAction !== undefined) facts.filesystemAction = scope.filesystemAction
    if (scope?.filesystemOverwrite !== undefined) facts.filesystemOverwrite = scope.filesystemOverwrite
    if (admission.inheritsApproval !== undefined) facts.inheritsApproval = admission.inheritsApproval
    return facts
}

const GENERIC_APPROVAL_RULES: readonly DialogActionRule[] = [
    { actionId: "approve", payloadPolicy: "draft" },
    { actionId: "reject", payloadPolicy: "draft" },
]

/**
 * Action rules of a manual approval. A specialized approval such as NEW_TASK
 * takes its rules from its own interaction definition, so Start New Task
 * carries no payload and leaves the unsent draft for the successor.
 */
function approvalActionRules(ask: string | undefined): readonly DialogActionRule[] {
    const specialized = specializedToolApprovalKind(ask)
    if (!specialized) return GENERIC_APPROVAL_RULES
    return getInteraction(specialized).actions.map((action) => ({ actionId: action.type, payloadPolicy: action.payloadPolicy }))
}

function approval(
    block: ToolUse,
    result: ReturnType<ToolExecutorCoordinator["prepareAdmission"]>,
    aiApproverAvailable: boolean,
    ownsInteractionConfirmation: boolean,
): ProviderTurnApproval {
    if (result.outcome === "rejected" || ownsInteractionConfirmation) return { kind: "none" }
    if (result.decision.kind === "none")
        return { kind: "none", ...(result.scope?.awayCommand === "workspace" ? { awayCommand: true as const } : {}) }
    const interactionId = approvalInteractionId(block.dline_tid)
    if (result.decision.kind === "automatic" || (result.decision.kind === "ai_approver" && aiApproverAvailable)) {
        return {
            kind: "automatic",
            interactionId,
            policyRevision: 0,
            riskFacts: riskFacts(block, result),
        }
    }
    return {
        kind: "manual",
        interactionId,
        presentationRef: result.presentation?.body ?? JSON.stringify(block.params),
        ...(result.presentation?.ask === undefined ? {} : { presentationAsk: result.presentation.ask }),
        ...(typeof block.ts === "number" ? { presentationRow: block.ts } : {}),
        ...(result.presentation?.commandWorkingDirectory === undefined
            ? {}
            : { presentationWorkingDirectory: result.presentation.commandWorkingDirectory }),
        actionRules: approvalActionRules(result.presentation?.ask),
        ...(result.scope?.awayCommand === "external" ? { externalCommand: true as const } : {}),
    }
}

/** Bind before the first await, not when a queued or restored invocation eventually runs. */
export async function planProviderTool(
    coordinator: ToolExecutorCoordinator,
    tool: ToolUse,
    readSnapshot: (block: ToolUse, cwd?: string) => ToolAdmissionSnapshot | Promise<ToolAdmissionSnapshot>,
    directory?: string,
    scope?: { readonly port: ExplicitInstructionConsumePort; readonly claimed: Set<string> },
): Promise<PlannedProviderTool> {
    // Parallel snapshot reads can finish out of order. Only the first call may propose use of a one-shot grant.
    const options = { port: scope?.port, duplicate: scope?.claimed.has(tool.name) }
    scope?.claimed.add(tool.name)
    if (!directory) return planProductionTool(coordinator, tool, await readSnapshot(tool), options)
    const bindCommand =
        tool.name === DlineDefaultTool.BASH &&
        tool.params.workdirectory === undefined &&
        tool.params.command &&
        !commandWorkspaceHint(tool.params.command)
    const effective = bindCommand ? { ...tool, params: { ...tool.params, workdirectory: directory } } : tool
    const snapshot = await readSnapshot(effective, directory)
    const plan = planProductionTool(
        coordinator,
        effective,
        { ...snapshot, cwd: directory, usesCommandDefault: tool.name === DlineDefaultTool.BASH },
        options,
    )
    return { ...plan, workingDirectory: directory, ...(bindCommand ? { executionInput: effective.params } : {}) }
}

/** Plan one tool from value-only admission facts without canonical target I/O. */
export function planProductionTool(
    coordinator: ToolExecutorCoordinator,
    block: ToolUse,
    snapshot: ToolAdmissionSnapshot,
    options: {
        readonly aiApproverAvailable?: boolean
        readonly port?: ExplicitInstructionConsumePort
        readonly duplicate?: boolean
    } = {},
): PlannedTool {
    if (snapshot.awayActive && isAwayFeedbackTool(block.name))
        return {
            attempt: randomUUID(),
            lanes: [],
            turnEnding: true,
            approval: { kind: "none" },
            disposition: "away_feedback_only",
        }
    const gate = checkExplicitTool(block.name, options.port, "inspect")
    if (!gate.ok || (gate.authorization && (options.duplicate || block.isNativeToolCall))) {
        // Only the paired failure is scheduled. It must not hold a lane or end a sibling's turn.
        return {
            attempt: randomUUID(),
            lanes: [],
            turnEnding: false,
            approval: { kind: "none" },
            explicitRefusal: !gate.ok
                ? gate.code
                : options.duplicate
                  ? "explicit_instruction_duplicate"
                  : "explicit_instruction_invalid_format",
        }
    }
    const preflight = coordinator.prepareAdmission(block, snapshot, async () => undefined)
    return {
        attempt: randomUUID(),
        ...(block.name === DlineDefaultTool.CHANGE_TODO_LIST ? { todoRevision: snapshot.todoRevision } : {}),
        lanes: preflight.outcome === "admitted" ? preflight.lanes : resolveToolLanes(block.name, resolveLaneContext(block)),
        turnEnding: isTurnEndingToolUse(block),
        approval: approval(
            block,
            preflight,
            options.aiApproverAvailable === true,
            coordinator.ownsInteractionConfirmation(block.name),
        ),
    }
}
