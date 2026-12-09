import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import type { ContentBlock, PromptResponse, SessionUpdate } from "@agentclientprotocol/sdk"
import { getDlineDocumentsPath } from "@core/storage/documents-path"
import {
    type AntigravityAcpClient,
    type AntigravityAcpLease,
    antigravityAcpProcessPool,
    applyAcpThoughtLevel,
    ensureAntigravityProviderWorkspace,
    extractAcpPromptUsage,
    extractModelsFromConfigOptions,
    fetchAntigravityUsage,
    isAuthRequiredError,
    isKeyringLockedText,
    probeAntigravityBinary,
    rejectAllAcpPermissions,
    sanitizeAcpText,
    supportsAcpSystemPromptAppend,
} from "@integrations/antigravity-acp"
import { ClineError } from "@/services/error"
import { isAttachedDocumentBlock } from "@/shared/messages/attached-documents"
import { type ClineStorageMessage, projectAgentsInstructionsText } from "@/shared/messages/content"
import { ApiFormat } from "@/shared/proto/dline/models/metadata"
import { AntigravityExecutionMode } from "@/shared/proto/dline/provider/antigravity"
import { resolveProfileModelId } from "@/shared/providers/profile-model-info"
import { resolveProfileReasoningConfig } from "@/shared/task-reasoning"
import {
    type AccountUsage,
    ApiHandler,
    type ApiHandlerContext,
    type ApiHandlerModel,
    type ApiRequestOptions,
} from "../ApiHandler"
import { getProfileModelInfo } from "../model-info"
import type { ApiProviderStreamChunk, ApiStopReason, ApiStream } from "../transform/stream"
import {
    exhaustedQuotas,
    isUsageLimitExhaustion,
    USAGE_LIMIT_SLACK_MS,
    UsageLimitError,
    type UsageLimitExhaustion,
    usageLimitFromQuota,
} from "../usage-limit"

const CANCEL_KILL_GRACE_MS = 2500
/** Dedicated stream idle timeout floor for Antigravity ACP turns (large contexts and cold starts). */
export const ANTIGRAVITY_STREAM_IDLE_TIMEOUT_SECONDS = 300
const ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS = ANTIGRAVITY_STREAM_IDLE_TIMEOUT_SECONDS * 1_000
/** Safe per-prompt UTF-8 payload budget below agy CLI's ~191.6 KB single-prompt truncation limit. */
export const MAX_ACP_PROMPT_TEXT_BYTES = 150_000
const ACP_CHUNK_FRAME_RESERVE_BYTES = 256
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

type AntigravitySessionRole = "task" | "subagent" | "compaction" | "ephemeral"

/**
 * Task-scoped ACP sessions keyed by pooled `AntigravityAcpClient` so Dline's per-turn
 * `rebuildApi()` (`new AntigravityHandler(...)`) keeps `canSendDelta` continuity and
 * upstream prompt-cache prefix stability until the pooled process exits or is evicted.
 */
const sharedTaskSessionStates = new WeakMap<AntigravityAcpClient, Map<string, CachedSessionState>>()

function getSharedTaskSessionStates(client: AntigravityAcpClient): Map<string, CachedSessionState> {
    let states = sharedTaskSessionStates.get(client)
    if (!states) {
        states = new Map<string, CachedSessionState>()
        sharedTaskSessionStates.set(client, states)
    }
    return states
}

function resolveSessionRole(options: ApiRequestOptions | undefined): AntigravitySessionRole {
    // A request with no task of its own has nothing to share, so it stays isolated.
    if (options?.telemetryRole === "other") return "ephemeral"
    // Compaction keeps its own role: it may ride the task session, but only while the
    // request extends the prefix that session already holds.
    if (
        options?.telemetryRole === "compaction" ||
        options?.generation?.purpose === "compaction" ||
        options?.retryOwner === "compaction"
    ) {
        return "compaction"
    }
    if (options?.telemetryRole === "subagent" || options?.retryOwner === "subagent") {
        return "subagent"
    }
    return "task"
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

async function resolveModeAProviderWorkspaceBaseDir(taskNamespace: string | undefined): Promise<string | undefined> {
    const taskId = taskNamespace?.trim()
    if (!taskId || taskId.startsWith("untasked:") || taskId === "." || taskId === ".." || !/^[A-Za-z0-9._-]+$/.test(taskId)) {
        return undefined
    }
    try {
        const taskDir = path.join(await getDlineDocumentsPath(), "tasks", taskId)
        const stat = fs.lstatSync(taskDir)
        if (!stat.isSymbolicLink() && stat.isDirectory()) {
            return taskDir
        }
    } catch {
        // Task directory does not exist yet or cannot be queried; fall back to os.tmpdir().
    }
    return undefined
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
        } else if (entry.type === "agents_instructions") {
            textParts.push(projectAgentsInstructionsText(part as never))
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

function contentBlockTextBytes(block: ContentBlock): number {
    if (block.type === "text") {
        return Buffer.byteLength(block.text, "utf8")
    }
    if (block.type === "resource" && "text" in block.resource && typeof block.resource.text === "string") {
        return Buffer.byteLength(block.resource.text, "utf8")
    }
    return 0
}

function utf8CodePointBytes(code: number, nextCode: number): { readonly charLen: number; readonly byteLen: number } {
    if (code >= 0xd800 && code <= 0xdbff && nextCode >= 0xdc00 && nextCode <= 0xdfff) {
        return { charLen: 2, byteLen: 4 }
    }
    if (code < 0x80) return { charLen: 1, byteLen: 1 }
    if (code < 0x800) return { charLen: 1, byteLen: 2 }
    return { charLen: 1, byteLen: 3 }
}

function splitTextByUtf8Bytes(text: string, maxBytes: number): string[] {
    const budget = Math.max(4, Math.floor(maxBytes))
    if (Buffer.byteLength(text, "utf8") <= budget) {
        return [text]
    }
    const chunks: string[] = []
    let start = 0
    while (start < text.length) {
        let index = start
        let bytes = 0
        let lastParagraphBreak: number | undefined
        let lastLineBreak: number | undefined
        const preferredBreakThreshold = Math.floor(budget * 0.5)

        while (index < text.length) {
            const code = text.charCodeAt(index)
            const nextCode = index + 1 < text.length ? text.charCodeAt(index + 1) : 0
            const { charLen, byteLen } = utf8CodePointBytes(code, nextCode)
            if (bytes + byteLen > budget) {
                break
            }
            bytes += byteLen
            index += charLen
            if (bytes >= preferredBreakThreshold) {
                if (code === 0x0a) {
                    lastLineBreak = index
                    if (index - 2 >= start && text.charCodeAt(index - 2) === 0x0a) {
                        lastParagraphBreak = index
                    }
                }
            }
        }

        let end = index === text.length ? index : (lastParagraphBreak ?? lastLineBreak ?? index)
        if (end <= start) {
            const code = text.charCodeAt(start)
            const nextCode = start + 1 < text.length ? text.charCodeAt(start + 1) : 0
            end = start + utf8CodePointBytes(code, nextCode).charLen
        }
        chunks.push(text.slice(start, end))
        start = end
    }
    return chunks
}

/**
 * Partition an ACP prompt payload into sequential `session/prompt` batches so no single
 * request exceeds `maxBytes` (avoiding `agy`'s ~191.6 KB per-prompt tail truncation).
 */
export function partitionAcpPromptBlocks(
    blocks: readonly ContentBlock[],
    maxBytes: number = MAX_ACP_PROMPT_TEXT_BYTES,
): ContentBlock[][] {
    let totalBytes = 0
    for (const block of blocks) {
        totalBytes += contentBlockTextBytes(block)
    }
    if (totalBytes <= maxBytes) {
        return [[...blocks]]
    }

    const effectiveMax = Math.max(1024, maxBytes - ACP_CHUNK_FRAME_RESERVE_BYTES)
    const expanded: ContentBlock[] = []
    for (const block of blocks) {
        if (block.type === "text" && Buffer.byteLength(block.text, "utf8") > effectiveMax) {
            for (const part of splitTextByUtf8Bytes(block.text, effectiveMax)) {
                expanded.push({ type: "text", text: part })
            }
        } else {
            expanded.push(block)
        }
    }

    const rawBatches: ContentBlock[][] = []
    let currentBatch: ContentBlock[] = []
    let currentBytes = 0
    for (const block of expanded) {
        const blockBytes = contentBlockTextBytes(block)
        if (currentBatch.length > 0 && currentBytes + blockBytes > effectiveMax) {
            rawBatches.push(currentBatch)
            currentBatch = []
            currentBytes = 0
        }
        currentBatch.push(block)
        currentBytes += blockBytes
    }
    if (currentBatch.length > 0) {
        rawBatches.push(currentBatch)
    }

    if (rawBatches.length <= 1) {
        return rawBatches
    }

    const total = rawBatches.length
    return rawBatches.map((batch, index) => {
        const frame =
            index < total - 1
                ? `[Host Context Part ${index + 1}/${total} — absorb this context verbatim and reply ONLY with "ACK".]`
                : `[Host Context Part ${total}/${total} — final part. Respond now to the complete conversation above.]`
        return [{ type: "text", text: frame }, ...batch]
    })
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

/** The warning agy writes as assistant text when a quota window is used up. */
const QUOTA_WARNING_PATTERN = /^⚠?\s*(?:individual\s+)?quota\s+(?:reached|exceeded)\b/i
const RESET_IN_PATTERN = /resets in\s+([^.\n]+)/i
// The CLI writes compact durations such as `1h11m26s`, so a word boundary would
// only match the last part: `h` and `m` are followed by a digit, not a boundary.
const DURATION_PART_PATTERN = /(\d+)\s*(days?|d|hours?|h|minutes?|m|seconds?|s)(?![a-z])/gi
const DURATION_UNIT_MS: Readonly<Record<string, number>> = {
    d: 86_400_000,
    day: 86_400_000,
    days: 86_400_000,
    h: 3_600_000,
    hour: 3_600_000,
    hours: 3_600_000,
    m: 60_000,
    minute: 60_000,
    minutes: 60_000,
    s: 1_000,
    second: 1_000,
    seconds: 1_000,
}

/**
 * Whether one assistant chunk is the CLI's quota warning rather than model prose.
 *
 * The warning names a reset; a reply that merely quotes the first sentence does
 * not, so it needs no usage query to be ruled out.
 */
export function isQuotaWarningText(text: string): boolean {
    const trimmed = text.trim()
    return QUOTA_WARNING_PATTERN.test(trimmed) && RESET_IN_PATTERN.test(trimmed)
}

/** Read the warning's relative reset in milliseconds; undefined when it states none. */
export function readQuotaResetMs(text: string): number | undefined {
    const reset = RESET_IN_PATTERN.exec(text.trim())
    if (!reset?.[1]) return undefined
    let totalMs = 0
    let matched = false
    for (const part of reset[1].matchAll(DURATION_PART_PATTERN)) {
        const unitMs = DURATION_UNIT_MS[part[2]!.toLowerCase()]
        const amount = Number(part[1])
        if (unitMs === undefined || !Number.isFinite(amount)) continue
        totalMs += amount * unitMs
        matched = true
    }
    return matched ? totalMs : undefined
}

/**
 * Match one warning frame against the account's own usage reading.
 *
 * The frame states a relative reset while the usage reading states an absolute
 * one; the two observations are taken moments apart, so their difference must
 * fit that query interval plus a small slack and describe an exhausted window.
 * A mismatch means the text is ordinary output, which is what stops a reply
 * that quotes this warning from being mistaken for the real thing.
 *
 * @param text One assistant chunk that may be the CLI's warning.
 * @param usage The account usage read while the chunk was being produced.
 * @param observedAtMs When the warning frame was observed.
 * @param measuredAtMs When the usage reading completed.
 */
export function matchQuotaWarning(
    text: string,
    usage: AccountUsage | undefined,
    observedAtMs: number,
    measuredAtMs: number,
): UsageLimitExhaustion | undefined {
    if (!isQuotaWarningText(text)) return undefined
    const resetInMs = readQuotaResetMs(text)
    if (resetInMs === undefined) return undefined
    const toleranceMs = measuredAtMs - observedAtMs + USAGE_LIMIT_SLACK_MS
    const expectedResetAtMs = observedAtMs + resetInMs
    const match = exhaustedQuotas(usage).find((quota) => {
        const resetAtMs = quota.resetAt ? Date.parse(quota.resetAt) : Number.NaN
        return Number.isFinite(resetAtMs) && Math.abs(resetAtMs - expectedResetAtMs) <= toleranceMs
    })
    return match ? usageLimitFromQuota(match, sanitizeAcpText(text.trim())) : undefined
}

/** Read a structured quota limit carried by a parsed failure. */
function usageLimitDetails(error: unknown): UsageLimitExhaustion | undefined {
    if (!(error instanceof ClineError)) return undefined
    const details = error._error?.details as { usageLimit?: unknown } | undefined
    return isUsageLimitExhaustion(details?.usageLimit) ? details.usageLimit : undefined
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

    private readonly localSessionStates = new Map<string, CachedSessionState>()
    private activeAbortCleanup: (() => void) | undefined
    private usageAbortController: AbortController | undefined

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

    override resolveStreamIdleTimeoutMs(configuredTimeoutMs: number): number {
        return Math.max(configuredTimeoutMs, ANTIGRAVITY_STREAM_IDLE_TIMEOUT_MS)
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
        this.usageAbortController?.abort()
        this.activeAbortCleanup?.()
    }

    override async getAccountUsage(): Promise<AccountUsage | undefined> {
        this.usageAbortController?.abort()
        const controller = new AbortController()
        this.usageAbortController = controller
        try {
            return await fetchAntigravityUsage({
                binaryPath: this.config?.binaryPath,
                modelId: this.getModel().id,
                signal: controller.signal,
            })
        } finally {
            if (this.usageAbortController === controller) {
                this.usageAbortController = undefined
            }
        }
    }

    override parseError(error: unknown, modelId?: string): ClineError {
        const model = modelId ?? this.getModel().id
        if (error instanceof UsageLimitError) {
            return new ClineError(
                {
                    code: "ANTIGRAVITY_USAGE_LIMIT",
                    message: error.limit.message,
                    details: { usageLimit: error.limit },
                },
                model,
                "antigravity",
            )
        }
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

    /**
     * Report the quota the warning already proved.
     *
     * The text was verified against `agy usage --json` before it became a
     * failure, so this only hands the structured limit upward.
     */
    override async recognizeUsageLimit(error: unknown): Promise<UsageLimitExhaustion | undefined> {
        if (error instanceof UsageLimitError) return error.limit
        return usageLimitDetails(error)
    }

    /**
     * Confirm a quota warning against the account's own usage reading.
     *
     * The text states a relative reset while `agy usage --json` states an
     * absolute one; the two observations are taken moments apart, so their
     * difference must fit that interval plus a small slack and describe an
     * exhausted window. Anything else keeps the text as ordinary output, which
     * is what stops a reply that quotes this warning from being mistaken for
     * the real thing.
     */
    private async verifyUsageLimit(text: string, signal: AbortSignal): Promise<UsageLimitExhaustion | undefined> {
        if (signal.aborted || !isQuotaWarningText(text)) return undefined
        const observedAt = Date.now()
        let usage: AccountUsage | undefined
        try {
            usage = await fetchAntigravityUsage({
                binaryPath: this.config?.binaryPath,
                modelId: this.getModel().id,
                signal,
                timeoutMs: 8_000,
            })
        } catch {
            return undefined
        }
        if (!usage || signal.aborted) return undefined
        return matchQuotaWarning(text, usage, observedAt, Date.now())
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
        const providerWorkspaceBaseDir = customAgentName
            ? undefined
            : await resolveModeAProviderWorkspaceBaseDir(options?.taskNamespace ?? this.ctx.ulid)
        const isolatedWorkspace = customAgentName ? undefined : ensureAntigravityProviderWorkspace(providerWorkspaceBaseDir)
        const sessionRole = resolveSessionRole(options)
        const baseScopeKey = options?.taskNamespace ?? this.ctx.ulid ?? "default"
        // Compaction looks up the task's own entry: that session already carries the
        // conversation, and re-sending it is what loses the cache and the window.
        const sessionScopeKey = sessionRole === "compaction" ? `task:${baseScopeKey}` : `${sessionRole}:${baseScopeKey}`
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

        const activeSessionStates =
            sessionRole === "task" || sessionRole === "compaction"
                ? getSharedTaskSessionStates(lease.client)
                : sessionRole === "subagent"
                  ? this.localSessionStates
                  : undefined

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
        // Declared before the attempt so the cleanup below can see how this request
        // owned its session, however the attempt ended.
        let reusesTaskSession = false
        let ownsIsolatedSession = sessionRole === "ephemeral"
        let promptSentToTaskSession = false
        const invalidateOwnedSession = () => {
            if (!ownsIsolatedSession) {
                activeSessionStates?.delete(sessionScopeKey)
            }
        }

        try {
            const supportsImages = Boolean(lease.initResponse.agentCapabilities?.promptCapabilities?.image)
            const systemHash = sha256(systemPrompt)
            const reasoning = resolveProfileReasoningConfig(this.ctx.profile, model.info.capabilities)
            const reasoningSignature = JSON.stringify(reasoning ?? null)
            const prevState = activeSessionStates?.get(sessionScopeKey)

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

            // Compaction only rides the task session when the request really extends the
            // prefix it already holds; otherwise it keeps the isolated session behaviour.
            reusesTaskSession = sessionRole === "compaction" && canSendDelta
            ownsIsolatedSession = sessionRole === "ephemeral" || (sessionRole === "compaction" && !canSendDelta)

            let promptBlocks: ContentBlock[]
            if (canSendDelta) {
                activeSessionId = prevState.sessionId
                const deltaMessages = messages.slice(prevState.syncedInputCount + 1)
                promptBlocks = deltaMessages.flatMap((msg) => serializeMessageToContentBlocks(msg, supportsImages))
                if (promptBlocks.length === 0) {
                    promptBlocks = [{ type: "text", text: "Continue." }]
                }
            } else {
                // Only a scope this request is replacing may be closed. A compaction
                // fallback leaves the task session intact for the turns that follow it.
                if (!ownsIsolatedSession && prevState && prevState.clientRef === lease.client && lease.client.isAlive()) {
                    await lease.client.closeSession(prevState.sessionId)
                }
                const systemInstructionsText =
                    systemPrompt.trim().length > 0
                        ? `[System Instructions]\n${MODE_A_HOST_GUARDRAIL}\n\n${systemPrompt}`
                        : `[System Instructions]\n${MODE_A_HOST_GUARDRAIL}`
                const useMetaSystemPrompt = supportsAcpSystemPromptAppend(lease.initResponse)
                const sessionRes = await lease.client.newSession({
                    cwd,
                    ...(useMetaSystemPrompt ? { systemPromptAppend: systemInstructionsText } : {}),
                })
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

                promptBlocks = useMetaSystemPrompt ? [] : [{ type: "text", text: systemInstructionsText }]
                for (const msg of messages) {
                    promptBlocks.push(...serializeMessageToContentBlocks(msg, supportsImages))
                }
                if (promptBlocks.length === 0) {
                    promptBlocks.push({ type: "text", text: "Continue." })
                }
            }

            const sessionId = activeSessionId
            const promptBatches = partitionAcpPromptBlocks(promptBlocks)
            let emitOutput = promptBatches.length <= 1
            const queue = createAsyncQueue<ApiProviderStreamChunk>(cleanupAbort)
            let lastUsage: { used: number; size: number } | undefined
            // The CLI reports an exhausted quota as assistant text. On the final
            // batch, hold the first matching chunk (and preserve any subsequent
            // chunks in order) until verified against `agy usage --json`. On
            // intermediate context-upload batches, capture any quota warning so
            // remaining batches stop immediately instead of burning time/tokens.
            let sawAssistantContent = false
            let heldQuotaWarning: string | undefined
            const pendingPostWarningChunks: ApiProviderStreamChunk[] = []
            let intermediateQuotaWarning: string | undefined

            unregisterHandlers = lease.client.registerSessionHandlers(sessionId, {
                onPermission: async (req) => rejectAllAcpPermissions(req),
                onUpdate: (update: SessionUpdate) => {
                    if (update.sessionUpdate === "agent_thought_chunk" && update.content.type === "text") {
                        // A batch that only uploads context is not the reply, so nothing it
                        // says may count as content of this request, but it still proves the
                        // transport is actively advancing.
                        if (!emitOutput) {
                            options?.onStreamActivity?.()
                            return
                        }
                        const chunk: ApiProviderStreamChunk = {
                            type: "reasoning",
                            reasoning: update.content.text,
                        }
                        if (heldQuotaWarning !== undefined) {
                            pendingPostWarningChunks.push(chunk)
                            return
                        }
                        sawAssistantContent = true
                        queue.push(chunk)
                    } else if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
                        if (!emitOutput) {
                            options?.onStreamActivity?.()
                            if (intermediateQuotaWarning === undefined && isQuotaWarningText(update.content.text)) {
                                intermediateQuotaWarning = update.content.text
                            }
                            return
                        }
                        if (!sawAssistantContent && heldQuotaWarning === undefined && isQuotaWarningText(update.content.text)) {
                            heldQuotaWarning = update.content.text
                            return
                        }
                        const chunk: ApiProviderStreamChunk = {
                            type: "text",
                            text: update.content.text,
                        }
                        if (heldQuotaWarning !== undefined) {
                            pendingPostWarningChunks.push(chunk)
                            return
                        }
                        sawAssistantContent = true
                        queue.push(chunk)
                    } else if (update.sessionUpdate === "usage_update") {
                        if (!emitOutput) {
                            options?.onStreamActivity?.()
                        }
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
                    const sentAtMs = Date.now()
                    let finalResponse: PromptResponse = { stopReason: "end_turn" }
                    for (let batchIndex = 0; batchIndex < promptBatches.length; batchIndex += 1) {
                        if (abortController.signal.aborted) {
                            finalResponse = { stopReason: "cancelled" }
                            break
                        }
                        emitOutput = batchIndex === promptBatches.length - 1
                        intermediateQuotaWarning = undefined
                        if (reusesTaskSession) {
                            promptSentToTaskSession = true
                        }
                        finalResponse = await lease.client.prompt(sessionId, promptBatches[batchIndex]!, {
                            cancellationSignal: abortController.signal,
                        })
                        if (finalResponse.stopReason === "cancelled" || abortController.signal.aborted) {
                            break
                        }
                        if (!emitOutput) {
                            options?.onStreamActivity?.()
                            if (intermediateQuotaWarning !== undefined) {
                                const limit = await this.verifyUsageLimit(intermediateQuotaWarning, abortController.signal)
                                if (limit) {
                                    invalidateOwnedSession()
                                    queue.fail(new UsageLimitError(limit))
                                    return
                                }
                            }
                        }
                    }
                    if (heldQuotaWarning !== undefined && !abortController.signal.aborted) {
                        const limit = await this.verifyUsageLimit(heldQuotaWarning, abortController.signal)
                        if (limit) {
                            invalidateOwnedSession()
                            queue.fail(new UsageLimitError(limit))
                            return
                        }
                        // The warning did not agree with the account's usage, so it is
                        // ordinary model output and must reach the reply in exact order.
                        queue.push({ type: "text", text: heldQuotaWarning })
                        for (const chunk of pendingPostWarningChunks) {
                            queue.push(chunk)
                        }
                    }
                    if (!ownsIsolatedSession && !reusesTaskSession) {
                        if (finalResponse.stopReason !== "cancelled" && !abortController.signal.aborted) {
                            activeSessionStates?.set(sessionScopeKey, {
                                sessionId,
                                clientRef: lease.client,
                                systemPromptHash: systemHash,
                                modelId: model.id,
                                reasoningSignature,
                                syncedInputCount: messages.length,
                                syncedInputHash: hashMessages(messages),
                            })
                        } else {
                            activeSessionStates?.delete(sessionScopeKey)
                        }
                    }
                    const promptUsage = extractAcpPromptUsage(finalResponse)
                    const hasMeasuredPromptUsage =
                        promptUsage !== undefined &&
                        (promptUsage.inputTokens > 0 ||
                            promptUsage.outputTokens > 0 ||
                            (promptUsage.cacheReadTokens ?? 0) > 0 ||
                            (promptUsage.cacheWriteTokens ?? 0) > 0 ||
                            (promptUsage.totalTokens ?? 0) > 0)
                    if (hasMeasuredPromptUsage) {
                        const cost = ApiHandler.calculateUsageCost(
                            model.info.pricing,
                            {
                                inputTokens: promptUsage.inputTokens,
                                outputTokens: promptUsage.outputTokens,
                                cacheReadTokens: promptUsage.cacheReadTokens,
                                cacheWriteTokens: promptUsage.cacheWriteTokens,
                                thoughtsTokenCount:
                                    promptUsage.thoughtsTokenCount !== undefined
                                        ? Math.min(promptUsage.thoughtsTokenCount, promptUsage.outputTokens)
                                        : undefined,
                            },
                            sentAtMs,
                        )
                        queue.push({
                            type: "usage",
                            inputTokens: promptUsage.inputTokens,
                            outputTokens: promptUsage.outputTokens,
                            ...(promptUsage.cacheReadTokens !== undefined
                                ? { cacheReadTokens: promptUsage.cacheReadTokens }
                                : {}),
                            ...(promptUsage.cacheWriteTokens !== undefined
                                ? { cacheWriteTokens: promptUsage.cacheWriteTokens }
                                : {}),
                            ...(promptUsage.thoughtsTokenCount !== undefined
                                ? { thoughtsTokenCount: promptUsage.thoughtsTokenCount }
                                : {}),
                            ...(cost.kind === "calculated" ? { totalCost: cost.amount, currency: cost.currency } : {}),
                            stopReason: toStopReason(finalResponse.stopReason),
                        })
                    } else if (lastUsage) {
                        const cost = ApiHandler.calculateUsageCost(
                            model.info.pricing,
                            {
                                inputTokens: lastUsage.used,
                                outputTokens: 0,
                            },
                            sentAtMs,
                        )
                        queue.push({
                            type: "usage",
                            inputTokens: lastUsage.used,
                            outputTokens: 0,
                            ...(cost.kind === "calculated" ? { totalCost: cost.amount, currency: cost.currency } : {}),
                            stopReason: toStopReason(finalResponse.stopReason),
                        })
                    } else {
                        queue.push({
                            type: "usage",
                            inputTokens: 0,
                            outputTokens: 0,
                            stopReason: toStopReason(finalResponse.stopReason),
                        })
                    }
                    queue.finish()
                } catch (error) {
                    invalidateOwnedSession()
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
            invalidateOwnedSession()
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
            if (ownsIsolatedSession && activeSessionId && !evicted && lease.client.isAlive()) {
                await lease.client.closeSession(activeSessionId)
            }
            if (reusesTaskSession && promptSentToTaskSession) {
                // The compaction turn now belongs to the task session, so the recorded
                // prefix no longer describes it: the next task turn builds its own.
                activeSessionStates?.delete(sessionScopeKey)
                if (activeSessionId && !evicted && lease.client.isAlive()) {
                    await lease.client.closeSession(activeSessionId)
                }
            }
            if (!evicted) {
                lease.release()
            }
        }
    }
}
