import type { ContentBlock, RequestPermissionRequest, SessionUpdate } from "@agentclientprotocol/sdk"
import { quotaFromDiagnostic, verifyAcpQuota } from "@core/api/providers/antigravity-quota"
import { isQuotaWarningText, type UsageLimitExhaustion } from "@core/api/usage-limit"
import {
    type AntigravityAcpLease,
    antigravityAcpProcessPool,
    applyAcpThoughtLevel,
    extractAcpPromptUsage,
    extractModelsFromConfigOptions,
    extractShellCommand,
    extractTargetPaths,
    handleDelegatedAcpPermission,
    isAuthRequiredError,
    isKeyringLockedText,
    probeAntigravityBinary,
    sanitizeAcpText,
} from "@integrations/antigravity-acp"
import type { ApiProfile } from "@shared/proto/dline/profile"
import { resolveProfileModelId } from "@shared/providers/profile-model-info"
import { resolveProfileReasoningConfig } from "@shared/task-reasoning"
import type { TaskConfig } from "../types/TaskConfig"
import type { AgentBaseConfig } from "./AgentConfigLoader"
import type {
    SubagentExecResult,
    SubagentFinishReason,
    SubagentProgressUpdate,
    SubagentRunnerLike,
    SubagentRunStats,
} from "./SubagentExecutor"
import type { SubagentRunnerOptions } from "./SubagentRunner"

const CANCEL_KILL_GRACE_MS = 2500

export interface AntigravitySubagentRunnerOptions extends SubagentRunnerOptions {
    readonly allowExplicitApproval?: boolean | (() => boolean)
}

function createEmptyStats(): SubagentRunStats {
    return {
        toolCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheWriteTokens: 0,
        cacheReadTokens: 0,
        totalCost: 0,
        currency: "USD",
        contextTokens: 0,
        contextWindow: 1_000_000,
        contextUsagePercentage: 0,
    }
}

function mapAcpKindToUiTool(
    kind: string | undefined,
): "readFile" | "searchFiles" | "editedExistingFile" | "webFetch" | "genericTool" {
    switch (kind) {
        case "read":
            return "readFile"
        case "search":
            return "searchFiles"
        case "edit":
        case "delete":
        case "move":
            return "editedExistingFile"
        case "fetch":
            return "webFetch"
        default:
            return "genericTool"
    }
}

function formatFriendlyError(error: unknown, stderrText: string): string {
    if (isAuthRequiredError(error)) {
        return "Antigravity sign-in is required. Open Antigravity settings and sign in with your Google account."
    }
    const raw = error instanceof Error ? error.message : String(error)
    const sanitized = sanitizeAcpText(raw)
    if (isKeyringLockedText(`${sanitized}\n${stderrText}`)) {
        return "Antigravity could not access your OS keyring. Unlock your keyring or re-authenticate via terminal."
    }
    if (stderrText && !sanitized.includes(stderrText)) {
        return sanitized ? `${sanitized} (${stderrText})` : stderrText
    }
    return sanitized || "Antigravity delegated ACP execution failed."
}

/**
 * Mode B Delegated Subagent runner backed by Antigravity CLI ACP (`agy acp`).
 *
 * Unlike Mode A (pure LLM provider on Dline's XML loop), Mode B delegates tool execution to the
 * Antigravity CLI session while bridging every `session/request_permission` request through Dline's
 * `.agentignore`, `CommandPermissionController`, `AutoApprovalSettings`, `ceilings`, and explicit
 * foreground user confirmation (failing closed whenever non-interactive/background/parallel).
 */
export class AntigravityAcpSubagentRunner implements SubagentRunnerLike {
    private activeLease: AntigravityAcpLease | undefined
    private activeSessionId: string | undefined
    private activeAbortController: AbortController | undefined
    private killTimer: ReturnType<typeof setTimeout> | undefined
    private evicted = false
    private running = false
    private abortRequested = false
    private finishRequested: SubagentFinishReason | undefined

    constructor(
        private readonly baseConfig: TaskConfig,
        private readonly profile: ApiProfile,
        private readonly subagentName = "subagent",
        private readonly agentConfig?: AgentBaseConfig,
        private readonly options: AntigravitySubagentRunnerOptions = {},
    ) {}

    async abort(): Promise<void> {
        this.abortRequested = true
        this.triggerCancel()
    }

    async requestFinish(reason: SubagentFinishReason): Promise<boolean> {
        if (!this.running) return false
        this.finishRequested = reason
        this.triggerCancel()
        return true
    }

    private triggerCancel(): void {
        this.activeAbortController?.abort()
        if (this.activeLease && this.activeSessionId) {
            void this.activeLease.client.cancel(this.activeSessionId)
        }
        if (this.running && !this.killTimer && this.activeLease) {
            const lease = this.activeLease
            this.killTimer = setTimeout(() => {
                if (this.running && !this.evicted) {
                    this.evicted = true
                    void lease.evict()
                }
            }, CANCEL_KILL_GRACE_MS)
            this.killTimer.unref?.()
        }
    }

    async run(prompt: string, onProgress: (update: SubagentProgressUpdate) => void): Promise<SubagentExecResult> {
        const stats = createEmptyStats()
        const antigravityConfig = this.profile.antigravity
        const configuredModelId = resolveProfileModelId(this.profile).trim() || "default"

        const probe = await probeAntigravityBinary(antigravityConfig?.binaryPath)
        if (!probe.found || !probe.binaryPath || !probe.meetsMinVersion) {
            const error = probe.error ?? "Antigravity CLI is unavailable or outdated."
            onProgress({
                runtime: {
                    profileName: this.profile.name,
                    providerId: "antigravity",
                    modelId: configuredModelId,
                    apiFormat: "acp",
                },
                status: "failed",
                error,
                stats,
            })
            return { status: "failed", error, retryable: false, stats }
        }

        const additionalDirectories =
            this.baseConfig.isMultiRootEnabled && this.baseConfig.workspaceManager
                ? this.baseConfig.workspaceManager
                      .getRoots()
                      .map((root) => root.path)
                      .filter((rootPath) => rootPath && rootPath !== this.baseConfig.cwd)
                : []

        const lease = await antigravityAcpProcessPool.acquire({
            binaryPath: probe.binaryPath,
            mode: "delegated_subagent",
            cwd: this.baseConfig.cwd,
            additionalDirectories,
            agentName: antigravityConfig?.agentName ?? this.agentConfig?.name,
            enableSandbox: antigravityConfig?.enableSandbox,
            disableTelemetry: antigravityConfig?.disableTelemetry ?? true,
        })

        const abortController = new AbortController()
        this.activeLease = lease
        this.activeAbortController = abortController
        this.evicted = false
        this.running = true
        this.abortRequested = false
        this.finishRequested = undefined

        const parentSignal = this.options.inheritTaskAbort === false ? undefined : this.baseConfig.taskState?.operationSignal
        const onParentAbort = () => {
            this.abortRequested = true
            this.triggerCancel()
        }
        if (parentSignal) {
            if (parentSignal.aborted) {
                this.abortRequested = true
                abortController.abort()
            } else {
                parentSignal.addEventListener("abort", onParentAbort, { once: true })
            }
        }

        onProgress({
            runtime: {
                profileName: this.profile.name,
                providerId: "antigravity",
                modelId: configuredModelId,
                apiFormat: "acp",
            },
            status: "running",
            stats,
        })

        let unregisterHandlers: (() => void) | undefined
        let sessionId: string | undefined
        let finalText = ""
        // Keep a possible control message off the assistant stream until classified.
        let quotaWarning: string | undefined
        const pendingOutput: Array<{ kind: "thinking" | "assistant_message"; text: string }> = []
        const emitOutput = (kind: "thinking" | "assistant_message", text: string) => {
            if (kind === "assistant_message") finalText += text
            onProgress({
                stats,
                ...(kind === "assistant_message" ? { result: finalText } : {}),
                event: { kind, phase: "delta", text },
            })
        }
        const verifyQuota = () =>
            verifyAcpQuota(quotaWarning, {
                binaryPath: probe.binaryPath,
                modelId: configuredModelId === "default" ? undefined : configuredModelId,
                signal: abortController.signal,
            })
        const quotaFailure = (usageLimit: UsageLimitExhaustion): SubagentExecResult => {
            onProgress({ status: "failed", stats })
            // The parent needs the failed status, not the vendor text or quota details.
            return { status: "failed", retryable: false, usageLimit, stats }
        }

        try {
            if (this.abortRequested) {
                onProgress({ status: "cancelled", result: finalText, stats })
                return { status: "cancelled", result: finalText, stats }
            }

            const sessionRes = await lease.client.newSession({
                cwd: this.baseConfig.cwd,
                additionalDirectories,
            })
            sessionId = sessionRes.sessionId
            this.activeSessionId = sessionId

            let activeConfigOptions = sessionRes.configOptions
            const modelConfig = extractModelsFromConfigOptions(activeConfigOptions)
            if (
                configuredModelId !== "default" &&
                modelConfig.configId &&
                (modelConfig.models.some((entry) => entry.id === configuredModelId) ||
                    antigravityConfig?.customModelEnabled === true) &&
                modelConfig.currentValue !== configuredModelId
            ) {
                const updated = await lease.client.setConfigOption(sessionId, modelConfig.configId, configuredModelId)
                if (updated?.configOptions?.length) {
                    activeConfigOptions = updated.configOptions
                }
            }
            const reasoning = resolveProfileReasoningConfig(this.profile)
            await applyAcpThoughtLevel(lease.client, sessionId, activeConfigOptions, reasoning)

            unregisterHandlers = lease.client.registerSessionHandlers(sessionId, {
                onPermission: async (request: RequestPermissionRequest) => {
                    return await handleDelegatedAcpPermission(request, {
                        autoApprovalSettings: this.baseConfig.autoApprovalSettings,
                        ceilings: this.baseConfig.autoApprovalSettings?.ceilings,
                        yoloMode: this.baseConfig.yoloModeToggled,
                        cwd: this.baseConfig.cwd,
                        additionalDirectories,
                        ignoreController: this.baseConfig.services.ignoreController,
                        commandPermissionController: this.baseConfig.services.commandPermissionController,
                        allowExplicitApproval: this.options.allowExplicitApproval ?? false,
                        promptUser: async (summary, permissionReq) => {
                            if (permissionReq.toolCall.kind === "execute") {
                                const commandText = extractShellCommand(permissionReq) ?? summary
                                const answer = await this.baseConfig.callbacks.ask("command", commandText, false)
                                return answer.response === "yesButtonClicked"
                            }
                            const targetPath = extractTargetPaths(permissionReq)[0]
                            const payload = JSON.stringify({
                                tool: mapAcpKindToUiTool(permissionReq.toolCall.kind ?? undefined),
                                path: targetPath,
                                content: summary,
                            })
                            const answer = await this.baseConfig.callbacks.ask("tool", payload, false)
                            return answer.response === "yesButtonClicked"
                        },
                    })
                },
                onUpdate: (update: SessionUpdate) => {
                    if (
                        (update.sessionUpdate === "agent_thought_chunk" || update.sessionUpdate === "agent_message_chunk") &&
                        update.content.type === "text"
                    ) {
                        const kind = update.sessionUpdate === "agent_thought_chunk" ? "thinking" : "assistant_message"
                        const { text } = update.content
                        if (
                            kind === "assistant_message" &&
                            quotaWarning === undefined &&
                            isQuotaWarningText(sanitizeAcpText(text))
                        ) {
                            quotaWarning = text
                        }
                        if (quotaWarning !== undefined) pendingOutput.push({ kind, text })
                        else emitOutput(kind, text)
                    } else if (update.sessionUpdate === "tool_call") {
                        stats.toolCalls += 1
                        const toolName = update.name ?? update.kind ?? "tool"
                        const summary = update.title || toolName
                        onProgress({
                            stats,
                            latestToolCall: summary,
                            event: {
                                kind: "tool_call",
                                toolCallId: update.toolCallId,
                                toolName,
                                toolStatus: "started",
                                summary,
                            },
                        })
                    } else if (update.sessionUpdate === "tool_call_update") {
                        if (update.status === "completed" || update.status === "failed") {
                            onProgress({
                                stats,
                                event: {
                                    kind: "tool_result",
                                    toolCallId: update.toolCallId,
                                    toolName: update.name ?? update.kind ?? "tool",
                                    toolStatus: update.status,
                                    summary: update.title ?? undefined,
                                },
                            })
                        }
                    } else if (update.sessionUpdate === "usage_update") {
                        if (typeof update.used === "number" && Number.isFinite(update.used)) {
                            stats.contextTokens = Math.max(0, update.used)
                        }
                        if (typeof update.size === "number" && Number.isFinite(update.size) && update.size > 0) {
                            stats.contextWindow = update.size
                        }
                        stats.contextUsagePercentage =
                            stats.contextWindow > 0 ? Math.min(100, (stats.contextTokens / stats.contextWindow) * 100) : 0
                        onProgress({ stats })
                    }
                },
            })

            const fullPromptParts: string[] = []
            if (this.agentConfig?.systemPrompt?.trim()) {
                fullPromptParts.push(`[Subagent Role: ${this.subagentName}]\n${this.agentConfig.systemPrompt.trim()}`)
            }
            fullPromptParts.push(prompt)
            const blocks: ContentBlock[] = [{ type: "text", text: fullPromptParts.join("\n\n") }]

            const promptRes = await lease.client.prompt(sessionId, blocks, {
                cancellationSignal: abortController.signal,
            })

            const promptUsage = extractAcpPromptUsage(promptRes)
            if (promptUsage) {
                stats.inputTokens = promptUsage.inputTokens
                stats.outputTokens = promptUsage.outputTokens
                stats.cacheReadTokens = promptUsage.cacheReadTokens ?? 0
                stats.cacheWriteTokens = promptUsage.cacheWriteTokens ?? 0
                if (stats.contextTokens === 0) {
                    const measuredContext =
                        promptUsage.totalTokens ??
                        promptUsage.inputTokens +
                            (promptUsage.cacheReadTokens ?? 0) +
                            (promptUsage.cacheWriteTokens ?? 0) +
                            promptUsage.outputTokens
                    if (measuredContext > 0) {
                        stats.contextTokens = measuredContext
                        stats.contextUsagePercentage =
                            stats.contextWindow > 0 ? Math.min(100, (stats.contextTokens / stats.contextWindow) * 100) : 0
                    }
                }
            }

            if (this.abortRequested) {
                onProgress({ status: "cancelled", result: finalText, stats })
                return { status: "cancelled", result: finalText, stats }
            }

            if (promptRes.stopReason === "cancelled" && this.finishRequested === "timeout") {
                onProgress({ status: "failed", result: finalText, error: "Subagent timed out.", stats })
                return { status: "timeout", result: finalText, error: "Subagent timed out.", stats }
            }

            if (promptRes.stopReason === "cancelled" && !this.finishRequested) {
                onProgress({ status: "cancelled", result: finalText, stats })
                return { status: "cancelled", result: finalText, stats }
            }

            const usageLimit = await verifyQuota()
            if (this.abortRequested) {
                onProgress({ status: "cancelled", result: finalText, stats })
                return { status: "cancelled", result: finalText, stats }
            }
            if (this.finishRequested === "timeout") {
                onProgress({ status: "failed", result: finalText, error: "Subagent timed out.", stats })
                return { status: "timeout", result: finalText, error: "Subagent timed out.", stats }
            }
            if (usageLimit) return quotaFailure(usageLimit)
            if (!abortController.signal.aborted) {
                for (const { kind, text } of pendingOutput) emitOutput(kind, text)
            }

            const trimmedResult = finalText.trim()
            onProgress({ status: "completed", result: trimmedResult, stats })
            return { status: "completed", result: trimmedResult, stats }
        } catch (error) {
            if (this.abortRequested) {
                onProgress({ status: "cancelled", result: finalText, stats })
                return { status: "cancelled", result: finalText, stats }
            }
            if (this.finishRequested === "timeout") {
                onProgress({ status: "failed", result: finalText, error: "Subagent timed out.", stats })
                return { status: "timeout", result: finalText, error: "Subagent timed out.", stats }
            }
            if (this.finishRequested) {
                const trimmedResult = finalText.trim()
                onProgress({ status: "completed", result: trimmedResult, stats })
                return { status: "completed", result: trimmedResult, stats }
            }
            const stderr = lease.client.getSanitizedStderr()
            const friendly = formatFriendlyError(error, stderr)
            const authRequired = isAuthRequiredError(error)
            if (!authRequired) {
                const diagnostic = error instanceof Error ? error.message : String(error)
                const limit =
                    quotaFromDiagnostic(diagnostic) ??
                    quotaFromDiagnostic(stderr) ??
                    (quotaWarning === undefined ? undefined : quotaFromDiagnostic(quotaWarning))
                if (limit) return quotaFailure(limit)
            }
            const retryable = !authRequired
            onProgress({ status: "failed", error: friendly, result: finalText, stats })
            return { status: "failed", error: friendly, retryable, result: finalText, stats }
        } finally {
            this.running = false
            if (this.killTimer) {
                clearTimeout(this.killTimer)
                this.killTimer = undefined
            }
            if (parentSignal) {
                parentSignal.removeEventListener("abort", onParentAbort)
            }
            unregisterHandlers?.()
            if (sessionId && lease.client.isAlive()) {
                await lease.client.closeSession(sessionId)
            }
            this.activeSessionId = undefined
            this.activeAbortController = undefined
            this.activeLease = undefined
            if (!this.evicted) {
                lease.release()
            }
        }
    }
}
