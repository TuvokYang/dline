import path from "node:path"
import { isTaskReadScopePath } from "@core/artifacts/runtime"
import type { ToolUse } from "@core/assistant-message"
import { isPreviewRead, parsePreviewRead, parsePreviewRender } from "@core/preview/PreviewCall"
import { formatResponse } from "@core/prompts/responses"
import { getTaskTempDirectory } from "@core/storage/task-temp"
import type { AutoApprovalSettings, FilesystemApprovalAction } from "@shared/AutoApprovalSettings"
import { type BrowserAction, browserActions, type UiAsk, type UiSayTool } from "@shared/ExtensionMessage"
import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import { DlineDefaultTool } from "@shared/tools"
import { CanonicalPathBoundary, isPathInsideRoot } from "@/core/workspace/CanonicalPathBoundary"
import { normalizeWorkspaceRelativeInputPath } from "@/core/workspace/utils/normalizeWorkspaceRelativeInputPath"
import { parseWorkspaceInlinePath } from "@/core/workspace/utils/parseWorkspaceInlinePath"
import type { McpServerAvailability } from "@/services/mcp/connection-error"
import { DlineRuntimeFileManager } from "@/services/runtime-files/DlineRuntimeFileManager"
import { PATCH_MARKERS } from "@/shared/Patch"
import { type ConfigurableCeilings, type PermissionScopeContext, resolveLaneContext, type ToolLaneContext } from "../../kernel"
import { type ApprovedFilesystemCall, filesystemPaths, parseFilesystemCall } from "../../tools/filesystem/FilesystemCall"
import { samePath } from "../../tools/filesystem/FilesystemTree"
import type { FilesystemOperationRequest } from "../../tools/filesystem/types"
import { parseCommandExecutionOptions } from "../../tools/handlers/command-execution-options"
import { commandWorkspaceHint } from "../../tools/handlers/command-workdirectory"
import { parseFollowup } from "../../tools/utils/FollowupQuestion"
import { findReplaceTextFiles } from "../../tools/utils/replace-text-files"
import { declaresWritePath, resolveToolPathParam } from "../../tools/utils/tool-path-params"
import {
    admitToolCall,
    rejectToolCall,
    type ToolApprovalPresentation,
    type ToolPreflightAdmission,
    type ToolPreflightResult,
} from "./ToolPreflight"

/** Frozen, value-only inputs available while preparing one admission. */
export interface ToolAdmissionSnapshot {
    taskId: string
    readonly todoRevision?: number
    cwd: string
    workspaceRoots: readonly string[]
    workspaceRootEntries?: readonly { name: string; path: string }[]
    primaryWorkspaceRoot?: string
    isMultiRootEnabled?: boolean
    settings: AutoApprovalSettings
    blanket: { yoloMode?: boolean; approveAll?: boolean }
    inheritsApproval?: boolean
    mcpToolAutoApprove?: boolean
    /** Blocking MCP connectivity state decided before any approval is requested. */
    mcpServerUnavailable?: McpServerAvailability
    awayActive?: boolean
    awayCommandScope?: "workspace" | "external"
    usesCommandDefault?: boolean
    terminalExecutionMode?: "vscodeTerminal" | "backgroundExec"
}

/** Inputs supplied by the coordinator for one registered handler. */
export interface RegisteredToolAdmissionInput<T> {
    canonicalToolName: DlineDefaultTool
    block: ToolUse
    description: string
    snapshot: ToolAdmissionSnapshot
    /** Live settings snapshot used only to refresh the approval decision. */
    snapshotProvider?: () => ToolAdmissionSnapshot
    /** Tool-specific payload already frozen before approval. */
    presentation?: ToolApprovalPresentation
    run: (filesystem?: ApprovedFilesystemCall) => Promise<T>
}

type RequiredParameter = string | readonly string[]

/** Required input fields that can be checked without touching the target. */
const REQUIRED_PARAMETERS: Partial<Record<DlineDefaultTool, readonly RequiredParameter[]>> = {
    [DlineDefaultTool.ATTEMPT]: ["result"],
    [DlineDefaultTool.BASH]: ["command", "requires_approval"],
    [DlineDefaultTool.KILL_COMMAND]: ["function_id"],
    [DlineDefaultTool.FILE_EDIT]: ["diff"],
    [DlineDefaultTool.FILE_READ]: ["path"],
    [DlineDefaultTool.FILE_NEW]: ["content"],
    [DlineDefaultTool.SEARCH]: ["path", "regex"],
    [DlineDefaultTool.LIST_FILES]: ["path"],
    [DlineDefaultTool.LIST_CODE_DEF]: ["path"],
    [DlineDefaultTool.BROWSER]: ["action"],
    [DlineDefaultTool.MCP_USE]: ["server_name", "tool_name"],
    [DlineDefaultTool.MCP_ACCESS]: ["server_name", "uri"],
    [DlineDefaultTool.NEW_TASK]: ["task", "context"],
    [DlineDefaultTool.MAKE_PLAN]: ["response"],
    [DlineDefaultTool.WORKING_RESPOND]: ["response"],
    [DlineDefaultTool.QNA_RESPOND]: ["response"],
    [DlineDefaultTool.GENERATE_REPORT]: ["title", "content"],
    [DlineDefaultTool.WEB_FETCH]: ["url"],
    [DlineDefaultTool.WEB_SEARCH]: ["query"],
    [DlineDefaultTool.SUMMARIZE_TASK]: ["context"],
    [DlineDefaultTool.NEW_RULE]: ["content"],
    [DlineDefaultTool.APPLY_PATCH]: ["input"],
    [DlineDefaultTool.GENERATE_EXPLANATION]: ["title"],
    [DlineDefaultTool.LOAD_MCP]: ["name"],
    [DlineDefaultTool.LOAD_SKILL]: ["name"],
    [DlineDefaultTool.LOAD_WORKFLOW]: ["name"],
    [DlineDefaultTool.USE_SUBAGENT]: ["task"],
    [DlineDefaultTool.USE_SUBAGENTS]: ["subagents"],
    [DlineDefaultTool.SPAWN_TASK]: ["task", "mode"],
    [DlineDefaultTool.CHANGE_TODO_LIST]: ["new_plan"],
    [DlineDefaultTool.REPORT_BUG]: ["title", "what_happened", "steps_to_reproduce", "api_request_output", "additional_context"],
    [DlineDefaultTool.FIND_REFERENCES]: ["file_path", "line", "character"],
    [DlineDefaultTool.RENAME]: ["file_path", "line", "character", "new_name"],
    [DlineDefaultTool.REPLACE_TEXT]: ["file_pattern", "find", "replace"],
    [DlineDefaultTool.PHASE_REPORT]: ["response"],
    [DlineDefaultTool.GENERATE_IMAGE]: ["prompt"],
    [DlineDefaultTool.FILESYSTEM_OPERATION]: ["operation", "path", "access", "is_safe", "scope", "requires_approval"],
}

/** Presentation tool names accepted by the existing generic tool renderer. */
const PRESENTATION_TOOLS: Partial<Record<DlineDefaultTool, UiSayTool["tool"]>> = {
    [DlineDefaultTool.FILE_EDIT]: "editedExistingFile",
    [DlineDefaultTool.FILE_READ]: "readFile",
    [DlineDefaultTool.FILE_NEW]: "newFileCreated",
    [DlineDefaultTool.SEARCH]: "searchFiles",
    [DlineDefaultTool.LIST_FILES]: "listFilesTopLevel",
    [DlineDefaultTool.LIST_CODE_DEF]: "listCodeDefinitionNames",
    [DlineDefaultTool.WEB_FETCH]: "webFetch",
    [DlineDefaultTool.WEB_SEARCH]: "webSearch",
    [DlineDefaultTool.SUMMARIZE_TASK]: "summarizeTask",
    [DlineDefaultTool.NEW_RULE]: "newFileCreated",
    [DlineDefaultTool.APPLY_PATCH]: "editedExistingFile",
    [DlineDefaultTool.LOAD_MCP]: "loadCapability",
    [DlineDefaultTool.LOAD_SKILL]: "useSkill",
    [DlineDefaultTool.LOAD_WORKFLOW]: "loadCapability",
    [DlineDefaultTool.FIND_REFERENCES]: "findReferences",
    [DlineDefaultTool.RENAME]: "renameSymbol",
    [DlineDefaultTool.REPLACE_TEXT]: "replaceText",
    [DlineDefaultTool.CHANGE_TODO_LIST]: "focusChainChanged",
    [DlineDefaultTool.WORKING_RESPOND]: "actModeRespond",
    [DlineDefaultTool.PHASE_REPORT]: "statusUpdate",
    [DlineDefaultTool.KILL_COMMAND]: "killCommand",
    [DlineDefaultTool.GENERATE_IMAGE]: "generateImage",
    [DlineDefaultTool.FILESYSTEM_OPERATION]: "filesystemOperation",
}

function parameterValue(block: ToolUse, name: string): unknown {
    return (block.params as Record<string, unknown> | undefined)?.[name]
}

function hasValue(value: unknown): boolean {
    return value !== undefined && value !== null && (typeof value !== "string" || value.trim().length > 0)
}

function validateParameters(block: ToolUse, toolName: DlineDefaultTool, snapshot: ToolAdmissionSnapshot): string | undefined {
    if (toolName === DlineDefaultTool.ASK && !parseFollowup(block.params)) return formatResponse.invalidFollowup()
    if (toolName === DlineDefaultTool.FILESYSTEM_OPERATION) {
        const call = resolveFilesystemCall(block, snapshot)
        if ("invalid" in call) return formatResponse.filesystemInvalid(call.invalid)
    }
    if (
        (toolName === DlineDefaultTool.PREVIEW &&
            !(isPreviewRead(block.params) ? parsePreviewRead(block.params) : parsePreviewRender(block.params))) ||
        (toolName === DlineDefaultTool.LEGACY_READ_PREVIEW && !parsePreviewRead(block.params))
    ) {
        return formatResponse.previewError("invalid_input")
    }
    if (declaresWritePath(toolName)) {
        const resolution = resolveToolPathParam(block.params)
        if (resolution.error) return resolution.error
        if (!resolution.param) return `Missing required parameter 'path' for tool '${block.name}'.`
    }

    for (const requirement of REQUIRED_PARAMETERS[toolName] ?? []) {
        const alternatives = typeof requirement === "string" ? [requirement] : requirement
        if (!alternatives.some((name) => hasValue(parameterValue(block, name)))) {
            if (toolName === DlineDefaultTool.MCP_USE || toolName === DlineDefaultTool.MCP_ACCESS) {
                return formatResponse.missingToolParameterError(alternatives[0])
            }
            return `Missing required parameter '${alternatives.join("' or '")}' for tool '${block.name}'.`
        }
    }

    if (toolName === DlineDefaultTool.BASH) {
        const requiresApproval = String(parameterValue(block, "requires_approval")).toLowerCase()
        if (requiresApproval !== "true" && requiresApproval !== "false") {
            return `Invalid parameter 'requires_approval' for tool '${block.name}': expected true or false.`
        }
    }

    if (toolName === DlineDefaultTool.SPAWN_TASK) {
        const mode = parameterValue(block, "mode")
        if (mode !== "plan" && mode !== "act") {
            return `Invalid parameter 'mode' for tool '${block.name}': expected plan or act.`
        }
    }

    if (toolName === DlineDefaultTool.BROWSER) {
        const action = parameterValue(block, "action") as BrowserAction | undefined
        if (!action || !browserActions.includes(action)) {
            return `Invalid parameter 'action' for tool '${block.name}'.`
        }
        const requiredByAction: Partial<Record<BrowserAction, string>> = {
            launch: "url",
            click: "coordinate",
            type: "text",
        }
        const required = requiredByAction[action]
        if (required && !hasValue(parameterValue(block, required))) {
            return `Missing required parameter '${required}' for browser action '${action}'.`
        }
    }

    return undefined
}

function declaredPaths(block: ToolUse, toolName?: DlineDefaultTool): string[] {
    if (toolName === DlineDefaultTool.LEGACY_READ_PREVIEW) return []
    if (toolName === DlineDefaultTool.PREVIEW) return !isPreviewRead(block.params) && block.params.path ? [block.params.path] : []
    const params = block.params as Record<string, unknown> | undefined
    if (toolName === DlineDefaultTool.FILESYSTEM_OPERATION) {
        const call = parseFilesystemCall(block.params)
        return "invalid" in call ? [] : filesystemPaths(call.request)
    }
    if (toolName && declaresWritePath(toolName)) {
        const resolution = resolveToolPathParam(block.params)
        return resolution.param ? [resolution.param.value] : []
    }
    if (toolName === DlineDefaultTool.APPLY_PATCH && typeof params?.input === "string") {
        const paths: string[] = []
        for (const line of params.input.split("\n")) {
            for (const marker of [PATCH_MARKERS.ADD, PATCH_MARKERS.UPDATE, PATCH_MARKERS.DELETE, PATCH_MARKERS.MOVE]) {
                if (!line.startsWith(marker)) continue
                const candidate = line.slice(marker.length).trim()
                if (candidate) paths.push(candidate)
                break
            }
        }
        return [...new Set(paths)]
    }
    const candidate =
        toolName === DlineDefaultTool.BASH
            ? params?.workdirectory
            : toolName === DlineDefaultTool.REPLACE_TEXT
              ? params?.file_pattern
              : (params?.path ?? params?.file_path)
    return typeof candidate === "string" && candidate.trim() ? [candidate] : []
}

function declaredPath(block: ToolUse, toolName?: DlineDefaultTool): string | undefined {
    return declaredPaths(block, toolName)[0]
}

function resolveLexicalPath(candidate: string | undefined, snapshot: ToolAdmissionSnapshot): string | undefined {
    if (!candidate) return undefined
    const normalizedInput = normalizeWorkspaceRelativeInputPath(candidate)
    if (snapshot.isMultiRootEnabled) {
        const { workspaceHint, relPath } = parseWorkspaceInlinePath(normalizedInput)
        const normalizedPath = normalizeWorkspaceRelativeInputPath(relPath)
        if (path.isAbsolute(normalizedPath)) return path.resolve(normalizedPath)

        const roots = snapshot.workspaceRootEntries?.length
            ? snapshot.workspaceRootEntries
            : snapshot.workspaceRoots.map((workspaceRoot) => ({
                  name: path.basename(workspaceRoot),
                  path: workspaceRoot,
              }))
        let root = workspaceHint ? roots.find((candidateRoot) => candidateRoot.name === workspaceHint) : undefined
        if (!root && workspaceHint) {
            root = roots.find(
                (candidateRoot) => candidateRoot.path === workspaceHint || candidateRoot.path.includes(workspaceHint),
            )
        }
        return path.resolve(root?.path ?? snapshot.cwd, normalizedPath)
    }
    return path.isAbsolute(normalizedInput) ? path.resolve(normalizedInput) : path.resolve(snapshot.cwd, normalizedInput)
}

function commandTarget(block: ToolUse, snapshot: ToolAdmissionSnapshot): string {
    const command = parameterValue(block, "command")
    const hint = typeof command === "string" && snapshot.isMultiRootEnabled ? commandWorkspaceHint(command)?.[1] : undefined
    const requested = declaredPath(block, DlineDefaultTool.BASH) ?? (hint ? `@${hint}:.` : undefined)
    return resolveLexicalPath(requested, snapshot) ?? snapshot.cwd
}

function resolvedTargets(block: ToolUse, tool: DlineDefaultTool, snapshot: ToolAdmissionSnapshot): string[] {
    if (tool === DlineDefaultTool.BASH) return [commandTarget(block, snapshot)]
    return declaredPaths(block, tool)
        .map((candidate) => resolveLexicalPath(candidate, snapshot))
        .filter((candidate): candidate is string => candidate !== undefined)
}

function filesystemPath(value: string, snapshot: ToolAdmissionSnapshot): string | undefined {
    const { workspaceHint, relPath } = parseWorkspaceInlinePath(value)
    if (workspaceHint !== undefined) {
        const entries = snapshot.workspaceRootEntries?.length
            ? snapshot.workspaceRootEntries
            : workspaceRoots(snapshot).map((root) => ({ name: path.basename(root), path: root }))
        if (
            !snapshot.isMultiRootEnabled ||
            entries.filter((root) => root.name === workspaceHint || root.path === workspaceHint).length !== 1 ||
            !relPath ||
            path.isAbsolute(normalizeWorkspaceRelativeInputPath(relPath))
        ) {
            return undefined
        }
    }
    const candidate = normalizeWorkspaceRelativeInputPath(relPath)
    if (process.platform === "win32" && /^[a-z]:($|[^/\\])/i.test(candidate)) return undefined
    const absolute = resolveLexicalPath(value, snapshot)
    if (!absolute || !path.basename(absolute)) return undefined
    if (process.platform === "win32") {
        if (/^[\\/]{2}[.?][\\/]/.test(absolute)) return undefined
        const segments = absolute.slice(path.parse(absolute).root.length).split(path.sep)
        if (segments.some((part) => /[<>:"|?*]|[. ]$|^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])([.]|$)/i.test(part))) {
            return undefined
        }
    }
    return absolute
}

function resolveFilesystemCall(block: ToolUse, snapshot: ToolAdmissionSnapshot) {
    const call = parseFilesystemCall(block.params)
    if ("invalid" in call) return call
    const source = filesystemPath(call.request.path, snapshot)
    if (!source) return { invalid: "path" } as const
    if (!("destinationPath" in call.request)) return { ...call, request: { ...call.request, path: source } }
    const destinationPath = filesystemPath(call.request.destinationPath, snapshot)
    if (!destinationPath) return { invalid: "destination_path" } as const
    return { ...call, request: { ...call.request, path: source, destinationPath } }
}

function filesystemAction(
    operation: FilesystemOperationRequest["operation"],
    targets: readonly string[],
): FilesystemApprovalAction {
    return operation === "move" && samePath(path.dirname(targets[0]), path.dirname(targets[1])) ? "rename" : operation
}

function workspaceRoots(snapshot: ToolAdmissionSnapshot): readonly string[] {
    return snapshot.workspaceRoots.length > 0 ? snapshot.workspaceRoots : [snapshot.cwd]
}

/**
 * Roots whose contents count as project files for permission scope.
 *
 * The current task's temp directory holds the task's own command logs and scratch files, so reading,
 * searching, or writing there is project work rather than an external access.
 */
function projectRoots(snapshot: ToolAdmissionSnapshot): readonly string[] {
    const roots = workspaceRoots(snapshot)
    const taskTempRoot = resolveTaskTempRoot(snapshot.taskId)
    return taskTempRoot ? [...roots, taskTempRoot] : roots
}

function resolveTaskTempRoot(taskId: string): string | undefined {
    try {
        return getTaskTempDirectory(taskId)
    } catch {
        // A snapshot without a valid task identity has no task temp directory to trust.
        return undefined
    }
}

function isTrustedTaskRead(toolName: DlineDefaultTool, absolutePath: string, snapshot: ToolAdmissionSnapshot): boolean {
    return (
        toolName === DlineDefaultTool.FILE_READ &&
        (DlineRuntimeFileManager.isManagedPath(absolutePath) || isTaskReadScopePath(snapshot.taskId, absolutePath))
    )
}

function resolveScopeContext(
    block: ToolUse,
    toolName: DlineDefaultTool,
    snapshot: ToolAdmissionSnapshot,
): PermissionScopeContext {
    if (toolName === DlineDefaultTool.FILESYSTEM_OPERATION) {
        const call = resolveFilesystemCall(block, snapshot)
        if ("invalid" in call) return { isExternalPath: true, isToolAutoApproveEnabled: false }
        const roots = workspaceRoots(snapshot)
        const targets = filesystemPaths(call.request)
        const isExternalPath =
            call.declaredScope === "external" || targets.some((target) => !roots.some((root) => isPathInsideRoot(target, root)))
        return {
            isExternalPath,
            // In the workspace, a risk warning is not a request for separate confirmation.
            isToolAutoApproveEnabled: !call.requiresApproval && (!isExternalPath || call.isSafe),
            filesystemAction: filesystemAction(call.request.operation, targets),
            filesystemOverwrite: "overwrite" in call.request && call.request.overwrite === true,
        }
    }
    const roots = projectRoots(snapshot)
    const absolutePaths = resolvedTargets(block, toolName, snapshot)
    const requiresApproval = String(parameterValue(block, "requires_approval") ?? "").toLowerCase() === "true"
    const awayCommand = toolName === DlineDefaultTool.BASH && snapshot.awayActive ? snapshot.awayCommandScope : undefined
    return {
        isExternalPath:
            awayCommand !== undefined
                ? awayCommand === "external"
                : absolutePaths.some(
                      (absolutePath) =>
                          !isTrustedTaskRead(toolName, absolutePath, snapshot) &&
                          !roots.some((root) => isPathInsideRoot(absolutePath, root)),
                  ),
        ...(toolName === DlineDefaultTool.PREVIEW && (block.params.path || isPreviewRead(block.params))
            ? { readsPreviewFile: true }
            : {}),
        ...(toolName === DlineDefaultTool.PREVIEW && !isPreviewRead(block.params) ? { inlinePreview: true } : {}),
        ...(awayCommand === undefined ? {} : { awayCommand }),
        ...(snapshot.usesCommandDefault ? { usesCommandDefault: true } : {}),
        isSafeCommand: toolName === DlineDefaultTool.BASH ? !requiresApproval : false,
        isToolAutoApproveEnabled: resolveToolAutoApprove(toolName, snapshot),
    }
}

/**
 * Per-tool exceptions to a scope's auto-approval toggle. Blanket grants (YOLO,
 * approve all) still apply. `spawn_task` shares the subagent scope, but its
 * contract requires the user to approve every new peer task, so the "Read
 * project files" toggle that admits read-only subagents never admits it.
 */
function resolveToolAutoApprove(toolName: DlineDefaultTool, snapshot: ToolAdmissionSnapshot): boolean | undefined {
    if (toolName === DlineDefaultTool.MCP_USE) return snapshot.mcpToolAutoApprove === true
    if (toolName === DlineDefaultTool.SPAWN_TASK) return false
    return undefined
}

const canonicalPathBoundary = new CanonicalPathBoundary()

interface ConfirmedScopeContext {
    scope: PermissionScopeContext
    canonicalPaths: string[]
    confirmationFailed: boolean
}

export type RegisteredToolBoundaryReview =
    | {
          readonly outcome: "approved"
          readonly canonicalPaths: readonly string[]
          readonly filesystem?: ApprovedFilesystemCall
      }
    | { readonly outcome: "rejected"; readonly code: "canonicalization_failed" | "scope_widened" | "filesystem_action_changed" }

export class ToolBoundaryReviewError extends Error {
    constructor(readonly code: Extract<RegisteredToolBoundaryReview, { outcome: "rejected" }>["code"]) {
        super(code)
        this.name = "ToolBoundaryReviewError"
    }
}

/**
 * Tools whose final write set is discovered while they execute.
 *
 * Their declared path still identifies the target the call addresses, so it
 * classifies the permission scope. What it cannot do is enumerate the files
 * they will touch, so they never contribute canonical write-path lanes and
 * fall back to the conservative fan-out lane instead.
 */
const _DYNAMIC_WRITE_FANOUT_TOOLS = new Set<DlineDefaultTool>([DlineDefaultTool.REPLACE_TEXT, DlineDefaultTool.RENAME])

async function confirmScopeContext(
    block: ToolUse,
    toolName: DlineDefaultTool,
    snapshot: ToolAdmissionSnapshot,
): Promise<ConfirmedScopeContext> {
    const lexical = resolveScopeContext(block, toolName, snapshot)
    // `rename` edits whatever the language server resolves while it runs, so its
    // declared file identifies the target it is charged to but not its write set.
    const anchorIsNotTheWriteSet = toolName === DlineDefaultTool.RENAME
    let absolutePaths: string[]
    try {
        if (toolName === DlineDefaultTool.REPLACE_TEXT) {
            const filePattern = parameterValue(block, "file_pattern")
            absolutePaths =
                typeof filePattern === "string" && filePattern.trim() ? await findReplaceTextFiles(snapshot.cwd, filePattern) : []
        } else {
            absolutePaths = resolvedTargets(block, toolName, snapshot)
        }
    } catch {
        return { scope: { ...lexical, isExternalPath: true }, canonicalPaths: [], confirmationFailed: true }
    }
    if (absolutePaths.length === 0) return { scope: lexical, canonicalPaths: [], confirmationFailed: false }

    const reviewed = await canonicalPathBoundary.review({ targets: absolutePaths, roots: projectRoots(snapshot) })
    if (reviewed.outcome === "failed") {
        return { scope: { ...lexical, isExternalPath: true }, canonicalPaths: [], confirmationFailed: true }
    }
    return {
        scope: {
            ...lexical,
            isExternalPath: reviewed.canonicalTargets.some(
                (canonicalPath) =>
                    !isTrustedTaskRead(toolName, canonicalPath, snapshot) &&
                    !reviewed.canonicalRoots.some((root) => isPathInsideRoot(canonicalPath, root)),
            ),
        },
        // The anchor was canonicalized to classify the scope; reporting it as the
        // write set would understate which files actually need a lane.
        canonicalPaths: anchorIsNotTheWriteSet ? [] : [...reviewed.canonicalTargets],
        confirmationFailed: false,
    }
}

function filesystemPresentation(
    block: ToolUse,
    snapshot: ToolAdmissionSnapshot,
    scope: ApprovedFilesystemCall["scope"],
): FilesystemOperationPresentation | undefined {
    const call = resolveFilesystemCall(block, snapshot)
    if ("invalid" in call) return undefined
    const roots = workspaceRoots(snapshot)
    const [source, destination] = filesystemPaths(call.request).map((target) => {
        const root = roots.find((candidate) => isPathInsideRoot(target, candidate))
        if (!root) return target
        const relative = path.relative(root, target) || "."
        const name = snapshot.workspaceRootEntries?.find((entry) => entry.path === root)?.name ?? path.basename(root)
        return roots.length > 1 ? `@${name}:${relative}` : relative
    })
    return {
        operation: filesystemAction(call.request.operation, filesystemPaths(call.request)),
        entryKind: call.request.entryType,
        source,
        ...(destination ? { destination } : {}),
        scope,
        recursive: "recursive" in call.request && call.request.recursive === true,
        overwrite: "overwrite" in call.request && call.request.overwrite === true,
        destructive: call.destructive,
        isSafe: call.isSafe,
        status: "pending",
    }
}

async function reviewFilesystemCall(block: ToolUse, snapshot: ToolAdmissionSnapshot): Promise<RegisteredToolBoundaryReview> {
    const call = resolveFilesystemCall(block, snapshot)
    if ("invalid" in call) return { outcome: "rejected", code: "canonicalization_failed" }
    const scopeContext = resolveScopeContext(block, DlineDefaultTool.FILESYSTEM_OPERATION, snapshot)
    const scope = scopeContext.isExternalPath ? "external" : "workspace"
    const roots = workspaceRoots(snapshot)
    const reviewed = await canonicalPathBoundary.review({ targets: filesystemPaths(call.request), roots, preserveLeaf: true })
    if (reviewed.outcome === "failed") return { outcome: "rejected", code: "canonicalization_failed" }
    if (scope === "workspace" && reviewed.isExternal) return { outcome: "rejected", code: "scope_widened" }
    if (scopeContext.filesystemAction !== filesystemAction(call.request.operation, reviewed.canonicalTargets)) {
        return { outcome: "rejected", code: "filesystem_action_changed" }
    }
    const presentation = filesystemPresentation(block, snapshot, scope)
    if (!presentation) return { outcome: "rejected", code: "canonicalization_failed" }
    return {
        outcome: "approved",
        canonicalPaths: reviewed.canonicalTargets,
        filesystem: {
            request: call.request,
            scope,
            roots,
            canonicalRoots: reviewed.canonicalRoots,
            targets: reviewed.canonicalTargets,
            presentation,
        },
    }
}

/** Recheck canonical path scope after approval and reject any widening without reopening approval. */
export async function reviewRegisteredToolBoundary(
    block: ToolUse,
    toolName: DlineDefaultTool,
    snapshot: ToolAdmissionSnapshot,
): Promise<RegisteredToolBoundaryReview> {
    if (toolName === DlineDefaultTool.FILESYSTEM_OPERATION) return reviewFilesystemCall(block, snapshot)
    const lexical = resolveScopeContext(block, toolName, snapshot)
    const confirmed = await confirmScopeContext(block, toolName, snapshot)
    if (confirmed.confirmationFailed) return { outcome: "rejected", code: "canonicalization_failed" }
    if (lexical.isExternalPath !== true && confirmed.scope.isExternalPath === true) {
        return { outcome: "rejected", code: "scope_widened" }
    }
    return { outcome: "approved", canonicalPaths: confirmed.canonicalPaths }
}

function approvalAsk(toolName: DlineDefaultTool, block: ToolUse): UiAsk {
    if (toolName === DlineDefaultTool.BASH || toolName === DlineDefaultTool.KILL_COMMAND) return "command"
    if (
        toolName === DlineDefaultTool.MCP_USE ||
        toolName === DlineDefaultTool.MCP_ACCESS ||
        toolName === DlineDefaultTool.MCP_DOCS
    ) {
        return "use_mcp_server"
    }
    if (toolName === DlineDefaultTool.BROWSER && parameterValue(block, "action") === "launch") return "browser_action_launch"
    if (toolName === DlineDefaultTool.NEW_TASK) return "new_task"
    if (toolName === DlineDefaultTool.SPAWN_TASK) return "spawn_task"
    if (toolName === DlineDefaultTool.CHANGE_TODO_LIST) return "change_todo_list"
    if (toolName === DlineDefaultTool.REPORT_BUG) return "report_bug"
    if (toolName === DlineDefaultTool.USE_SUBAGENT || toolName === DlineDefaultTool.USE_SUBAGENTS) return "use_subagents"
    return "tool"
}

function buildPresentation(
    toolName: DlineDefaultTool,
    block: ToolUse,
    description: string,
    notify: boolean,
    snapshot: ToolAdmissionSnapshot,
): ToolApprovalPresentation {
    const ask = approvalAsk(toolName, block)
    if (ask === "command") {
        if (toolName === DlineDefaultTool.KILL_COMMAND) {
            const functionId = parameterValue(block, "function_id")
            return { ask, body: typeof functionId === "string" ? `Terminate command ${functionId}` : description, notify }
        }
        const command = parameterValue(block, "command")
        const workingDirectory = commandTarget(block, snapshot)
        const commandLine = typeof command === "string" ? command : description
        // The directory is its own fact; `body` is the command line only.
        return { ask, body: commandLine, commandWorkingDirectory: workingDirectory, notify }
    }
    if (ask === "browser_action_launch") {
        const url = parameterValue(block, "url")
        return { ask, body: typeof url === "string" ? url : description, notify }
    }
    if (ask === "spawn_task") {
        // Approval details belong to the host, never to provider-supplied extra parameters.
        const { task, mode, context } = block.params
        return { ask, body: JSON.stringify({ task, mode, context }), notify }
    }
    if (ask === "change_todo_list") {
        const plan = parameterValue(block, "new_plan")
        return { ask, body: JSON.stringify({ plan, reason: parameterValue(block, "reason") }), notify }
    }
    if (ask !== "tool") {
        return { ask, body: JSON.stringify(block.params ?? {}), notify }
    }
    if (toolName === DlineDefaultTool.FILESYSTEM_OPERATION) {
        const scope = resolveScopeContext(block, toolName, snapshot).isExternalPath ? "external" : "workspace"
        const filesystemOperation = filesystemPresentation(block, snapshot, scope)
        const body: UiSayTool = { tool: "filesystemOperation", path: filesystemOperation?.source, filesystemOperation }
        return { ask, body: JSON.stringify(body), notify }
    }
    // An unmapped tool gets a neutral card; borrowing another tool's key would render
    // its approval as that tool (a phase report, for instance).
    const target = declaredPath(block, toolName)
    const selected = snapshot.primaryWorkspaceRoot && snapshot.cwd !== snapshot.primaryWorkspaceRoot
    const body: UiSayTool = {
        tool: PRESENTATION_TOOLS[toolName] ?? "genericTool",
        path: (selected ? resolveLexicalPath(target, snapshot) : target) ?? description,
        content: description,
    }
    return { ask, body: JSON.stringify(body), notify }
}

/**
 * Prepare one registered call without touching its target or starting its effect.
 *
 * All values used here come from the finalized call or a frozen settings snapshot.
 * Filesystem, LSP, editor, MCP, browser and network services are intentionally not
 * accepted by this function, so target I/O cannot accidentally enter admission.
 */
export function prepareRegisteredToolAdmission<T>(input: RegisteredToolAdmissionInput<T>): ToolPreflightResult<T> {
    const invalid = validateParameters(input.block, input.canonicalToolName, input.snapshot)
    if (invalid) {
        return rejectToolCall({
            reason: "invalid_parameters",
            message: invalid,
            ...(input.canonicalToolName === DlineDefaultTool.ASK ||
            input.canonicalToolName === DlineDefaultTool.MCP_USE ||
            input.canonicalToolName === DlineDefaultTool.MCP_ACCESS
                ? { presentation: "model_only" as const }
                : {}),
        })
    }
    if (
        (input.canonicalToolName === DlineDefaultTool.MCP_USE || input.canonicalToolName === DlineDefaultTool.MCP_ACCESS) &&
        input.snapshot.mcpServerUnavailable
    ) {
        const serverName = String(parameterValue(input.block, "server_name") ?? "")
        return rejectToolCall({
            reason: "mcp_unavailable",
            message:
                input.snapshot.mcpServerUnavailable === "authorization_required"
                    ? formatResponse.mcpServerAuthorizationFailed(serverName)
                    : formatResponse.mcpServerNotConnected(serverName),
        })
    }
    const presentation =
        input.presentation ??
        buildPresentation(
            input.canonicalToolName,
            input.block,
            input.description,
            input.snapshot.settings.enableNotifications,
            input.snapshot,
        )
    const filesystem =
        input.canonicalToolName === DlineDefaultTool.FILESYSTEM_OPERATION
            ? resolveFilesystemCall(input.block, input.snapshot)
            : undefined
    const baseLaneContext = resolveLaneContext({ ...input.block, name: input.canonicalToolName })
    if (input.canonicalToolName === DlineDefaultTool.FILE_READ) {
        baseLaneContext.readCacheKey = resolveLexicalPath(input.block.params.path, input.snapshot)?.toLowerCase()
    }
    if (input.canonicalToolName === DlineDefaultTool.BASH) {
        const { command, background, timeout } = input.block.params
        baseLaneContext.standaloneTerminal =
            input.snapshot.terminalExecutionMode === "backgroundExec" ||
            parseCommandExecutionOptions(command ?? "", background, timeout).background
    }
    // These are lexical resource keys, not permission evidence. The filesystem lane also excludes aliases and descendants.
    if (filesystem && !("invalid" in filesystem)) baseLaneContext.declaredWritePaths = filesystemPaths(filesystem.request)
    const admissionFor = (
        snapshot: ToolAdmissionSnapshot,
        scope: PermissionScopeContext,
        lanes: ToolLaneContext,
        confirm?: () => Promise<ToolPreflightResult<T>>,
    ): ToolPreflightAdmission<T> => {
        const refreshDecision = () => admissionFor(input.snapshotProvider?.() ?? snapshot, scope, lanes, confirm)
        const run = async () => {
            const boundary = await reviewRegisteredToolBoundary(input.block, input.canonicalToolName, snapshot)
            if (boundary.outcome === "rejected") throw new ToolBoundaryReviewError(boundary.code)
            return input.run(boundary.filesystem)
        }
        return admitToolCall(
            {
                toolName: input.canonicalToolName,
                settings: snapshot.settings,
                ceilings: snapshot.settings.ceilings as ConfigurableCeilings | undefined,
                scope,
                lanes,
                blanket: snapshot.blanket,
                inheritsApproval: filesystem ? false : snapshot.inheritsApproval,
            },
            run,
            presentation,
            confirm,
            refreshDecision,
        )
    }
    const scope = resolveScopeContext(input.block, input.canonicalToolName, input.snapshot)
    const declared = declaredPaths(input.block, input.canonicalToolName)
    // Kept as a pure compatibility hook for callers that still separate planning
    // and decision refresh. Canonical target access is owned by the guarded run.
    const confirm =
        declared.length > 0 || input.canonicalToolName === DlineDefaultTool.REPLACE_TEXT
            ? async () => admissionFor(input.snapshot, scope, baseLaneContext)
            : undefined
    return admissionFor(input.snapshot, scope, baseLaneContext, confirm)
}
