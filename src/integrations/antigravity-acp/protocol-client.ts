import type { ChildProcess } from "node:child_process"
import { Readable, Writable } from "node:stream"
import {
    AGENT_METHODS,
    CLIENT_METHODS,
    type ClientConnection,
    type ContentBlock,
    client as createAcpClient,
    type InitializeResponse,
    type NewSessionResponse,
    ndJsonStream,
    PROTOCOL_VERSION,
    type PromptResponse,
    RequestError,
    type SessionConfigOption,
    type SessionConfigSelectGroup,
    type SessionConfigSelectOption,
    type SetSessionConfigOptionResponse,
} from "@agentclientprotocol/sdk"
import type { ReasoningConfig } from "@shared/proto/dline/provider/common"
import { ExtensionRegistryInfo } from "@/registry"
import { buildAcpLaunchArgs, spawnAntigravityProcess, terminateProcessTree } from "./binary"
import { rejectAllAcpPermissions } from "./permission-bridge"
import type {
    AntigravityAcpLaunchConfig,
    AntigravityDiscoveredModel,
    AntigravityModelCatalogExtraction,
    AntigravityPromptUsage,
    AntigravitySessionHandlers,
    AntigravityThoughtLevelExtraction,
    AntigravityThoughtLevelOption,
} from "./types"

const MAX_STDERR_LINES = 40
const MAX_STDERR_LINE_LENGTH = 500

/** Redact bearer tokens, OAuth query codes, and API keys from ACP stderr/error text. */
export function sanitizeAcpText(raw: string): string {
    return raw
        .replace(/Bearer\s+[A-Za-z0-9\-._~+/]+=*/gi, "Bearer [REDACTED]")
        .replace(/(access_token|refresh_token|id_token|token|code|client_secret)=([^\s&"']+)/gi, "$1=[REDACTED]")
        .replace(/\bAIza[0-9A-Za-z\-_]{10,}\b/g, "[REDACTED_GOOGLE_KEY]")
        .replace(/\bya29\.[0-9A-Za-z\-_]+\b/g, "[REDACTED_OAUTH_TOKEN]")
        .trim()
}

export function isAuthRequiredError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false
    const code = (error as { code?: unknown }).code
    if (code === -32000) return true
    if (error instanceof RequestError && error.code === -32000) return true
    const cause = (error as { cause?: unknown }).cause
    return cause ? isAuthRequiredError(cause) : false
}

export function isMethodNotFoundError(error: unknown): boolean {
    if (!error || typeof error !== "object") return false
    const code = (error as { code?: unknown }).code
    return code === -32601
}

export function isKeyringLockedText(text: string): boolean {
    return /libsecret|gnome-keyring|cannot autolaunch d-bus|keyring.*locked|secret service.*unavailable/i.test(text)
}

const THOUGHT_LEVEL_OPTION_IDS = new Set(["thought_level", "effort", "reasoning_effort", "thinking_level", "thinking"])
const DISABLE_THOUGHT_VALUES = new Set(["none", "off", "disabled", "0"])

function isConfigOptionGroup(item: SessionConfigSelectOption | SessionConfigSelectGroup): item is SessionConfigSelectGroup {
    return "group" in item && Array.isArray((item as SessionConfigSelectGroup).options)
}

function flattenSelectOptionEntries(
    entries: readonly (SessionConfigSelectOption | SessionConfigSelectGroup)[],
): Array<{ option: SessionConfigSelectOption; group?: string }> {
    const flattened: Array<{ option: SessionConfigSelectOption; group?: string }> = []
    for (const entry of entries) {
        if (isConfigOptionGroup(entry)) {
            for (const subOption of entry.options) {
                flattened.push({ option: subOption, group: entry.name })
            }
        } else {
            flattened.push({ option: entry })
        }
    }
    return flattened
}

/** Whether the ACP server advertises in-memory `systemPrompt.append` via `session/new` `_meta.antigravity`. */
export function supportsAcpSystemPromptAppend(initResponse: InitializeResponse | undefined): boolean {
    const meta = initResponse?.agentCapabilities?._meta as { antigravity?: { systemPrompt?: { append?: unknown } } } | undefined
    return meta?.antigravity?.systemPrompt?.append === true
}

function readNonNegativeTokenCount(record: Record<string, unknown>, key: string): number | undefined {
    const value = record[key]
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
        return undefined
    }
    return Math.floor(value)
}

/**
 * Extract and normalize ACP v1 unstable `PromptResponse.usage` to Dline's disjoint-input,
 * thought-inclusive-output token accounting contract.
 */
export function extractAcpPromptUsage(
    response: PromptResponse | { usage?: unknown } | undefined,
): AntigravityPromptUsage | undefined {
    const rawUsage = (response as { usage?: unknown } | undefined)?.usage
    if (!rawUsage || typeof rawUsage !== "object" || Array.isArray(rawUsage)) {
        return undefined
    }
    const record = rawUsage as Record<string, unknown>
    const rawInput = readNonNegativeTokenCount(record, "inputTokens")
    const rawOutput = readNonNegativeTokenCount(record, "outputTokens")
    const cachedRead = readNonNegativeTokenCount(record, "cachedReadTokens")
    const cachedWrite = readNonNegativeTokenCount(record, "cachedWriteTokens")
    const thoughtTokens = readNonNegativeTokenCount(record, "thoughtTokens")
    const totalTokens = readNonNegativeTokenCount(record, "totalTokens")

    if (
        rawInput === undefined &&
        rawOutput === undefined &&
        cachedRead === undefined &&
        cachedWrite === undefined &&
        thoughtTokens === undefined &&
        totalTokens === undefined
    ) {
        return undefined
    }

    let inputTokens = rawInput ?? 0
    let outputTokens = rawOutput ?? 0
    const cachedTotal = (cachedRead ?? 0) + (cachedWrite ?? 0)

    // Normalize servers whose `inputTokens` includes cached tokens while keeping disjoint totals untouched.
    if (
        totalTokens !== undefined &&
        cachedTotal > 0 &&
        inputTokens >= cachedTotal &&
        inputTokens + cachedTotal + outputTokens > totalTokens &&
        inputTokens + outputTokens <= totalTokens
    ) {
        inputTokens -= cachedTotal
    }

    // Normalize servers whose `outputTokens` excludes reasoning tokens while keeping inclusive totals untouched.
    if (
        totalTokens !== undefined &&
        thoughtTokens !== undefined &&
        thoughtTokens > 0 &&
        inputTokens + cachedTotal + outputTokens + thoughtTokens === totalTokens
    ) {
        outputTokens += thoughtTokens
    }

    return {
        inputTokens,
        outputTokens,
        ...(cachedRead !== undefined ? { cacheReadTokens: cachedRead } : {}),
        ...(cachedWrite !== undefined ? { cacheWriteTokens: cachedWrite } : {}),
        ...(thoughtTokens !== undefined ? { thoughtsTokenCount: thoughtTokens } : {}),
        ...(totalTokens !== undefined ? { totalTokens } : {}),
    }
}

/** Extract selectable models and the backing configId from ACP `configOptions`. */
export function extractModelsFromConfigOptions(
    configOptions?: readonly SessionConfigOption[] | null,
): AntigravityModelCatalogExtraction {
    if (!configOptions?.length) {
        return { models: [] }
    }

    const modelOption =
        configOptions.find((option) => option.type === "select" && option.category === "model") ??
        configOptions.find((option) => option.type === "select" && option.id === "model")

    if (!modelOption || modelOption.type !== "select") {
        return { models: [] }
    }

    const models: AntigravityDiscoveredModel[] = flattenSelectOptionEntries(modelOption.options).map(({ option, group }) => ({
        id: option.value,
        name: option.name || option.value,
        description: option.description ?? undefined,
        ...(group ? { group } : {}),
    }))

    return {
        configId: modelOption.id,
        currentValue: modelOption.currentValue,
        models,
    }
}

const KNOWN_ACP_EFFORT_ORDER = ["minimal", "low", "medium", "high", "xhigh", "max"] as const

/**
 * Infer exact supported effort levels per base model from ACP `session.models.availableModels`
 * (e.g. `gemini-4-neon-xhigh`, `claude-opus-5-5-high`, or fixed `gemini-pro-orchestrator-neon`).
 */
export function extractPerModelEffortLevels(
    session: NewSessionResponse | { models?: unknown } | undefined,
    models: readonly AntigravityDiscoveredModel[],
): Map<string, readonly string[]> {
    const result = new Map<string, readonly string[]>()
    const availableModels = (session as { models?: { availableModels?: ReadonlyArray<{ modelId?: unknown }> } } | undefined)
        ?.models?.availableModels
    if (!Array.isArray(availableModels) || availableModels.length === 0 || models.length === 0) {
        return result
    }

    const availableIds = new Set<string>()
    for (const entry of availableModels) {
        if (typeof entry?.modelId === "string" && entry.modelId.trim().length > 0) {
            availableIds.add(entry.modelId.trim())
        }
    }
    if (availableIds.size === 0) {
        return result
    }

    const hasAnyEffortVariants = models.some((item) =>
        KNOWN_ACP_EFFORT_ORDER.some((effort) => availableIds.has(`${item.id}-${effort}`)),
    )
    if (!hasAnyEffortVariants) {
        return result
    }

    for (const item of models) {
        const matched = KNOWN_ACP_EFFORT_ORDER.filter((effort) => availableIds.has(`${item.id}-${effort}`))
        if (matched.length > 0) {
            result.set(item.id, matched)
        } else if (availableIds.has(item.id)) {
            result.set(item.id, [])
        }
    }
    return result
}

/** Extract selectable thinking / effort options and backing configId from ACP `configOptions`. */
export function extractThoughtLevelFromConfigOptions(
    configOptions?: readonly SessionConfigOption[] | null,
): AntigravityThoughtLevelExtraction {
    if (!configOptions?.length) {
        return { options: [] }
    }

    const thoughtOption =
        configOptions.find((option) => option.type === "select" && option.category === "thought_level") ??
        configOptions.find((option) => option.type === "select" && THOUGHT_LEVEL_OPTION_IDS.has(option.id.toLowerCase()))

    if (!thoughtOption || thoughtOption.type !== "select") {
        return { options: [] }
    }

    const options: AntigravityThoughtLevelOption[] = flattenSelectOptionEntries(thoughtOption.options).map(({ option }) => ({
        value: option.value,
        name: option.name || option.value,
        description: option.description ?? undefined,
    }))

    return {
        configId: thoughtOption.id,
        currentValue: thoughtOption.currentValue,
        options,
    }
}

/**
 * Apply Profile reasoning preferences to an active ACP session's `thought_level` config option.
 * Returns the updated `configOptions` snapshot when a change was sent.
 */
export async function applyAcpThoughtLevel(
    client: Pick<AntigravityAcpClient, "setConfigOption">,
    sessionId: string,
    configOptions: readonly SessionConfigOption[] | null | undefined,
    reasoning: ReasoningConfig | undefined,
): Promise<readonly SessionConfigOption[] | undefined> {
    if (!reasoning) {
        return configOptions ?? undefined
    }
    const thought = extractThoughtLevelFromConfigOptions(configOptions)
    if (!thought.configId || thought.options.length === 0) {
        return configOptions ?? undefined
    }

    let targetValue: string | undefined
    const trimmedEffort = reasoning.effort?.trim()
    if (reasoning.enableThinking === false || trimmedEffort?.toLowerCase() === "none") {
        targetValue = thought.options.find((opt) => DISABLE_THOUGHT_VALUES.has(opt.value.toLowerCase()))?.value
    } else if (trimmedEffort) {
        const exact = thought.options.find((opt) => opt.value === trimmedEffort)
        const ci = exact ?? thought.options.find((opt) => opt.value.toLowerCase() === trimmedEffort.toLowerCase())
        targetValue = ci?.value
    }

    if (targetValue !== undefined && targetValue !== thought.currentValue) {
        const updated = await client.setConfigOption(sessionId, thought.configId, targetValue)
        if (updated?.configOptions?.length) {
            return updated.configOptions
        }
    }
    return configOptions ?? undefined
}

/**
 * Manages a single spawned `agy acp` process and its `@agentclientprotocol/sdk` v1 client connection.
 */
export class AntigravityAcpClient {
    private readonly child: ChildProcess
    private readonly connection: ClientConnection
    private readonly sessionHandlers = new Map<string, AntigravitySessionHandlers>()
    private readonly stderrLines: string[] = []
    private disposed = false
    private initializedResponse: InitializeResponse | undefined
    private initializePromise: Promise<InitializeResponse> | undefined

    constructor(binaryPath: string, launchConfig: AntigravityAcpLaunchConfig) {
        const args = buildAcpLaunchArgs(launchConfig)
        this.child = spawnAntigravityProcess(binaryPath, args, {
            cwd: launchConfig.cwd,
            env: {
                ...process.env,
                ...(launchConfig.env ?? {}),
                ...(launchConfig.autoCompactTokens === undefined
                    ? {}
                    : { AGY_CLI_AUTO_COMPACT_OVERRIDE: String(launchConfig.autoCompactTokens) }),
            },
            stdio: ["pipe", "pipe", "pipe"],
        })

        const childStdin = this.child.stdin
        const childStdout = this.child.stdout
        const childStderr = this.child.stderr
        if (!childStdin || !childStdout || !childStderr) {
            throw new Error("Antigravity ACP child process stdio pipes are unavailable.")
        }

        // Swallow broken-pipe writes if the subprocess exits abruptly.
        childStdin.on("error", () => {})

        childStderr.on("data", (chunk: Buffer) => {
            const text = chunk.toString("utf8")
            for (const rawLine of text.split(/\r?\n/)) {
                const sanitized = sanitizeAcpText(rawLine)
                if (!sanitized) continue
                this.stderrLines.push(sanitized.slice(0, MAX_STDERR_LINE_LENGTH))
                if (this.stderrLines.length > MAX_STDERR_LINES) {
                    this.stderrLines.shift()
                }
            }
        })

        const writable = Writable.toWeb(childStdin) as unknown as WritableStream<Uint8Array>
        const readable = Readable.toWeb(childStdout) as unknown as ReadableStream<Uint8Array>
        const stream = ndJsonStream(writable, readable)

        const acpApp = createAcpClient({ name: "dline-antigravity-acp" })
            .onNotification(CLIENT_METHODS.session_update, ({ params }) => {
                const listener = this.sessionHandlers.get(params.sessionId)?.onUpdate
                listener?.(params.update)
            })
            .onRequest(CLIENT_METHODS.session_request_permission, async ({ params }) => {
                const handler = this.sessionHandlers.get(params.sessionId)?.onPermission
                if (!handler) {
                    return rejectAllAcpPermissions(params)
                }
                return await handler(params)
            })

        this.connection = acpApp.connect(stream)

        this.child.on("exit", () => {
            this.connection.close()
        })
    }

    get pid(): number | undefined {
        return this.child.pid
    }

    isAlive(): boolean {
        return !this.disposed && this.child.exitCode === null && !this.child.killed && !this.connection.signal.aborted
    }

    onExit(listener: () => void): () => void {
        if (this.child.exitCode !== null) {
            listener()
            return () => undefined
        }
        this.child.once("exit", listener)
        return () => {
            this.child.off("exit", listener)
        }
    }

    getSanitizedStderr(): string {
        return this.stderrLines.join("\n")
    }

    getLastInitializeResponse(): InitializeResponse | undefined {
        return this.initializedResponse
    }

    async initialize(options?: { enableTerminalAuth?: boolean }): Promise<InitializeResponse> {
        if (this.initializedResponse) {
            return this.initializedResponse
        }
        if (this.initializePromise) {
            return await this.initializePromise
        }

        const run = async (): Promise<InitializeResponse> => {
            const response = await this.connection.agent.request(AGENT_METHODS.initialize, {
                protocolVersion: PROTOCOL_VERSION,
                clientInfo: {
                    name: ExtensionRegistryInfo.name || "dline",
                    version: process.env.npm_package_version || "0.14.4",
                },
                clientCapabilities: {
                    fs: {
                        readTextFile: false,
                        writeTextFile: false,
                    },
                    terminal: false,
                    auth: {
                        terminal: options?.enableTerminalAuth ?? true,
                    },
                },
            })
            this.initializedResponse = response
            return response
        }

        this.initializePromise = run()
        try {
            return await this.initializePromise
        } catch (error) {
            this.initializePromise = undefined
            throw error
        }
    }

    async authenticate(methodId: string): Promise<void> {
        await this.connection.agent.request(AGENT_METHODS.authenticate, { methodId })
    }

    async logout(): Promise<void> {
        await this.connection.agent.request(AGENT_METHODS.logout, {})
    }

    async newSession(params: {
        cwd: string
        additionalDirectories?: readonly string[]
        systemPromptAppend?: string
    }): Promise<NewSessionResponse> {
        return await this.connection.agent.request(AGENT_METHODS.session_new, {
            cwd: params.cwd,
            mcpServers: [],
            ...(params.additionalDirectories?.length ? { additionalDirectories: [...params.additionalDirectories] } : {}),
            ...(params.systemPromptAppend
                ? {
                      _meta: {
                          antigravity: {
                              systemPrompt: {
                                  append: params.systemPromptAppend,
                              },
                          },
                      },
                  }
                : {}),
        })
    }

    async setConfigOption(sessionId: string, configId: string, value: string): Promise<SetSessionConfigOptionResponse> {
        return await this.connection.agent.request(AGENT_METHODS.session_set_config_option, {
            sessionId,
            configId,
            value,
        })
    }

    async prompt(
        sessionId: string,
        blocks: ContentBlock[],
        options?: { cancellationSignal?: AbortSignal },
    ): Promise<PromptResponse> {
        return await this.connection.agent.request(
            AGENT_METHODS.session_prompt,
            {
                sessionId,
                prompt: blocks,
            },
            options?.cancellationSignal
                ? {
                      cancellationSignal: options.cancellationSignal,
                      stopWaitingOnCancel: false,
                  }
                : undefined,
        )
    }

    async cancel(sessionId: string): Promise<void> {
        if (!this.isAlive()) return
        await this.connection.agent.notify(AGENT_METHODS.session_cancel, { sessionId }).catch(() => undefined)
    }

    async closeSession(sessionId: string): Promise<void> {
        if (!this.isAlive()) return
        await this.connection.agent.request(AGENT_METHODS.session_close, { sessionId }).catch(() => undefined)
    }

    registerSessionHandlers(sessionId: string, handlers: AntigravitySessionHandlers): () => void {
        this.sessionHandlers.set(sessionId, handlers)
        return () => {
            if (this.sessionHandlers.get(sessionId) === handlers) {
                this.sessionHandlers.delete(sessionId)
            }
        }
    }

    async dispose(): Promise<void> {
        if (this.disposed) return
        this.disposed = true
        this.sessionHandlers.clear()
        this.connection.close()
        await terminateProcessTree(this.child)
    }
}
