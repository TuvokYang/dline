import path from "node:path"
import type { ToolUse } from "@core/assistant-message"
import { PreToolUseHookCancellationError } from "@core/hooks/PreToolUseHookCancellationError"
import { formatResponse } from "@core/prompts/responses"
import { isPathInsideRoot } from "@core/workspace/CanonicalPathBoundary"
import type { UiSayTool } from "@shared/ExtensionMessage"
import type { FilesystemOperationPresentation } from "@shared/filesystem-operation"
import { Logger } from "@shared/services/Logger"
import { DlineDefaultTool } from "@shared/tools"
import { isApprovalRowOf } from "../approval-interaction"
import { filesystemAccess } from "../filesystem/FilesystemAccess"
import { type ApprovedFilesystemCall, filesystemPaths } from "../filesystem/FilesystemCall"
import { FilesystemOperationPlanner } from "../filesystem/FilesystemOperationPlanner"
import { FilesystemOperationService } from "../filesystem/FilesystemOperationService"
import { samePath, statEntry } from "../filesystem/FilesystemTree"
import type { FilesystemChange, FilesystemOperationPlan, FilesystemOperationResult } from "../filesystem/types"
import { type ToolHandlerResult, toolSuccess } from "../ToolExecutionResult"
import type { IToolHandler } from "../ToolExecutorCoordinator"
import type { TaskConfig } from "../types/TaskConfig"
import { ToolHookUtils } from "../utils/ToolHookUtils"

type Result = FilesystemOperationResult | { readonly status: "cancelled"; readonly code: "hook_cancelled"; readonly changes: [] }

interface Outcome {
    readonly result: Result
    readonly plan?: FilesystemOperationPlan
}

function counts(result: Result): NonNullable<FilesystemOperationPresentation["counts"]> {
    const total = {
        created: 0,
        removed: 0,
        modified: 0,
        failed: result.status === "partial" ? result.failed.length : Number(result.status === "error"),
        pending: result.status === "partial" ? result.notExecuted.length : 0,
    }
    if (result.status !== "error") {
        for (const change of result.changes) total[change.effect]++
    }
    return total
}

function resultPresentation(call: ApprovedFilesystemCall, { result, plan }: Outcome): FilesystemOperationPresentation {
    // A recursive delete records children before the root. Use the reviewed root, never the first change.
    const entryKind = call.request.operation === "create" ? call.request.entryType : plan?.source?.kind
    const destination = plan?.destination
    const removedDestination =
        destination &&
        result.status !== "error" &&
        result.changes.some((change) => change.effect === "removed" && change.path === destination.path)
            ? destination.kind
            : undefined
    const failureCode = result.status === "error" ? result.code : result.status === "partial" ? result.failed[0]?.code : undefined
    return {
        ...call.presentation,
        entryKind: failureCode === "not_empty" ? "directory" : entryKind,
        removedDestination,
        failureCode,
        status: result.status === "error" ? "failed" : result.status,
        counts: counts(result),
    }
}

function operationRow(filesystemOperation: FilesystemOperationPresentation): UiSayTool {
    return { tool: "filesystemOperation", path: filesystemOperation.source, filesystemOperation }
}

async function presentResult(
    config: TaskConfig,
    ts: number | undefined,
    operation: FilesystemOperationPresentation,
): Promise<void> {
    if (config.isSubagentExecution) return
    try {
        await config.callbacks.say("tool", JSON.stringify(operationRow(operation)), undefined, undefined, false, ts)
    } catch (error) {
        // A presentation failure must not disguise filesystem changes or replace their result.
        Logger.warn("[FilesystemOperationTool] Failed to present result", error)
        if (ts !== undefined && config.messageState.removeTransientClineMessage(ts)) {
            await config.callbacks.postStateToWebview().catch((cause) => Logger.warn("Could not withdraw running row", cause))
        }
    }
}

async function recordEffects(
    config: TaskConfig,
    call: ApprovedFilesystemCall,
    changes: readonly FilesystemChange[],
): Promise<void> {
    if (!changes.length) return
    config.taskState.didEditFile = true
    const { taskFileTracker, fileContextTracker } = config.services
    const lastChanges = new Map<string, FilesystemChange>()
    for (const change of changes) lastChanges.set(change.path, change)

    const lexical = filesystemPaths(call.request)
    const affected = new Set<string>()
    const directories = new Set<string>()
    for (const change of lastChanges.values()) {
        const paths = [change.path]
        call.targets.forEach((target, index) => {
            if (isPathInsideRoot(change.path, target) || isPathInsideRoot(target, change.path)) {
                paths.push(path.resolve(lexical[index], path.relative(target, change.path)))
            }
        })
        for (const entry of paths) {
            const key = entry.toLowerCase()
            if (change.kind === "directory") directories.add(key)
            else affected.add(key)
        }
        if (!call.canonicalRoots.some((root) => isPathInsideRoot(change.path, root))) continue
        if (change.kind === "directory") taskFileTracker.markWorkspaceScanRequired()
        else taskFileTracker.trackModification(change.path)
    }
    const affectedDirectories = [...directories]
    for (const key of config.taskState.fileReadCache.keys()) {
        if (affected.has(key) || affectedDirectories.some((directory) => isPathInsideRoot(key, directory))) {
            config.taskState.fileReadCache.delete(key)
        }
    }
    for (const entry of lastChanges.values()) {
        if (entry.kind !== "file" || entry.effect === "removed") continue
        if (!call.canonicalRoots.some((root) => isPathInsideRoot(entry.path, root))) continue
        try {
            if ((await statEntry(entry.path))?.isFile()) await fileContextTracker.trackFileContext(entry.path, "cline_edited")
        } catch (error) {
            Logger.warn("[FilesystemOperationTool] Failed to track changed file context", error)
        }
    }
}

export class FilesystemOperationToolHandler implements IToolHandler {
    readonly name = DlineDefaultTool.FILESYSTEM_OPERATION

    getDescription(block: ToolUse): string {
        return `[${this.name}: ${block.params.operation ?? ""}]`
    }

    async presentDenial(config: TaskConfig, block: ToolUse): Promise<void> {
        const tid = block.dline_tid
        if (!tid || config.isSubagentExecution) return
        const anchor = config.messageState.clineMessages.find(
            (row) => row.ask === "tool" && isApprovalRowOf(row.interactionId, tid),
        )
        if (!anchor?.text) return
        const operation = (JSON.parse(anchor.text) as UiSayTool).filesystemOperation
        if (operation?.status === "pending") await presentResult(config, anchor.ts, { ...operation, status: "skipped" })
    }

    async execute(config: TaskConfig, block: ToolUse): Promise<ToolHandlerResult> {
        const call = config.approvedFilesystemCall
        if (!call) {
            return {
                response: formatResponse.toolError(formatResponse.filesystemNotApproved()),
                failure: { stage: "authorization", code: "filesystem_not_approved" },
            }
        }
        config.taskState.consecutiveMistakeCount = 0
        let ts = block.ts
        if (!config.isSubagentExecution && !config.taskState.operationSignal.aborted && config.callbacks.holdToolRow) {
            const running = operationRow({ ...call.presentation, status: "running" })
            ts = await config.callbacks.holdToolRow(running, ts).catch((error) => {
                Logger.warn("[FilesystemOperationTool] Failed to present execution", error)
                return block.ts
            })
        }
        // Hook cancellation must publish before teardown; the final result reuses that write.
        let presentation: Promise<void> | undefined
        const present = (outcome: Outcome) => (presentation ??= presentResult(config, ts, resultPresentation(call, outcome)))
        let outcome: Outcome
        try {
            outcome = await this.run(config, block, call, present)
        } catch (error) {
            if (!presentation) await presentResult(config, ts, { ...call.presentation, status: "interrupted" })
            throw error
        }
        const { result } = outcome
        try {
            if (result.status !== "error") await recordEffects(config, call, result.changes)
        } finally {
            await present(outcome)
        }
        const response = formatResponse.filesystemResult(result)
        if (result.status === "completed") return toolSuccess(response)
        const stage =
            result.status === "error" && ["scope_widened", "agentignore_denied"].includes(result.code)
                ? "authorization"
                : "execution"
        const code = "code" in result ? result.code : result.status
        return { response: formatResponse.toolError(response), failure: { stage, code } }
    }

    private async run(
        config: TaskConfig,
        block: ToolUse,
        call: ApprovedFilesystemCall,
        present: (outcome: Outcome) => Promise<void>,
    ): Promise<Outcome> {
        const signal = config.taskState.operationSignal
        const roots = Array.from(new Set([...call.roots, ...call.canonicalRoots]))
        const cancelled = { status: "cancelled", code: "hook_cancelled", changes: [] } as const satisfies Result
        let plan: FilesystemOperationPlan | undefined
        try {
            signal.throwIfAborted()
            const planned = await new FilesystemOperationPlanner().plan(call.request, call.scope, call.roots, {
                allow: filesystemAccess(roots),
                signal,
            })
            if (planned.status === "error") return { result: planned }
            if (planned.plan.targets.some((target, index) => !samePath(target, call.targets[index]))) {
                return { result: { status: "error", path: call.request.path, code: "target_changed" } }
            }
            plan = planned.plan
            signal.throwIfAborted()
            const proceed = await ToolHookUtils.runPreToolUseIfEnabled(config, block, {
                beforeTaskCancellation: () => present({ result: cancelled, plan }),
            })
            if (!proceed) return { result: cancelled, plan }
            const service = new FilesystemOperationService({ moveToTrash: config.callbacks.moveToTrash })
            const result = await service.execute(plan, signal, filesystemAccess(roots))
            return { result, plan }
        } catch (error) {
            if (error instanceof PreToolUseHookCancellationError) return { result: cancelled, plan }
            if (signal.aborted) return { result: { status: "cancelled", changes: [] }, plan }
            throw error
        }
    }
}
