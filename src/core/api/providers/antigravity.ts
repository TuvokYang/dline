import { createHash } from "node:crypto"
import type { ContentBlock, SessionUpdate } from "@agentclientprotocol/sdk"
import {
    type AntigravityAcpLease,
    antigravityAcpProcessPool,
    applyAcpThoughtLevel,
    ensureAntigravityProviderWorkspace,
    extractModelsFromConfigOptions,
    isAuthRequiredError,
    isKeyringLockedText,
    probeAntigravityBinary,
    rejectAllAcpPermissions,
    sanitizeAcpText,
} from "@integrations/antigravity-acp"
import { ClineError } from "@/services/error"
import { isAttachedDocumentBlock } from "@/shared/messages/attached-documents"
import type { ClineStorageMessage } from "@/shared/messages/content"
import { ApiFormat } from "@/shared/proto/dline/models/metadata"
import { AntigravityExecutionMode } from "@/shared/proto/dline/provider/antigravity"
import { resolveProfileModelId } from "@/shared/providers/profile-model-info"
import { resolveProfileReasoningConfig } from "@/shared/task-reasoning"
import { ApiHandler, type ApiHandlerContext, type ApiHandlerModel, type ApiRequestOptions } from "../ApiHandler"
import { getProfileModelInfo } from "../model-info"
import type { ApiProviderStreamChunk, ApiStopReason, ApiStream } from "../transform/stream"

const CANCEL_KILL_GRACE_MS = 2500
const MODE_A_HOST_GUARDRAIL =
    "You are operating as a pure text and reasoning model hosted by Dline. Do NOT invoke any built-in CLI tools or subagents; output Dline's requested format (including XML tool tags) directly in your text response."

interface CachedSessionState {
    sessionId: string
    clientRef: AntigravityAcpLease["client"]
    systemPromptHash: string
    modelId: string
    reasoningSignature: string
    syncedInputCount: number
    syncedInputHash: string
}

interface QueuedEvent<T> {
    readonly push: (item: T) => void
    readonly finish: () => void
    readonly fail: (error: unknown) => void
    readonly iterable: AsyncIterable<T>
}

function createAsyncQueue<T>(onReturn?: () => void): QueuedEvent<T> {
    const buffer: T[] = []
    const waiters: Array<{
        resolve: (result: IteratorResult<T>) => void
        reject: (error: unknown) => void
    }> = []
    let ended = false
    let failure: unknown

    const finish = () => {
        if (ended) return
        ended = true
        while (waiters.length > 0) {
            waiters.shift()?.resolve({ value: undefined as unknown as T, done: true })
        }
    }

    return {
        push(item: T) {
            if (ended) return
            const waiter = waiters.shift()
            if (waiter) {
                waiter.resolve({ value: item, done: false })
            } else {
                buffer.push(item)
            }
        },
        finish,
        fail(error: unknown) {
            if (ended) return
            ended = true
            failure = error
            while (waiters.length > 0) {
                waiters.shift()?.reject(error)
            }
        },
        iterable: {
            [Symbol.asyncIterator](): AsyncIterator<T> {
                return {
                    next(): Promise<IteratorResult<T>> {
                        if (buffer.length > 0) {
                            const nextItem = buffer.shift()
                            if (nextItem !== undefined) {
                                return Promise.resolve({ value: nextItem, done: false })
                            }
                        }
                        if (failure !== undefined) {
                            const err = failure
                            failure = undefined
                            return Promise.reject(err)
                        }
                        if (ended) {
                            return Promise.resolve({ value: undefined as unknown as T, done: true })
                        }
                        return new Promise<IteratorResult<T>>((resolve, reject) => {
                            waiters.push({ resolve, reject })
                        })
                    },
                    return(): Promise<IteratorResult<T>> {
                        onReturn?.()
                        finish()
                        return Promise.resolve({ value: undefined as unknown as T, done: true })
                    },
                }
            },
        },
    }
}

function sha256(value: string): string {
    return createHash("sha256").update(value).digest("hex")
}

function hashMessages(messages: readonly ClineStorageMessage[]): string {
    return sha256(
        JSON.stringify(
            messages.map((message) => ({
                role: message.role,
                content: message.content,
            })),
        ),
    )
}

function serializeMessageToContentBlocks(message: ClineStorageMessage, supportsImages: boolean): ContentBlock[] {
    const blocks: ContentBlock[] = []
    const roleLabel = message.role === "assistant" ? "Assistant" : "User"

    if (typeof message.content === "string") {
        if (message.content.length > 0) {
            blocks.push({ type: "text", text: `${roleLabel}:\n${message.content}` })
        }
        return blocks
    }

    const textParts: string[] = []
    const flushText = () => {
        if (textParts.length === 0) return
        blocks.push({ type: "text", text: textParts.join("\n\n") })
        textParts.length = 0
    }

    textParts.push(`${roleLabel}:`)
    for (const part of message.content as readonly unknown[]) {
        if (!part || typeof part !== "object") continue
        const entry = part as Record<string, unknown>
        if (entry.type === "text" && typeof entry.text === "string") {
            textParts.push(entry.text)
        } else if (entry.type === "image" && entry.source && typeof entry.source === "object") {
            const source = entry.source as Record<string, unknown>
            if (supportsImages && source.type === "base64" && typeof source.data === "string") {
                flushText()
                blocks.push({
                    type: "image",
                    data: source.data,
                    mimeType: typeof source.media_type === "string" ? source.media_type : "image/png",
                })
            } else if (supportsImages && source.type === "url" && typeof source.url === "string") {
                textParts.push(`[Image URL: ${source.url}]`)
            } else {
                textParts.push("[Image attachment omitted: image capability unsupported]")
            }
        } else if (isAttachedDocumentBlock(part as never)) {
            const doc = part as { path: string; fallback_text: string }
            textParts.push(doc.fallback_text || `[Attached PDF: ${doc.path}]`)
        } else if (entry.type === "tool_use") {
            textParts.push(`[Tool Call ${String(entry.name ?? "")}: ${JSON.stringify(entry.input ?? {})}]`)
        } else if (entry.type === "tool_result") {
            const resultContent = typeof entry.content === "string" ? entry.content : JSON.stringify(entry.content ?? "")
            textParts.push(`[Tool Result ${String(entry.tool_use_id ?? "")}]:\n${resultContent}`)
        }
    }
    flushText()
    return blocks
}

function toStopReason(acpReason: string | undefined): ApiStopReason {
    switch (acpReason) {
        case "end_turn":
            return "end_turn"
        case "max_tokens":
            return "output_limit"
        case "refusal":
            return "content_filter"
        default:
            return "other"
    }
}

/**
 * Mode A Antigravity ACP provider handler.
 *
 * Usable in Plan, Act, and standard XML-driven Subagents. Runs in an isolated per-user workspace with
 * `--include-default-customizations=false` and Dline's zero-tool `dline-provider` agent (unless an explicit
 * custom `--agent` override is configured), disables native ACP client fs/terminal capabilities, and rejects
 * any `session/request_permission` request so Dline keeps full tool ownership and permission enforcement.
 */
export class AntigravityHandler extends ApiHandler {
    override readonly supportsAccountUsagePolling = false

    private readonly sessionStates = new Map<string, CachedSessionState>()
    private activeAbortCleanup: (() => void) | undefined

    constructor(private readonly ctx: ApiHandlerContext) {
        super()
    }

    private get config() {
        return this.ctx.profile.antigravity
    }

    override getProviderId(): string {
        return "antigravity"
    }

    override getSelectedApiFormat(): ApiFormat {
        return ApiFormat.ACP
    }

    override getModel(): ApiHandlerModel {
        const configuredModelId = resolveProfileModelId(this.ctx.profile).trim()
        const baseModelInfo = getProfileModelInfo(this.ctx.profile)
        const effectiveId = configuredModelId || baseModelInfo.id || "default"
        return {
            id: effectiveId,
            info: {
                ...baseModelInfo,
                id: effectiveId,
                apiFormats: [ApiFormat.ACP],
                capabilities: {
                    ...baseModelInfo.capabilities,
                    // Mode A always forces Dline's XML tool channel rather than AGY-side tools.
                    supportsTools: false,
                },
            },
        }
    }

    override abort(): void {
        this.activeAbortCleanup?.()
    }

    override parseError(error: unknown, modelId?: string): ClineError {
        const model = modelId ?? this.getModel().id
        if (error instanceof ClineError) {
            return new ClineError(
                {
                    ...error._error,
                    message: sanitizeAcpText(error.message),
                },
                model,
                "antigravity",
            )
        }
        if (isAuthRequiredError(error)) {
            return new ClineError(
                {
                    code: "ANTIGRAVITY_AUTH_REQUIRED",
                    message: "Antigravity sign-in is required. Open Antigravity settings and sign in with your Google account.",
                },
                model,
                "antigravity",
            )
        }
        const rawMessage = error instanceof Error ? error.message : String(error)
        const sanitized = sanitizeAcpText(rawMessage)
        if (isKeyringLockedText(sanitized)) {
            return new ClineError(
                {
                    code: "ANTIGRAVITY_KEYRING_LOCKED",
                    message:
                        "Antigravity could not access your OS keyring. Unlock your system keyring or re-authenticate in terminal.",
                },
                model,
                "antigravity",
            )
        }
        return ClineError.transform(new Error(sanitized || "Antigravity ACP request failed."), model, "antigravity")
    }

    override async *createMessage(
        systemPrompt: string,
        messages: ClineStorageMessage[],
        _tools?: unknown[],
        options?: ApiRequestOptions,
    ): ApiStream {
        const model = this.getModel()

        if (this.config?.executionMode === AntigravityExecutionMode.ANTIGRAVITY_EXECUTION_MODE_DELEGATED_SUBAGENT) {
            throw new ClineError(
                {
                    code: "ANTIGRAVITY_SUBAGENT_ONLY",
                    message:
                        "This Antigravity profile is set to Delegated Subagent mode and can only run inside subagents, not Plan or Act.",
                },
                model.id,
                "antigravity",
            )
        }

        const probe = await probeAntigravityBinary(this.config?.binaryPath)
        if (!probe.found || !probe.binaryPath || !probe.meetsMinVersion) {
            throw new ClineError(
                {
                    code: !probe.found ? "ANTIGRAVITY_CLI_MISSING" : "ANTIGRAVITY_VERSION_TOO_OLD",
                    message: probe.error ?? "Antigravity CLI is unavailable or outdated.",
                },
                model.id,
                "antigravity",
            )
        }

        const customAgentName = this.config?.agentName?.trim()
        const isolatedWorkspace = customAgentName ? undefined : ensureAntigravityProviderWorkspace()
        const sessionScopeKey = options?.taskNamespace ?? this.ctx.ulid ?? "default"
        const cwd = isolatedWorkspace ? isolatedWorkspace.cwd : process.cwd()
        const agentName = customAgentName || isolatedWorkspace?.agentName
        const lease = await antigravityAcpProcessPool.acquire({
            binaryPath: probe.binaryPath,
            mode: "provider",
            cwd,
            agentName,
            enableSandbox: this.config?.enableSandbox,
            disableTelemetry: this.config?.disableTelemetry ?? true,
            includeDefaultCustomizations: false,
        })

        const abortController = new AbortController()
        let killTimer: ReturnType<typeof setTimeout> | undefined
        let evicted = false
        let settled = false
        let activeSessionId: string | undefined

        const cleanupAbort = () => {
            if (settled) return
            abortController.abort()
            if (activeSessionId) {
                void lease.client.cancel(activeSessionId)
            }
            if (!killTimer) {
                killTimer = setTimeout(() => {
                    if (!settled) {
                        evicted = true
                        void lease.evict()
                    }
                }, CANCEL_KILL_GRACE_MS)
                killTimer.unref?.()
            }
        }
        this.activeAbortCleanup = cleanupAbort

        let unregisterHandlers: (() => void) | undefined

        try {
            const supportsImages = Boolean(lease.initResponse.agentCapabilities?.promptCapabilities?.image)
            const systemHash = sha256(systemPrompt)
            const reasoning = resolveProfileReasoningConfig(this.ctx.profile, model.info.capabilities)
            const reasoningSignature = JSON.stringify(reasoning ?? null)
            const prevState = this.sessionStates.get(sessionScopeKey)

            const canSendDelta =
                prevState !== undefined &&
                prevState.clientRef === lease.client &&
                lease.client.isAlive() &&
                prevState.systemPromptHash === systemHash &&
                prevState.modelId === model.id &&
                prevState.reasoningSignature === reasoningSignature &&
                messages.length > prevState.syncedInputCount &&
                messages[prevState.syncedInputCount]?.role === "assistant" &&
                hashMessages(messages.slice(0, prevState.syncedInputCount)) === prevState.syncedInputHash

            let promptBlocks: ContentBlock[]
            if (canSendDelta) {
                activeSessionId = prevState.sessionId
                const deltaMessages = messages.slice(prevState.syncedInputCount + 1)
                promptBlocks = deltaMessages.flatMap((msg) => serializeMessageToContentBlocks(msg, supportsImages))
                if (promptBlocks.length === 0) {
                    promptBlocks = [{ type: "text", text: "Continue." }]
                }
            } else {
                if (prevState && prevState.clientRef === lease.client && lease.client.isAlive()) {
                    await lease.client.closeSession(prevState.sessionId)
                }
                const sessionRes = await lease.client.newSession({ cwd })
                activeSessionId = sessionRes.sessionId

                let activeConfigOptions = sessionRes.configOptions
                const modelConfig = extractModelsFromConfigOptions(activeConfigOptions)
                if (
                    model.id !== "default" &&
                    modelConfig.configId &&
                    (modelConfig.models.some((entry) => entry.id === model.id) || this.config?.customModelEnabled === true) &&
                    modelConfig.currentValue !== model.id
                ) {
                    const updated = await lease.client.setConfigOption(activeSessionId, modelConfig.configId, model.id)
                    if (updated?.configOptions?.length) {
                        activeConfigOptions = updated.configOptions
                    }
                }
                await applyAcpThoughtLevel(lease.client, activeSessionId, activeConfigOptions, reasoning)

                promptBlocks = [
                    {
                        type: "text",
                        text:
                            systemPrompt.trim().length > 0
                                ? `[System Instructions]\n${MODE_A_HOST_GUARDRAIL}\n\n${systemPrompt}`
                                : `[System Instructions]\n${MODE_A_HOST_GUARDRAIL}`,
                    },
                ]
                for (const msg of messages) {
                    promptBlocks.push(...serializeMessageToContentBlocks(msg, supportsImages))
                }
                if (promptBlocks.length === 0) {
                    promptBlocks.push({ type: "text", text: "Continue." })
                }
            }

            const sessionId = activeSessionId
            const queue = createAsyncQueue<ApiProviderStreamChunk>(cleanupAbort)
            let lastUsage: { used: number; size: number } | undefined

            unregisterHandlers = lease.client.registerSessionHandlers(sessionId, {
                onPermission: async (req) => rejectAllAcpPermissions(req),
                onUpdate: (update: SessionUpdate) => {
                    if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
                        queue.push({
                            type: "reasoning",
                            reasoning: update.content.text,
                        })
                    } else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
                        queue.push({
                            type: "text",
                            text: update.content.text,
                        })
                    } else if (update.sessionUpdate === "usage_update") {
                        if (typeof update.used === "number" && Number.isFinite(update.used)) {
                            lastUsage = {
                                used: Math.max(0, update.used),
                                size: typeof update.size === "number" && Number.isFinite(update.size) ? update.size : 0,
                            }
                        }
                    }
                },
            })

            const startPrompt = async (): Promise<void> => {
                try {
                    const response = await lease.client.prompt(sessionId, promptBlocks, {
                        cancellationSignal: abortController.signal,
                    })
                    if (response.stopReason !== "cancelled" && !abortController.signal.aborted) {
                        this.sessionStates.set(sessionScopeKey, {
                            sessionId,
                            clientRef: lease.client,
                            systemPromptHash: systemHash,
                            modelId: model.id,
                            reasoningSignature,
                            syncedInputCount: messages.length,
                            syncedInputHash: hashMessages(messages),
                        })
                    } else {
                        this.sessionStates.delete(sessionScopeKey)
                    }
                    if (lastUsage) {
                        queue.push({
                            type: "usage",
                            inputTokens: lastUsage.used,
                            outputTokens: 0,
                            stopReason: toStopReason(response.stopReason),
                        })
                    } else {
                        queue.push({
                            type: "usage",
                            inputTokens: 0,
                            outputTokens: 0,
                            stopReason: toStopReason(response.stopReason),
                        })
                    }
                    queue.finish()
                } catch (error) {
                    this.sessionStates.delete(sessionScopeKey)
                    const stderrInfo = lease.client.getSanitizedStderr()
                    const enriched =
                        stderrInfo && !isAuthRequiredError(error) && error instanceof Error && !error.message.includes(stderrInfo)
                            ? new Error(`${error.message} (${stderrInfo})`)
                            : error
                    queue.fail(this.parseError(enriched, model.id))
                }
            }

            const observed = await ApiHandler.observeProviderStream(
                ApiHandler.identifyProviderAttempt("antigravity", { model: model.id }),
                () => {
                    void startPrompt()
                    return queue.iterable
                },
                { signal: abortController.signal },
            )

            for await (const chunk of observed) {
                yield chunk
            }
        } catch (error) {
            this.sessionStates.delete(sessionScopeKey)
            throw this.parseError(error, model.id)
        } finally {
            settled = true
            if (killTimer) {
                clearTimeout(killTimer)
                killTimer = undefined
            }
            if (this.activeAbortCleanup === cleanupAbort) {
                this.activeAbortCleanup = undefined
            }
            unregisterHandlers?.()
            if (!evicted) {
                lease.release()
            }
        }
    }
}
