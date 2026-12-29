import type { ToolUse } from "@core/assistant-message"
import { STANDARD_TOOL_SPECS } from "@core/prompts/tools/tool-specs"
import { DlineDefaultTool } from "@shared/tools"
import { Logger } from "@/shared/services/Logger"
import { FocusChainPrompts } from "../focus-chain/prompts"
import { FocusChainDiagnostics, type FocusChainUpdateResult } from "../focus-chain/update-result"
import { normalizeToolExecutionResult, type ToolHandlerResult } from "./ToolExecutionResult"
import type { TaskConfig, TaskInteractionPorts } from "./types/TaskConfig"

/** The checklist owner alone validates, commits, publishes, and observes accepted updates. */
export interface ToolCallSideEffectPort {
    readonly reportProgress?: (progress: string) => Promise<FocusChainUpdateResult | undefined>
}

export function resolveToolCallSideEffects(config: TaskConfig): ToolCallSideEffectPort {
    const report = config.callbacks?.updateFCListFromToolResponse
    return report
        ? { reportProgress: (progress) => (config.todoSource ? report(progress, config.todoSource) : report(progress)) }
        : {}
}

const progressTools = new Set(
    STANDARD_TOOL_SPECS.filter((spec) => spec.parameters?.some((parameter) => parameter.name === "task_progress")).map(
        (spec) => spec.id,
    ),
)

/** A call-local, once-only lifecycle. Feedback never replays the original progress. */
export class ToolCallProgress {
    private committed?: Promise<void>
    private diagnostic?: string
    private readonly signal: AbortSignal

    constructor(
        private readonly config: TaskConfig,
        private readonly block: ToolUse,
        private readonly tool: DlineDefaultTool,
    ) {
        this.signal = config.taskState.operationSignal
    }

    /** Even an unsuccessful call must release its position in the ordered progress queue. */
    private settle(succeeded: boolean, waitForPredecessors = false): Promise<void> {
        const apply = () => this.apply(succeeded)
        this.committed ??= this.config.commitToolProgress ? this.config.commitToolProgress(apply, waitForPredecessors) : apply()
        return this.committed
    }

    private async apply(succeeded: boolean): Promise<void> {
        if (this.tool === DlineDefaultTool.ATTEMPT) {
            if (Object.hasOwn(this.block.params, "task_progress")) {
                this.diagnostic = FocusChainPrompts.ignoredCompletionProgress
                await this.config.callbacks.say("error", FocusChainDiagnostics.ignoredCompletionProgress)
            }
            return
        }
        if (!succeeded || this.signal.aborted || this.block.partial || !progressTools.has(this.tool)) return
        const progress = this.block.params.task_progress
        if (!progress?.trim()) return
        try {
            const result = await resolveToolCallSideEffects(this.config).reportProgress?.(progress)
            if (result?.kind === "failed" || result?.kind === "rejected") this.diagnostic = result.message
        } catch (error) {
            Logger.error(`Failed to apply task_progress from ${this.block.name}`, error instanceof Error ? error : undefined)
            this.diagnostic = FocusChainPrompts.persistenceFailed
            await this.config.callbacks.say("error", FocusChainDiagnostics.persistenceFailed)
        }
    }

    /** A manual question, plan or report succeeds when its dialog is durably admitted, not when its row appears. */
    interactions(port: TaskInteractionPorts): TaskInteractionPorts {
        return {
            open: (request) => {
                if (request.kind !== "followup" && request.kind !== "make_plan" && request.kind !== "generate_report") {
                    return port.open(request)
                }
                return port.open({
                    ...request,
                    afterAdmitted: async () => {
                        await request.afterAdmitted?.()
                        await this.settle(true, true)
                    },
                })
            },
            complete: (request) =>
                port.complete({
                    ...request,
                    afterPresented: async () => {
                        await request.afterPresented?.()
                        // Completion can warn about an unsupported argument, never apply it.
                        await this.settle(false, true)
                    },
                }),
            ...(port.present ? { present: port.present.bind(port) } : {}),
            ...(port.stageCompletion ? { stageCompletion: port.stageCompletion.bind(port) } : {}),
            say: port.say.bind(port),
        }
    }

    async finish(result: ToolHandlerResult): Promise<ToolHandlerResult> {
        const normalized = normalizeToolExecutionResult(result)
        await this.settle(normalized.succeeded === true)
        if (!this.diagnostic) return result
        const content =
            typeof normalized.response === "string" ? [{ type: "text" as const, text: normalized.response }] : normalized.response
        const response = [...content, { type: "text" as const, text: this.diagnostic }]
        return { ...normalized, response }
    }
}
