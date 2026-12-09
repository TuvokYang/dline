import path from "node:path"
import type {
    PermissionOption,
    PermissionOptionKind,
    RequestPermissionRequest,
    RequestPermissionResponse,
} from "@agentclientprotocol/sdk"
import { resolveApprovalKind } from "@core/task/kernel/turn/approval-kind"
import { DlineDefaultTool } from "@shared/tools"
import Mutex from "p-mutex"
import type { AntigravityPermissionEvaluation, AntigravityPermissionPolicyContext } from "./types"

const promptMutex = new Mutex()

const MUTATING_KINDS = new Set(["edit", "delete", "move"])
const READ_OR_SEARCH_KINDS = new Set(["read", "search"])

/** Pick the highest-priority ACP permission option matching preferred kinds, else cancel. */
export function pickPermissionOption(
    options: readonly PermissionOption[],
    preferredKinds: readonly PermissionOptionKind[],
): RequestPermissionResponse {
    for (const kind of preferredKinds) {
        const match = options.find((option) => option.kind === kind)
        if (match) {
            return {
                outcome: {
                    outcome: "selected",
                    optionId: match.optionId,
                },
            }
        }
    }
    return {
        outcome: {
            outcome: "cancelled",
        },
    }
}

/**
 * Mode A strict fail-closed handler: AGY runs as a pure text/reasoning provider while Dline owns all tools,
 * so any local ACP tool permission request is rejected unconditionally.
 */
export function rejectAllAcpPermissions(request: RequestPermissionRequest): RequestPermissionResponse {
    return pickPermissionOption(request.options, ["reject_once", "reject_always"])
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
}

/** Extract all file/directory paths referenced by an ACP `session/request_permission` payload. */
export function extractTargetPaths(request: RequestPermissionRequest): string[] {
    const found = new Set<string>()
    for (const loc of request.toolCall.locations ?? []) {
        if (typeof loc?.path === "string" && loc.path.trim()) {
            found.add(loc.path.trim())
        }
    }

    const rawInput = asRecord(request.toolCall.rawInput)
    if (rawInput) {
        for (const key of ["path", "file_path", "filePath", "target_file", "targetPath", "directory", "cwd"]) {
            const val = rawInput[key]
            if (typeof val === "string" && val.trim()) {
                found.add(val.trim())
            }
        }
        if (Array.isArray(rawInput.paths)) {
            for (const entry of rawInput.paths) {
                if (typeof entry === "string" && entry.trim()) {
                    found.add(entry.trim())
                }
            }
        }
    }

    return [...found]
}

/** Extract the shell command from an ACP `execute` permission request, if available. */
export function extractShellCommand(request: RequestPermissionRequest): string | undefined {
    const rawInput = asRecord(request.toolCall.rawInput)
    if (rawInput) {
        for (const key of ["command", "cmd", "commandLine", "script"]) {
            const val = rawInput[key]
            if (typeof val === "string" && val.trim()) {
                return val.trim()
            }
        }
    }
    if (request.toolCall.kind === "execute" && typeof request.toolCall.title === "string" && request.toolCall.title.trim()) {
        return request.toolCall.title.trim()
    }
    return undefined
}

/** Determine whether a target path lies outside all permitted workspace roots. */
export function isPathExternalToWorkspace(targetPath: string, cwd: string, additionalDirectories?: readonly string[]): boolean {
    const roots = [cwd, ...(additionalDirectories ?? [])].filter((root) => root.trim().length > 0)
    if (roots.length === 0) return true

    const resolvedTarget = path.resolve(cwd, targetPath)
    for (const root of roots) {
        const resolvedRoot = path.resolve(root)
        const normalizedTarget = process.platform === "win32" ? resolvedTarget.toLowerCase() : resolvedTarget
        const normalizedRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot
        const rel = path.relative(normalizedRoot, normalizedTarget)
        if (rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))) {
            return false
        }
    }
    return true
}

/** Map an ACP `ToolKind` onto the corresponding Dline tool identity, or `undefined` when unknown. */
export function mapAcpToolKindToDlineTool(request: RequestPermissionRequest): DlineDefaultTool | undefined {
    switch (request.toolCall.kind) {
        case "read":
            return DlineDefaultTool.FILE_READ
        case "search":
            return DlineDefaultTool.SEARCH
        case "edit":
        case "delete":
        case "move":
            return DlineDefaultTool.FILE_EDIT
        case "execute":
            return DlineDefaultTool.BASH
        case "fetch":
            return DlineDefaultTool.WEB_FETCH
        default:
            return undefined
    }
}

function buildPermissionSummary(request: RequestPermissionRequest, targetPaths: readonly string[], command?: string): string {
    const label = request.toolCall.title?.trim() || request.toolCall.name?.trim() || request.toolCall.kind || "tool"
    const detail = command || targetPaths.join(", ")
    return detail ? `Antigravity ACP [${request.toolCall.kind ?? "other"}]: ${label} (${detail})` : `Antigravity ACP: ${label}`
}

/**
 * Pure policy evaluation mapping an ACP `session/request_permission` request against Dline's
 * `.agentignore`, `CommandPermissionController`, `AutoApprovalSettings`, and `ceilings`.
 */
export function evaluateAcpPermissionPolicy(
    request: RequestPermissionRequest,
    ctx: AntigravityPermissionPolicyContext,
): AntigravityPermissionEvaluation {
    const targetPaths = extractTargetPaths(request)
    const command = extractShellCommand(request)
    const summary = buildPermissionSummary(request, targetPaths, command)
    const kind = request.toolCall.kind ?? "other"
    const ignorePermission = MUTATING_KINDS.has(kind) ? "write" : "read"

    // 1. Hard boundary: `.agentignore` always takes precedence over auto-approve / YOLO switches.
    if (ctx.ignoreController) {
        for (const targetPath of targetPaths) {
            if (!ctx.ignoreController.validateAccess(targetPath, ignorePermission, ctx.cwd)) {
                return {
                    decision: "reject",
                    reason: "agentignore_blocked",
                    summary,
                    targetPaths,
                    command,
                }
            }
        }
        if (kind === "execute" && command) {
            const blockedCommandArg = ctx.ignoreController.validateCommand(command, ctx.cwd)
            if (blockedCommandArg) {
                return {
                    decision: "reject",
                    reason: "agentignore_command_blocked",
                    summary,
                    targetPaths,
                    command,
                }
            }
        }
    }

    // 2. Shell command permission rules (`DLINE_COMMAND_PERMISSIONS`) and safe-command classification.
    let isSafeCommand = false
    if (kind === "execute") {
        if (command && ctx.commandPermissionController) {
            const validation = ctx.commandPermissionController.validateCommand(command)
            if (!validation.allowed) {
                return {
                    decision: "reject",
                    reason: validation.reason ?? "command_denied",
                    summary,
                    targetPaths,
                    command,
                }
            }
            // Only explicit allow-rule matches qualify as safe commands; unconfigured environments stay conservative.
            isSafeCommand = validation.reason !== "no_config"
        }
    }

    // 3. Unknown or non-mapped tool kinds never auto-approve unless blanket switches explicitly permit them,
    //    unless a configured manual_only / unknown policy requires prompting.
    const dlineTool = mapAcpToolKindToDlineTool(request)
    if (!dlineTool) {
        if (ctx.yoloMode || ctx.approveAll) {
            return {
                decision: "auto_allow",
                reason: "blanket_unknown_tool",
                summary,
                targetPaths,
                command,
            }
        }
        return {
            decision: "prompt",
            reason: "unknown_tool_kind",
            summary,
            targetPaths,
            command,
        }
    }

    // Mutating operations with no declared paths must require confirmation unless blanket-approved,
    // because we cannot confirm the write stays inside the workspace.
    const isExternalPath =
        targetPaths.some((p) => isPathExternalToWorkspace(p, ctx.cwd, ctx.additionalDirectories)) ||
        (MUTATING_KINDS.has(kind) && targetPaths.length === 0) ||
        (READ_OR_SEARCH_KINDS.has(kind) &&
            targetPaths.some((p) => isPathExternalToWorkspace(p, ctx.cwd, ctx.additionalDirectories)))

    // 4. Delegate to Dline's canonical resolveApprovalKind with `inheritsApproval: false`
    //    so parent read-level `use_subagent` approval never escalates child writes or commands.
    const approvalDecision = resolveApprovalKind({
        toolName: dlineTool,
        settings: ctx.autoApprovalSettings,
        ceilings: ctx.ceilings ?? ctx.autoApprovalSettings.ceilings,
        context: {
            isExternalPath,
            isSafeCommand,
        },
        inheritsApproval: false,
        blanket: {
            yoloMode: ctx.yoloMode === true,
            approveAll: ctx.approveAll === true,
        },
    })

    if (approvalDecision.kind === "automatic" || approvalDecision.kind === "none") {
        return {
            decision: "auto_allow",
            reason: `scope:${approvalDecision.scope}`,
            summary,
            targetPaths,
            command,
        }
    }

    return {
        decision: "prompt",
        reason: `scope:${approvalDecision.scope}:${approvalDecision.kind}`,
        summary,
        targetPaths,
        command,
    }
}

/**
 * Mode B delegated-subagent ACP permission bridge.
 * Never picks `allow_always` so every future tool call remains governed by live Dline policy.
 * Fails closed (`reject_once`) whenever interactive approval is unavailable (background / batch subagents).
 */
export async function handleDelegatedAcpPermission(
    request: RequestPermissionRequest,
    ctx: AntigravityPermissionPolicyContext,
): Promise<RequestPermissionResponse> {
    const evaluation = evaluateAcpPermissionPolicy(request, ctx)
    if (evaluation.decision === "reject") {
        return pickPermissionOption(request.options, ["reject_once", "reject_always"])
    }
    if (evaluation.decision === "auto_allow") {
        // Strictly select `allow_once` — never `allow_always` — so policy remains enforceable per call.
        return pickPermissionOption(request.options, ["allow_once"])
    }

    const canPromptExplicitly =
        typeof ctx.allowExplicitApproval === "function" ? ctx.allowExplicitApproval() : ctx.allowExplicitApproval
    const promptUser = ctx.promptUser
    if (!canPromptExplicitly || !promptUser) {
        return pickPermissionOption(request.options, ["reject_once", "reject_always"])
    }

    return await promptMutex.withLock(async () => {
        try {
            const approved = await promptUser(evaluation.summary, request)
            return approved
                ? pickPermissionOption(request.options, ["allow_once"])
                : pickPermissionOption(request.options, ["reject_once", "reject_always"])
        } catch {
            return pickPermissionOption(request.options, ["reject_once", "reject_always"])
        }
    })
}
