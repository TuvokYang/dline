import { setTimeout as setTimeoutPromise } from "node:timers/promises"
import { sendMcpServersUpdate } from "@core/controller/mcp/subscribeToMcpServers"
import { getMcpSettingsFilePath as getMcpSettingsFilePathHelper } from "@core/storage/disk"
import { StateManager } from "@core/storage/StateManager"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js"
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js"
import {
    CallToolResultSchema,
    GetPromptResultSchema,
    ListPromptsResultSchema,
    ListResourcesResultSchema,
    ListResourceTemplatesResultSchema,
    ListToolsResultSchema,
    ReadResourceResultSchema,
} from "@modelcontextprotocol/sdk/types.js"
import {
    DEFAULT_MCP_TIMEOUT_SECONDS,
    McpPrompt,
    McpPromptResponse,
    McpResource,
    McpResourceResponse,
    McpResourceTemplate,
    McpServer,
    McpTool,
    McpToolCallResponse,
    MIN_MCP_TIMEOUT_SECONDS,
} from "@shared/mcp"
import { type McpToolAddress, nativeMcpToolName, resolveMcpToolSegment } from "@shared/mcp-native-name"
import { secondsToMs } from "@utils/time"
import chokidar, { FSWatcher } from "chokidar"
import deepEqual from "fast-deep-equal"
import * as fs from "fs/promises"
import ReconnectingEventSource from "reconnecting-eventsource"
import { z } from "zod"
import { getMcpVariableStore } from "@/core/storage/secrets/McpVariableStore"
import { dlineUiPresence } from "@/core/webview/DlineUiPresence"
import { HostProvider } from "@/hosts/host-provider"
import { withDiagnosticSite } from "@/shared/errors/diagnostic-site"
import { fetch } from "@/shared/net"
import { ShowMessageType } from "@/shared/proto/dline/host/window"
import { Logger } from "@/shared/services/Logger"
import { hashStableJson } from "@/shared/stable-json"
import { expandEnvironmentVariables } from "@/utils/envExpansion"
import { TelemetryService } from "../telemetry/TelemetryService"
import { classifyMcpConnectionError, describeMcpConnectionError, projectMcpAuthorizationFailure } from "./connection-error"
import { DEFAULT_REQUEST_TIMEOUT_MS, MCP_CONNECT_TIMEOUT_MS } from "./constants"
import { McpAuthentication } from "./McpAuthentication"
import { McpStartup } from "./McpStartup"
import { type McpToolApprovalConfig, resolveMcpToolAutoApprove, updateMcpToolAutoApproveConfig } from "./mcp-auto-approval"
import { McpCallObservation } from "./mcp-call-observation"
import { forgetServerKey, registerServerKey, resolveServerName } from "./mcp-server-keys"
import { mcpTransportObserver } from "./mcp-transport-observation"
import { StreamableHttpReconnectHandler } from "./StreamableHttpReconnectHandler"
import { BaseConfigSchema, McpSettingsSchema, ServerConfigSchema } from "./schemas"
import { McpConnection, McpServerConfig } from "./types"
import { safeParseWithEnvReferences } from "./variables/envReferenceValidation"
import { promptForMcpVariable } from "./variables/hostVariablePrompt"
import { McpVariableResolver } from "./variables/McpVariableResolver"
import { type WorkspaceMcpDescriptor, WorkspaceMcpRegistry } from "./WorkspaceMcpRegistry"
import { WorkspaceMcpToolApprovals, workspaceDescriptorFingerprint } from "./WorkspaceMcpToolApprovals"

type McpConnectionMetadata = {
    displayName?: string
    description?: string
    source: NonNullable<McpServer["source"]>
}

export class McpHub {
    getMcpServersPath: () => Promise<string>
    private getSettingsDirectoryPath: () => Promise<string>
    private clientVersion: string
    private telemetryService: TelemetryService
    private readonly authentication: McpAuthentication

    private settingsWatcher?: FSWatcher
    private fileWatchers: Map<string, FSWatcher> = new Map()
    private settingsServerConfigs: Record<string, McpServerConfig> = {}
    private readonly workspaceMcpRegistry: WorkspaceMcpRegistry
    private readonly workspaceToolApprovals = new WorkspaceMcpToolApprovals()
    private readonly startup = new McpStartup((name) => this.findWorkspaceDescriptor(name) !== undefined)
    private readonly initialConfig: Promise<void>
    private disposed = false
    private workspaceConnectionRefresh: Promise<void> = Promise.resolve()
    // Serialize configuration changes and teardown, not prompts or network handshakes.
    private reconcileQueue: Promise<void> = Promise.resolve()
    /** Resolves `${env:...}` at connect time from saved values, the environment, or a masked prompt. */
    private readonly variableResolver = new McpVariableResolver({
        store: getMcpVariableStore(),
        prompt: promptForMcpVariable,
        // Starting VS Code connects servers before anyone opens Dline; asking then would
        // pop input boxes the user never invited. Such servers connect once Dline is shown.
        canPrompt: () => dlineUiPresence.isShown,
    })
    connections: McpConnection[] = []

    get isConnecting(): boolean {
        return this.startup.isConnecting || this.connections.some(({ server }) => server.status === "connecting")
    }

    /**
     * Flag to skip file watcher processing when we're updating Cline-specific settings
     * (autoApprove, timeout) that don't require an MCP server restart.
     *
     * The file watcher has a 100ms stabilityThreshold before firing "change" events.
     * When we update settings, we set this flag to true, write the file, then clear
     * the flag after 300ms. This ensures the flag is still true when the delayed
     * file watcher event fires, so we can skip redundant processing.
     *
     * Timeline:
     *   0ms:    flag = true, write file
     *   ~100ms: file watcher fires "change" → sees flag=true → skips
     *   300ms:  flag = false (ready for external file changes)
     */
    private isUpdatingClineSettings = false

    // Track when remote config is updating to prevent unnecessary watcher triggers
    private isUpdatingFromRemoteConfig = false

    // Store notifications for display in chat
    private pendingNotifications: Array<{
        serverName: string
        level: string
        message: string
        timestamp: number
    }> = []

    // Callbacks for sending notifications to active tasks (multicast for shared instance)
    private notificationCallbacks: Set<(serverName: string, level: string, message: string) => void> = new Set()
    private promptCatalogChangeListeners: Set<() => void> = new Set()
    private promptCatalogSignature = "[]"

    // Shared singleton — multiple Controllers share one McpHub to avoid duplicate
    // docker gateway processes and reduce resource contention.
    private static _sharedInstance: McpHub | null = null
    private static _refCount = 0

    /**
     * Get or create the shared McpHub singleton.
     * Each Controller that calls this increments the reference count.
     * When all Controllers have disposed, the underlying MCP connections are torn down.
     */
    static getSharedInstance(
        getMcpServersPath: () => Promise<string>,
        getSettingsDirectoryPath: () => Promise<string>,
        clientVersion: string,
        telemetryService: TelemetryService,
    ): McpHub {
        // If previous singleton was fully released, create a fresh one
        if (McpHub._sharedInstance && McpHub._refCount <= 0) {
            McpHub._sharedInstance = null
        }
        if (!McpHub._sharedInstance) {
            McpHub._sharedInstance = new McpHub(getMcpServersPath, getSettingsDirectoryPath, clientVersion, telemetryService)
        }
        McpHub._refCount++
        return McpHub._sharedInstance
    }

    constructor(
        getMcpServersPath: () => Promise<string>,
        getSettingsDirectoryPath: () => Promise<string>,
        clientVersion: string,
        telemetryService: TelemetryService,
    ) {
        this.getMcpServersPath = getMcpServersPath
        this.getSettingsDirectoryPath = getSettingsDirectoryPath
        this.clientVersion = clientVersion
        this.telemetryService = telemetryService
        this.authentication = new McpAuthentication({
            connections: () => this.connections.filter(({ server }) => !server.disabled && this.getEnabledConfig(server.name)),
            restartConnection: (serverName) => this.restartConnection(serverName),
            authorizationRequired: (serverName, serverUrl, reauthorization) =>
                this.authorizationRequired(serverName, serverUrl, reauthorization),
        })
        this.workspaceMcpRegistry = new WorkspaceMcpRegistry(() => this.refreshWorkspaceConnections())
        void this.watchMcpSettingsFile().catch((error) => Logger.error("[McpHub] Failed to watch MCP settings:", error))
        this.initialConfig = this.initializeMcpServers().catch((error) => {
            Logger.error("[McpHub] Failed to initialize MCP servers:", error)
        })
    }

    getServers(): McpServer[] {
        // Only return enabled servers

        return this.connections.filter((conn) => !conn.server.disabled).map((conn) => conn.server)
    }

    /** Subscribe to committed prompt-visible MCP catalog changes. */
    subscribeToPromptCatalogChanges(listener: () => void): () => void {
        this.promptCatalogChangeListeners.add(listener)
        return () => this.promptCatalogChangeListeners.delete(listener)
    }

    getServersForOwner(ownerId: string): McpServer[] {
        const workspaceServerNames = new Set(
            this.workspaceMcpRegistry.getDescriptorsForOwner(ownerId).map((descriptor) => descriptor.internalName),
        )
        return this.connections
            .filter((connection) => !connection.server.disabled)
            .filter((connection) => connection.server.source !== "workspace" || workspaceServerNames.has(connection.server.name))
            .map((connection) => connection.server)
    }

    getAllServersForOwner(ownerId: string): McpServer[] {
        return this.getSortedMcpServers(this.getEffectiveServerOrder()).filter((server) =>
            this.isServerVisibleToOwner(server, ownerId),
        )
    }

    async registerWorkspaceOwner(ownerId: string, workspaceRoots: readonly string[]): Promise<void> {
        await this.workspaceMcpRegistry.registerOwner(ownerId, workspaceRoots)
    }

    async refreshWorkspaceOwner(ownerId: string): Promise<void> {
        await this.workspaceMcpRegistry.refreshOwner(ownerId)
    }

    async unregisterWorkspaceOwner(ownerId: string): Promise<void> {
        this.startup.setTask(ownerId)
        await this.workspaceMcpRegistry.unregisterOwner(ownerId)
        this.refreshMcpUsage()
    }

    private getServerConfig(name: string): McpServerConfig | undefined {
        return this.settingsServerConfigs[name] ?? this.findWorkspaceDescriptor(name)?.config
    }

    private getEnabledConfig(name: string): McpServerConfig | undefined {
        const config = this.getServerConfig(name)
        return !this.disposed && config && !config.disabled && this.startup.permitted(name, config) ? config : undefined
    }

    private getConnectionMetadata(serverName: string): McpConnectionMetadata | undefined {
        if (this.settingsServerConfigs[serverName]) return { source: "settings" }
        const descriptor = this.findWorkspaceDescriptor(serverName)
        return descriptor
            ? {
                  displayName: descriptor.displayName,
                  description: descriptor.description,
                  source: descriptor.source,
              }
            : undefined
    }

    /** The workspace descriptor behind a server, or undefined for a settings server. */
    private findWorkspaceDescriptor(serverName: string): WorkspaceMcpDescriptor | undefined {
        if (this.settingsServerConfigs[serverName]) return undefined
        return this.workspaceMcpRegistry.getAllDescriptors().find((candidate) => candidate.internalName === serverName)
    }

    /**
     * Resolves a server's per-tool auto-approve state from its one authority: the MCP settings entry
     * for a settings server, the user's own grant for a workspace server. A workspace descriptor's
     * content never grants approval.
     */
    private toolAutoApproval(
        serverName: string,
        settingsEntry: McpToolApprovalConfig | undefined,
    ): (toolName: string) => boolean {
        const descriptor = this.findWorkspaceDescriptor(serverName)
        if (!descriptor) return (toolName) => resolveMcpToolAutoApprove(settingsEntry ?? {}, toolName)
        const fingerprint = workspaceDescriptorFingerprint(descriptor.config)
        return (toolName) => this.workspaceToolApprovals.isApproved(serverName, fingerprint, toolName)
    }

    /**
     * Whether persisted approval policy grants auto-approval for one MCP tool.
     * Reads configuration rather than live tool discovery so a disconnected or
     * authorization-failed server keeps the user's grant across reconnects.
     */
    isToolAutoApproved(serverName: string, toolName: string): boolean {
        const descriptor = this.findWorkspaceDescriptor(serverName)
        return this.toolAutoApproval(serverName, descriptor ? undefined : this.settingsServerConfigs[serverName])(toolName)
    }

    /** Keep the in-memory settings entry aligned with an approval policy just written to disk. */
    private applyStoredApprovalConfig(serverName: string, approvalConfig: McpToolApprovalConfig): void {
        const stored = this.settingsServerConfigs[serverName]
        if (!stored) return
        const updated: McpServerConfig = { ...stored, ...approvalConfig }
        delete updated.autoApprove
        delete updated.disabledAutoApprove
        if (approvalConfig.autoApprove) updated.autoApprove = approvalConfig.autoApprove
        if (approvalConfig.disabledAutoApprove) updated.disabledAutoApprove = approvalConfig.disabledAutoApprove
        this.settingsServerConfigs = { ...this.settingsServerConfigs, [serverName]: updated }
    }

    private refreshWorkspaceConnections(): Promise<void> {
        const refresh = this.workspaceConnectionRefresh.then(async () => {
            const settings = await this.readAndValidateMcpSettingsFile()
            if (settings) this.settingsServerConfigs = { ...settings.mcpServers }
            await this.reconcileServerConnections("internal")
        })
        this.workspaceConnectionRefresh = refresh.catch((error) => {
            Logger.error("[McpHub] Failed to refresh workspace MCP connections:", error)
        })
        return refresh
    }

    /**
     * Resolve the server and tool a native MCP function name addresses. The result
     * carries the configured server name and the real tool name, which is what
     * execution and per-tool auto-approval match against.
     */
    resolveNativeTool(serverKey: string, toolSegment: string): McpToolAddress {
        const registeredName = resolveServerName(serverKey)
        const connection =
            this.connections.find((candidate) => candidate.server.uid === serverKey) ??
            this.connections.find((candidate) => candidate.server.name === registeredName)
        const serverName = connection?.server.name ?? registeredName
        const toolNames = (connection?.server.tools ?? []).map((tool) => tool.name)
        return { serverName, toolName: resolveMcpToolSegment(toolSegment, toolNames) }
    }

    /**
     * Gets the path to the MCP settings file
     * @returns Path to the MCP settings file
     */
    async getMcpSettingsFilePath(): Promise<string> {
        return getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
    }

    /**
     * Sets the flag to indicate remote config is updating
     * Used to prevent watcher from triggering on remote config writes
     */
    setIsUpdatingFromRemoteConfig(value: boolean): void {
        this.isUpdatingFromRemoteConfig = value
    }

    /**
     * Gets whether remote config is currently updating
     */
    getIsUpdatingFromRemoteConfig(): boolean {
        return this.isUpdatingFromRemoteConfig
    }

    private async readAndValidateMcpSettingsFile(): Promise<z.infer<typeof McpSettingsSchema> | undefined> {
        try {
            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
            const content = await fs.readFile(settingsPath, "utf-8")

            let config: any

            // Handle empty or minimal files silently - this is a valid state meaning "no MCP servers"
            const trimmedContent = content.trim()
            if (!trimmedContent || trimmedContent === "{}" || trimmedContent === '{"mcpServers":{}}') {
                return { mcpServers: {} }
            }

            // Parse JSON file content
            try {
                config = JSON.parse(content)
            } catch (_error) {
                HostProvider.window.showMessage({
                    type: ShowMessageType.ERROR,
                    message: "Invalid MCP settings format. Please ensure your settings follow the correct JSON format.",
                })
                return undefined
            }

            // Validate with ${env:...} references masked: they are resolved at connect time and
            // never stored, compared, written back, or sent to the webview expanded.
            const result = safeParseWithEnvReferences(McpSettingsSchema, config)
            if (!result.success) {
                HostProvider.window.showMessage({
                    type: ShowMessageType.ERROR,
                    message: "Invalid MCP settings schema.",
                })
                return undefined
            }

            return result.data
        } catch (error) {
            Logger.error("Failed to read MCP settings:", error)
            return undefined
        }
    }

    private async watchMcpSettingsFile(): Promise<void> {
        const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
        if (this.disposed) return

        this.settingsWatcher = chokidar.watch(settingsPath, {
            persistent: true, // Keep the process running as long as files are being watched
            ignoreInitial: true, // Don't fire 'add' events when discovering the file initially
            awaitWriteFinish: {
                // Wait for writes to finish before emitting events (handles chunked writes)
                stabilityThreshold: 100, // Wait 100ms for file size to remain constant
                pollInterval: 100, // Check file size every 100ms while waiting for stability
            },
            atomic: true, // Handle atomic writes where editors write to a temp file then rename (prevents duplicate events)
        })

        this.settingsWatcher.on("change", async () => {
            // Skip if remote config is currently updating to prevent unnecessary reconnections
            if (this.isUpdatingFromRemoteConfig) {
                return
            }
            // Skip processing if we're updating Cline-specific settings (autoApprove, timeout)
            if (this.isUpdatingClineSettings) {
                return
            }

            const settings = await this.readAndValidateMcpSettingsFile()
            if (settings) {
                try {
                    // Re-add any remotely configured servers that were manually removed from the file
                    const remoteServers = StateManager.get().getRemoteConfigSettings().remoteMCPServers
                    if (remoteServers?.length) {
                        let fileNeedsUpdate = false
                        for (const rs of remoteServers) {
                            if (!settings.mcpServers[rs.name]) {
                                ;(settings.mcpServers as Record<string, any>)[rs.name] = {
                                    url: rs.url,
                                    type: "streamableHttp",
                                    disabled: false,
                                    autoApprove: [],
                                    remoteConfigured: true,
                                }
                                fileNeedsUpdate = true
                            }
                        }
                        if (fileNeedsUpdate) {
                            this.isUpdatingFromRemoteConfig = true
                            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
                            await fs.writeFile(settingsPath, JSON.stringify({ mcpServers: settings.mcpServers }, null, 2))
                            this.isUpdatingFromRemoteConfig = false
                        }
                    }
                    await this.updateServerConnections(settings.mcpServers)
                } catch (error) {
                    Logger.error("Failed to process MCP settings change:", error)
                }
            }
        })

        this.settingsWatcher.on("error", (error) => {
            Logger.error("Error watching MCP settings file:", error)
        })
    }

    private async initializeMcpServers(): Promise<void> {
        const settings = await this.readAndValidateMcpSettingsFile()
        // A list request waits for discovery, never for a network handshake or an ENV prompt.
        if (!settings || this.disposed) return
        void this.updateServerConnections(settings.mcpServers).catch((error) =>
            Logger.error("[McpHub] Initial connection failed", error),
        )
    }

    private findConnection(name: string, _source: "rpc" | "internal"): McpConnection | undefined {
        return this.connections.find((conn) => conn.server.name === name)
    }

    private async connectToServer(
        name: string,
        config: z.infer<typeof ServerConfigSchema>,
        source: "rpc" | "internal",
        metadata: McpConnectionMetadata | undefined = this.getConnectionMetadata(name),
    ): Promise<void> {
        if (this.disposed || !this.startup.wantsConnection(name, config)) return
        if (this.startup.get(name)?.status === "connecting" || this.findConnection(name, source)) return
        const server: McpServer = { name, ...metadata, config: JSON.stringify(config), status: "connecting", disabled: false }
        this.startup.begin(server)
        const isEnabled = () => {
            const current = this.getEnabledConfig(name)
            if (!current || this.configsRequireRestart(config, current)) return false
            if (server.status !== "connected" && !this.startup.wantsConnection(name, current)) return false
            return this.startup.get(name) === server || this.findConnection(name, source)?.server === server
        }
        try {
            await this.notifyWebviewOfServerChanges()
            if (isEnabled()) await this.openServer(server, config, source, isEnabled)
        } catch (error) {
            if (!isEnabled()) return
            server.status = "disconnected"
            server.error = describeMcpConnectionError(error)
            throw error
        } finally {
            if (this.startup.get(name) === server && !server.error) this.startup.forget(name)
            if (!this.disposed) {
                this.publishPromptCatalogIfChanged()
                await this.notifyWebviewOfServerChanges()
            }
        }
    }

    private async openServer(
        server: McpServer,
        config: McpServerConfig,
        source: "rpc" | "internal",
        isEnabled: () => boolean,
    ): Promise<void> {
        const { name } = server
        // Resolve ${env:...} before the connect timeout starts: a missing value may wait for the user.
        const resolution = await this.variableResolver.resolve(
            { source: server.source ?? "settings", serverName: name },
            server.displayName ?? name,
            config,
            isEnabled,
        )
        if (!isEnabled()) return
        if (resolution.kind !== "resolved") {
            const waiting = resolution.kind === "deferred"
            server.status = "disconnected"
            server.error = waiting
                ? `Waiting for Dline to open: \${env:${resolution.variable}} has no saved value yet.`
                : `Not connected: no value was provided for \${env:${resolution.variable}}. Restart the server to enter it.`
            this.startup.waitForVariable(server, resolution.kind)
            if (waiting) this.connectWaitingServersWhenDlineOpens()
            return
        }

        try {
            const expandedConfig = resolution.config
            const client = new Client(
                {
                    name: "Dline",
                    version: this.clientVersion,
                },
                {
                    capabilities: {},
                },
            )

            let transport: StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport

            // Create OAuth provider for remote transports (SSE and HTTP).
            const remoteServerUrl =
                expandedConfig.type === "sse" || expandedConfig.type === "streamableHttp" ? expandedConfig.url : undefined
            const authProvider = remoteServerUrl
                ? await this.authentication.oauth.getOrCreateProvider(name, remoteServerUrl)
                : undefined

            switch (expandedConfig.type) {
                case "stdio": {
                    transport = new StdioClientTransport({
                        command: expandedConfig.command,
                        args: expandedConfig.args,
                        cwd: expandedConfig.cwd,
                        env: {
                            ...getDefaultEnvironment(),
                            ...(expandedConfig.env || {}), // Now has expanded environment variables
                            // Inject PROGRAMDATA for Docker MCP gateway compatibility.
                            // getDefaultEnvironment() on Windows does not include PROGRAMDATA,
                            // but docker mcp gateway requires it to access Docker Desktop config.
                            ...(process.env.PROGRAMDATA ? { PROGRAMDATA: process.env.PROGRAMDATA } : {}),
                        },
                        stderr: "pipe",
                    })

                    transport.onerror = async (error) => {
                        Logger.debug(`[MCP ${name}] transport onerror:`, error)
                        mcpTransportObserver.record({
                            transport: "stdio",
                            classification: "exhausted",
                            outcome: "exhausted",
                            error,
                        })
                        Logger.error(`MCP stdio transport failed.`)
                        const connection = this.findConnection(name, source)
                        if (connection?.transport === transport) {
                            connection.server.status = "disconnected"
                            forgetServerKey(connection.server.uid || name)
                            this.appendErrorMessage(connection, describeMcpConnectionError(error))
                        }
                        await this.notifyWebviewOfServerChanges()
                        this.publishPromptCatalogIfChanged()
                    }

                    transport.onclose = async () => {
                        Logger.debug(`[MCP ${name}] transport onclose`)
                        const connection = this.findConnection(name, source)
                        if (connection?.transport === transport) {
                            connection.server.status = "disconnected"
                            forgetServerKey(connection.server.uid || name)
                        }
                        await this.notifyWebviewOfServerChanges()
                        this.publishPromptCatalogIfChanged()
                    }

                    // The command line and its arguments can carry tokens and local paths, so
                    // only their shape is logged. The full configuration stays in mcpSettings.
                    if (!isEnabled()) return
                    Logger.debug(`[MCP ${name}] spawning: argCount=${(expandedConfig.args || []).length}`)
                    await transport.start()
                    Logger.debug(`[MCP ${name}] process spawned, pid: ${transport.pid}`)
                    const stderrStream = transport.stderr
                    if (stderrStream) {
                        stderrStream.on("data", async (data: Buffer) => {
                            const output = data.toString()
                            const isInfoLog = !/\berror\b/i.test(output)
                            if (isInfoLog) {
                                // Server stderr is third-party output that may echo user content.
                                Logger.debug(`[McpHub] ${name}: stdout chars=${output.length}`)
                            } else {
                                Logger.debug(`[McpHub] ${name} stderr: chars=${output.length}`)
                                const connection = this.findConnection(name, source)
                                if (connection?.transport === transport) {
                                    this.appendErrorMessage(connection, output)
                                    if (connection.server.status === "disconnected") {
                                        await this.notifyWebviewOfServerChanges()
                                    }
                                }
                            }
                        })
                    } else {
                        Logger.error(`No stderr stream for ${name}`)
                    }
                    transport.start = async () => {}
                    break
                }
                case "sse": {
                    const sseOptions = {
                        authProvider,
                        requestInit: {
                            headers: expandedConfig.headers,
                        },
                    }
                    const reconnectingEventSourceOptions = {
                        max_retry_time: 5000,
                        withCredentials: !!expandedConfig.headers?.Authorization,
                        // IMPORTANT: Custom fetch function is required for SSE with OAuth
                        // When we provide eventSourceInit, we override the SDK's default fetch
                        // The SDK's default would call _commonHeaders() for auth, but since we're
                        // overriding it, we must provide our own fetch that:
                        // 1. Calls authProvider.tokens() dynamically (not captured once)
                        // 2. Gets fresh tokens for each connection/reconnection
                        // 3. Allows the SDK to auto-refresh expired tokens
                        // Without this, tokens would be stale and fail after expiry
                        fetch: authProvider
                            ? async (url: string | URL, init?: RequestInit) => {
                                  const tokens = await authProvider.tokens() // Dynamic - gets fresh tokens
                                  const headers = new Headers(init?.headers)
                                  if (tokens?.access_token) {
                                      headers.set("Authorization", `Bearer ${tokens.access_token}`)
                                  }
                                  return fetch(url.toString(), { ...init, headers })
                              }
                            : undefined,
                    }
                    // Use ReconnectingEventSource for auto-reconnection on connection drops
                    global.EventSource = ReconnectingEventSource
                    transport = new SSEClientTransport(new URL(expandedConfig.url), {
                        ...sseOptions,
                        eventSourceInit: reconnectingEventSourceOptions,
                    })

                    transport.onerror = async (error) => {
                        const connection = this.findConnection(name, source)
                        if (connection?.transport !== transport) return
                        if (!this.canStart(name)) return this.stopUnusedServer(name)
                        const failure = classifyMcpConnectionError(error)
                        mcpTransportObserver.record({
                            transport: "sse",
                            classification: "transient",
                            outcome: "scheduled",
                            error,
                        })
                        forgetServerKey(connection.server.uid || name)
                        if (failure.kind === "authorization_required") {
                            await this.transitionToAuthorizationRequired(connection, name, expandedConfig.url)
                        } else {
                            Logger.warn(`MCP SSE transport interrupted; the EventSource will attempt recovery.`)
                            connection.server.status = "disconnected"
                            this.appendErrorMessage(connection, failure.message)
                        }
                        await this.notifyWebviewOfServerChanges()
                    }
                    break
                }
                case "streamableHttp": {
                    // Use ReconnectingEventSource for auto-reconnection on connection drops
                    global.EventSource = ReconnectingEventSource

                    // Custom fetch wrapper that treats 404 as 405 for GET requests.
                    // The MCP SDK sends a GET request to check for SSE stream support.
                    // Per MCP spec, servers should return 405 if they don't support SSE,
                    // but many servers (incorrectly) return 404. The SDK only handles 405
                    // gracefully, so we normalize 404 -> 405 to fix compatibility.
                    // See: https://github.com/modelcontextprotocol/typescript-sdk/issues/1150
                    const streamableHttpFetch: typeof fetch = async (url, init) => {
                        const response = await fetch(url, init)
                        if (init?.method === "GET" && response.status === 404) {
                            return new Response(response.body, {
                                status: 405,
                                statusText: "Method Not Allowed",
                                headers: response.headers,
                            })
                        }
                        return response
                    }

                    transport = new StreamableHTTPClientTransport(new URL(expandedConfig.url), {
                        authProvider,
                        requestInit: {
                            headers: expandedConfig.headers ?? undefined,
                        },
                        fetch: streamableHttpFetch,
                    })

                    // A delayed retry may only replace its own failed attempt, not a newer manual restart.
                    let retryServer: McpServer | undefined = server
                    const ownedConnection = () => {
                        const current = this.findConnection(name, source)
                        return current?.server === retryServer ? current : undefined
                    }
                    const reconnectHandler = new StreamableHttpReconnectHandler(name, {
                        findConnection: ownedConnection,
                        deleteConnection: () => {
                            retryServer = undefined
                            return this.deleteConnection(name)
                        },
                        connectToServer: async () => {
                            const previous = this.findConnection(name, source)?.server ?? this.startup.get(name)
                            if (previous !== retryServer || !this.canStart(name)) return false
                            if (previous) await this.deleteConnection(name)
                            const latest = this.getEnabledConfig(name)
                            if (!latest || this.configsRequireRestart(config, latest)) return false
                            if (this.findConnection(name, source) || this.startup.get(name)) return false
                            const attempt = this.connectToServer(name, latest, source)
                            retryServer = this.startup.get(name)
                            await attempt
                            return ownedConnection()?.server.status === "connected"
                        },
                        notifyWebviewOfServerChanges: () => this.notifyWebviewOfServerChanges(),
                        appendErrorMessage: (conn, msg) => this.appendErrorMessage(conn as McpConnection, msg),
                        deleteServerKey: forgetServerKey,
                        delay: (ms) => setTimeoutPromise(ms),
                    })

                    transport.onerror = async (error) => {
                        if (this.findConnection(name, source)?.transport !== transport) return
                        if (!this.canStart(name)) return this.stopUnusedServer(name)
                        if (!isEnabled()) return
                        if (classifyMcpConnectionError(error).kind !== "authorization_required") {
                            void reconnectHandler.handleError(error)
                            return
                        }
                        const connection = this.findConnection(name, source)
                        if (connection) {
                            forgetServerKey(connection.server.uid || name)
                            await this.transitionToAuthorizationRequired(connection, name, expandedConfig.url)
                        }
                    }
                    break
                }
                default:
                    throw new Error(`Unknown transport type: ${(config as any).type}`)
            }

            if (!isEnabled()) {
                await transport.close()
                return
            }
            server.uid = registerServerKey(name)
            server.oauthRequired = false
            const connection: McpConnection = { server, client, transport, authProvider }
            this.startup.forget(name)
            this.connections.push(connection)

            // Connect - wrap in try-catch to detect OAuth requirement
            try {
                let timeoutHandle: ReturnType<typeof setTimeout> | undefined
                try {
                    await Promise.race([
                        client.connect(transport),
                        new Promise<never>((_, reject) => {
                            timeoutHandle = setTimeout(
                                () => reject(new Error(`MCP connection timed out after ${MCP_CONNECT_TIMEOUT_MS}ms: ${name}`)),
                                MCP_CONNECT_TIMEOUT_MS,
                            )
                        }),
                    ])
                } finally {
                    if (timeoutHandle) clearTimeout(timeoutHandle)
                }
            } catch (error) {
                if (!isEnabled() || connection.server.disabled) return
                if (
                    connection.server.oauthAuthStatus === "unauthenticated" ||
                    connection.server.oauthAuthStatus === "reauthentication-required"
                ) {
                    return
                }
                const failure = classifyMcpConnectionError(error)
                if (failure.kind === "authorization_required" && remoteServerUrl) {
                    Logger.log(`Server "${name}" requires OAuth authentication`)
                    await this.transitionToAuthorizationRequired(connection, name, remoteServerUrl)
                    return // Keep the transport and provider so Authenticate/Reauthorize can finish the flow.
                }
                // Stop a transport whose handshake failed or exceeded the optional dependency budget.
                await transport.close().catch(() => undefined)
                await client.close().catch(() => undefined)
                // Re-throw other errors
                throw error
            }

            if (!isEnabled() || connection.server.disabled) return
            connection.server.status = "connected"
            connection.server.error = ""
            if (authProvider && remoteServerUrl && this.authentication.oauth.hasSavedTokens(name, remoteServerUrl)) {
                connection.server.oauthRequired = true
                connection.server.oauthAuthStatus = "authenticated"
            }

            // Register notification handler for real-time messages
            //Logger.log(`[MCP Debug] Setting up notification handlers for server: ${name}`)
            //Logger.log(`[MCP Debug] Client instance:`, connection.client)
            //Logger.log(`[MCP Debug] Transport type:`, config.type)

            // Try to set notification handler using the client's method
            try {
                // Import the notification schema from MCP SDK
                const { z } = await import("zod")

                // Define the notification schema for notifications/message
                const NotificationMessageSchema = z.object({
                    method: z.literal("notifications/message"),
                    params: z
                        .object({
                            level: z.enum(["debug", "info", "warning", "error"]).optional(),
                            logger: z.string().optional(),
                            data: z.string().optional(),
                            message: z.string().optional(),
                        })
                        .optional(),
                })

                // Set the notification handler
                connection.client.setNotificationHandler(NotificationMessageSchema as any, async (notification: any) => {
                    //Logger.log(`[MCP Notification] ${name}:`, JSON.stringify(notification, null, 2))

                    const params = notification.params || {}
                    const level = params.level || "info"
                    const data = params.data || params.message || ""
                    const logger = params.logger || ""

                    //Logger.log(`[MCP Message Notification] ${name}: level=${level}, data=${data}, logger=${logger}`)

                    // Format the message
                    const message = logger ? `[${logger}] ${data}` : data

                    // Send notification directly to active task if callback is set
                    if (this.notificationCallbacks.size > 0) {
                        //Logger.log(`[MCP Debug] Sending notification to active task: ${message}`)
                        for (const cb of this.notificationCallbacks) {
                            try {
                                cb(name, level, message)
                            } catch {
                                // Best-effort; don't let one broken callback break others
                            }
                        }
                    } else {
                        // Fallback: store for later retrieval
                        //Logger.log(`[MCP Debug] No active task, storing notification: ${message}`)
                        this.pendingNotifications.push({
                            serverName: name,
                            level,
                            message,
                            timestamp: Date.now(),
                        })
                    }
                })
                //Logger.log(`[MCP Debug] Successfully set notifications/message handler for ${name}`)

                // Also set a fallback handler for any other notification types
                connection.client.fallbackNotificationHandler = async (notification: any) => {
                    //Logger.log(`[MCP Fallback Notification] ${name}:`, JSON.stringify(notification, null, 2))

                    // Show in VS Code for visibility
                    HostProvider.window.showMessage({
                        type: ShowMessageType.INFORMATION,
                        message: `MCP ${name}: ${notification.method || "unknown"} - ${JSON.stringify(notification.params || {})}`,
                    })
                }
                //Logger.log(`[MCP Debug] Successfully set fallback notification handler for ${name}`)
            } catch (error) {
                Logger.error(`[MCP Debug] Error setting notification handlers for ${name}:`, error)
            }

            // Initial fetch of tools, resources, and prompts
            connection.server.tools = await this.fetchToolsList(name)
            connection.server.resources = await this.fetchResourcesList(name)
            connection.server.resourceTemplates = await this.fetchResourceTemplatesList(name)
            connection.server.prompts = await this.fetchPromptsList(name)
        } finally {
            // A disable or config replacement can race the handshake. Never close a newer attempt.
            if (!isEnabled() && this.findConnection(name, source)?.server === server) await this.deleteConnection(name)
        }
    }

    private async authorizationRequired(serverName: string, serverUrl: string, reauthorization: boolean): Promise<void> {
        const connection = this.connections.find((candidate) => candidate.server.name === serverName)
        if (!connection) return
        await this.transitionToAuthorizationRequired(connection, serverName, serverUrl, reauthorization)
    }

    /** Project an authorization failure from an in-flight request into the server's OAuth state. */
    private async markAuthorizationRequired(connection: McpConnection): Promise<void> {
        let serverUrl: string | undefined
        try {
            const parsed = ServerConfigSchema.parse(JSON.parse(connection.server.config))
            if (parsed.type === "sse" || parsed.type === "streamableHttp") serverUrl = parsed.url
        } catch (error) {
            Logger.error(`Failed to read MCP server URL for ${connection.server.name}:`, error)
        }
        if (!serverUrl) return
        await this.transitionToAuthorizationRequired(connection, connection.server.name, serverUrl)
    }

    private async transitionToAuthorizationRequired(
        connection: McpConnection,
        serverName: string,
        serverUrl: string,
        explicitReauthorization?: boolean,
    ): Promise<void> {
        if (!this.getEnabledConfig(serverName) || connection.server.disabled) return
        const reauthorization =
            explicitReauthorization ??
            (this.authentication.oauth.isReauthorizationRequired(serverName, serverUrl) ||
                this.authentication.oauth.hasSavedTokens(serverName, serverUrl))
        const changed = projectMcpAuthorizationFailure(connection.server, reauthorization)
        connection.transport.onerror = undefined
        connection.transport.onclose = undefined
        await connection.transport.close().catch(() => undefined)
        if (changed) await this.notifyWebviewOfServerChanges()
    }

    private appendErrorMessage(connection: McpConnection, error: string) {
        const newError = connection.server.error ? `${connection.server.error}\n${error}` : error
        connection.server.error = newError //.slice(0, 800)
    }

    private async fetchToolsList(serverName: string): Promise<McpTool[]> {
        try {
            const connection = this.connections.find((conn) => conn.server.name === serverName)

            if (!connection) {
                throw new Error(`No connection found for server: ${serverName}`)
            }

            // Disabled servers don't have clients, so return empty tools list
            if (connection.server.disabled || !connection.client) {
                return []
            }

            const response = await connection.client.request({ method: "tools/list" }, ListToolsResultSchema, {
                timeout: DEFAULT_REQUEST_TIMEOUT_MS,
            })

            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
            const content = await fs.readFile(settingsPath, "utf-8")
            const config = JSON.parse(content)
            const isAutoApproved = this.toolAutoApproval(serverName, config.mcpServers[serverName])

            const tools = (response?.tools || []).map((tool) => ({
                ...tool,
                autoApprove: isAutoApproved(tool.name),
            }))

            return tools
        } catch (error) {
            Logger.error(`Failed to fetch tools for ${serverName}:`, error)
            return []
        }
    }

    private async fetchResourcesList(serverName: string): Promise<McpResource[]> {
        try {
            const connection = this.connections.find((conn) => conn.server.name === serverName)

            // Disabled servers don't have clients, so return empty resources list
            if (!connection || connection.server.disabled || !connection.client) {
                return []
            }

            const response = await connection.client.request({ method: "resources/list" }, ListResourcesResultSchema, {
                timeout: DEFAULT_REQUEST_TIMEOUT_MS,
            })
            return response?.resources || []
        } catch (_error) {
            // Logger.error(`Failed to fetch resources for ${serverName}:`, error)
            return []
        }
    }

    private async fetchResourceTemplatesList(serverName: string): Promise<McpResourceTemplate[]> {
        try {
            const connection = this.connections.find((conn) => conn.server.name === serverName)

            // Disabled servers don't have clients, so return empty resource templates list
            if (!connection || connection.server.disabled || !connection.client) {
                return []
            }

            const response = await connection.client.request(
                { method: "resources/templates/list" },
                ListResourceTemplatesResultSchema,
                {
                    timeout: DEFAULT_REQUEST_TIMEOUT_MS,
                },
            )

            return response?.resourceTemplates || []
        } catch (_error) {
            // Logger.error(`Failed to fetch resource templates for ${serverName}:`, error)
            return []
        }
    }

    private async fetchPromptsList(serverName: string): Promise<McpPrompt[]> {
        try {
            const connection = this.connections.find((conn) => conn.server.name === serverName)

            // Disabled servers don't have clients, so return empty prompts list
            if (!connection || connection.server.disabled || !connection.client) {
                return []
            }

            const response = await connection.client.request({ method: "prompts/list" }, ListPromptsResultSchema, {
                timeout: DEFAULT_REQUEST_TIMEOUT_MS,
            })

            return (response?.prompts || []).map((prompt) => ({
                name: prompt.name,
                title: prompt.title,
                description: prompt.description,
                arguments: prompt.arguments?.map((arg) => ({
                    name: arg.name,
                    description: arg.description,
                    required: arg.required,
                })),
            }))
        } catch (_error) {
            return []
        }
    }

    private async closeConnection(connection: McpConnection): Promise<void> {
        const { client, server, transport } = connection
        if (server.uid) forgetServerKey(server.uid)
        await transport?.close().catch((error) => Logger.error(`Failed to close transport for ${server.name}:`, error))
        await client?.close().catch((error) => Logger.error(`Failed to close client for ${server.name}:`, error))
    }

    async deleteConnection(name: string): Promise<void> {
        this.startup.forget(name)
        const connection = this.connections.find((conn) => conn.server.name === name)
        if (!connection) return
        this.connections = this.connections.filter((candidate) => candidate !== connection)
        await this.closeConnection(connection)
    }

    private async stopUnusedServer(name: string): Promise<void> {
        await this.deleteConnection(name)
        this.publishPromptCatalogIfChanged()
        await this.notifyWebviewOfServerChanges()
    }

    async clearOAuthForConnection(name: string): Promise<void> {
        const connection = this.connections.find((conn) => conn.server.name === name)
        try {
            const config = connection ? JSON.parse(connection.server.config) : this.getServerConfig(name)
            if (config?.url) await this.authentication.oauth.clearServerAuth(name, config.url)
        } catch (error) {
            Logger.error(`Failed to clear OAuth data for ${name}:`, error)
        }
    }

    async updateServerConnectionsRPC(newServers: Record<string, McpServerConfig>): Promise<void> {
        this.settingsServerConfigs = { ...newServers }
        await this.reconcileServerConnections("rpc")
    }

    async updateServerConnections(newServers: Record<string, McpServerConfig>): Promise<void> {
        this.settingsServerConfigs = { ...newServers }
        await this.reconcileServerConnections("internal")
    }

    private async reconcileServerConnections(source: "rpc" | "internal"): Promise<void> {
        const run = this.reconcileQueue.then(() => this.doReconcileServerConnections(source))
        // Keep the chain alive even if one run fails.
        this.reconcileQueue = run.catch((error) => {
            Logger.error("[McpHub] reconcileServerConnections failed:", error)
        })
        await run
    }

    private async doReconcileServerConnections(source: "rpc" | "internal"): Promise<void> {
        if (this.disposed) return
        this.removeAllFileWatchers()
        const names = new Set(this.getEffectiveServerOrder())
        this.startup.retain(names)
        for (const { server } of this.connections) {
            if (names.has(server.name)) continue
            if (server.source !== "workspace") await this.clearOAuthForConnection(server.name)
            await this.deleteConnection(server.name)
        }
        await Promise.all(Array.from(names, (name) => this.reconcileServer(name, source)))
        this.publishPromptCatalogIfChanged()
        await this.notifyWebviewOfServerChanges()
    }

    private async reconcileServer(name: string, source: "rpc" | "internal"): Promise<void> {
        const config = this.getServerConfig(name)
        if (!config || this.disposed) return
        const current = this.findConnection(name, source)
        const metadata = this.getConnectionMetadata(name)
        const wanted = this.startup.wantsConnection(name, config)
        if (wanted && config.type === "stdio" && !this.fileWatchers.has(name)) this.setupFileWatcher(name, config)
        const server = current?.server ?? this.startup.get(name)
        if (server) {
            const changed = this.configsRequireRestart(JSON.parse(server.config), config)
            const retry = wanted && server.status === "disconnected" && !this.startup.waitingForVariable(name)
            const keep = wanted || (server.status === "connected" && !!this.getEnabledConfig(name))
            if (!changed && !retry && keep) {
                if (server.tools) {
                    const approved = this.toolAutoApproval(name, config)
                    server.tools = server.tools.map((tool) => ({ ...tool, autoApprove: approved(tool.name) }))
                }
                server.config = JSON.stringify(config)
                Object.assign(server, metadata)
                return
            }
            await this.deleteConnection(name)
        }
        const latest = this.getEnabledConfig(name)
        if (!latest || !wanted) return
        // connectToServer reserves the name synchronously. A later refresh can reuse or replace it immediately.
        void this.connectToServer(name, latest, source).catch((error) => {
            Logger.error(`Failed to connect to MCP server ${name}:`, withDiagnosticSite(error, "mcp.connect"))
        })
    }

    /** Wake dormant entries without retrying failures or disrupting a shared, already connected transport. */
    refreshMcpUsage(): void {
        if (this.disposed) return
        for (const name of this.getEffectiveServerOrder()) {
            const config = this.getServerConfig(name)
            if (!config || config.disabled) continue
            const current = this.findConnection(name, "internal")
            if (!this.startup.wantsConnection(name, config)) {
                if ((current && current.server.status !== "connected") || this.startup.get(name)) {
                    void this.stopUnusedServer(name).catch((error) => Logger.error(`Failed to stop MCP server ${name}:`, error))
                }
                continue
            }
            if (current || this.startup.get(name)) continue
            void this.reconcileServer(name, "internal").catch((error) => {
                Logger.error(`Failed to start MCP server ${name}:`, withDiagnosticSite(error, "mcp.connect"))
            })
        }
    }

    setTaskUsage(ownerId: string, servers?: Readonly<Record<string, boolean>>): void {
        this.startup.setTask(ownerId, servers)
        this.refreshMcpUsage()
    }

    /**
     * Compares two MCP server configs to determine if a restart is required.
     * Excludes Cline-specific settings since they don't affect the MCP server transport connection.
     *
     * ## Cline-specific settings (don't require restart):
     * - `autoApprove`: legacy tool approval allowlist
     * - `disabledAutoApprove`: tool approval deny-list
     * - `timeout`: request timeout (read at request time, not connection time)
     *
     * ## MCP SDK connection settings (require restart):
     * - `type`, `command`, `args`, `cwd`, `env`, `url`, `headers`, `disabled`
     *
     * ## Adding new Cline-specific settings:
     * When adding a new setting that doesn't require server restart:
     * 1. Add it to the destructuring below to exclude from comparison
     * 2. Add it to `isUpdatingClineSettings` flag usage in the update function
     * 3. Update in-memory state (e.g., `connection.server.config`) in the update function
     * 4. Update the schema in `src/services/mcp/schemas.ts` if needed
     */
    private configsRequireRestart(oldConfig: McpServerConfig, newConfig: McpServerConfig): boolean {
        // Exclude Cline-specific settings from comparison (add new ones here)
        const {
            autoApprove: _oldAutoApprove,
            disabledAutoApprove: _oldDisabledAutoApprove,
            timeout: _oldTimeout,
            remoteConfigured: _oldRemoteConfigured,
            ...oldConnectionConfig
        } = oldConfig
        const {
            autoApprove: _newAutoApprove,
            disabledAutoApprove: _newDisabledAutoApprove,
            timeout: _newTimeout,
            remoteConfigured: _newRemoteConfigured,
            ...newConnectionConfig
        } = newConfig
        return !deepEqual(oldConnectionConfig, newConnectionConfig)
    }

    private setupFileWatcher(name: string, config: Extract<McpServerConfig, { type: "stdio" }>) {
        const filePath = config.args?.find((arg: string) => arg.includes("build/index.js"))
        if (filePath) {
            // we use chokidar instead of onDidSaveTextDocument because it doesn't require the file to be open in the editor. The settings config is better suited for onDidSave since that will be manually updated by the user or Cline (and we want to detect save events, not every file change)
            const watcher = chokidar.watch(filePath, {
                // persistent: true,
                // ignoreInitial: true,
                // awaitWriteFinish: true, // This helps with atomic writes
            })

            watcher.on("change", () => {
                Logger.log(`Detected change in ${filePath}. Restarting server ${name}...`)
                this.restartConnection(name)
            })

            this.fileWatchers.set(name, watcher)
        }
    }

    private removeAllFileWatchers() {
        this.fileWatchers.forEach((watcher) => watcher.close())
        this.fileWatchers.clear()
    }

    private unsubscribePresence?: () => void

    private connectWaitingServersWhenDlineOpens(): void {
        this.unsubscribePresence ??= dlineUiPresence.onFirstShown(() => {
            this.startup.releaseDeferred()
            this.refreshMcpUsage()
        })
    }

    /** Forget the values saved for this server's `${env:...}` references in its own scope, then reconnect. */
    async clearSavedVariablesRPC(serverName: string, reconnect = true): Promise<McpServer[]> {
        if (!this.getServerConfig(serverName)) throw new Error(`MCP server ${serverName} not found`)
        // Same owner resolution as connectToServer, so the cleared scope is the one the next connect reads.
        const source = this.getConnectionMetadata(serverName)?.source ?? "settings"
        await getMcpVariableStore().clear({ source, serverName })
        return reconnect ? this.restartConnectionRPC(serverName) : this.getLatestMcpServersRPC()
    }

    private canStart(name: string): boolean {
        const config = this.getServerConfig(name)
        return !this.disposed && !!config && this.startup.wantsConnection(name, config)
    }

    private async reconnectEnabledServer(name: string, source: "rpc" | "internal"): Promise<void> {
        if (!this.canStart(name)) return
        await this.deleteConnection(name)
        const config = this.getEnabledConfig(name)
        if (config) await this.connectToServer(name, config, source)
    }

    async restartConnectionRPC(serverName: string): Promise<McpServer[]> {
        if (!this.canStart(serverName)) return this.getLatestMcpServersRPC()

        // Get existing connection and update its status
        const connection = this.connections.find((conn) => conn.server.name === serverName)
        try {
            if (connection) {
                connection.server.status = "connecting"
                connection.server.error = ""
                await this.notifyWebviewOfServerChanges()
            }
            await this.reconnectEnabledServer(serverName, "rpc")
        } catch (error) {
            Logger.error(`Failed to restart connection for ${serverName}:`, error)
        } finally {
            this.publishPromptCatalogIfChanged()
            await this.notifyWebviewOfServerChanges()
        }

        return this.getLatestMcpServersRPC()
    }

    async restartConnection(serverName: string): Promise<void> {
        if (!this.canStart(serverName)) return

        // Get existing connection and update its status
        const connection = this.connections.find((conn) => conn.server.name === serverName)
        const config = connection?.server.config
        if (config) {
            HostProvider.window.showMessage({
                type: ShowMessageType.INFORMATION,
                message: `Restarting ${serverName} MCP server...`,
            })
            connection.server.status = "connecting"
            connection.server.error = ""
            await this.notifyWebviewOfServerChanges()
            await setTimeoutPromise(500) // artificial delay to show user that server is restarting
            try {
                await this.reconnectEnabledServer(serverName, "internal")
                if (this.findConnection(serverName, "internal")?.server.status === "connected") {
                    HostProvider.window.showMessage({
                        type: ShowMessageType.INFORMATION,
                        message: `${serverName} MCP server connected`,
                    })
                }
            } catch (error) {
                Logger.error(`Failed to restart connection for ${serverName}:`, error)
                HostProvider.window.showMessage({
                    type: ShowMessageType.ERROR,
                    message: `Failed to connect to ${serverName} MCP server`,
                })
            }
        }

        await this.notifyWebviewOfServerChanges()
        this.publishPromptCatalogIfChanged()
    }

    /**
     * Gets sorted MCP servers based on the order defined in settings
     * @param serverOrder Array of server names in the order they appear in settings
     * @returns Array of McpServer objects sorted according to settings order
     */
    private getSortedMcpServers(serverOrder: string[]): McpServer[] {
        const live = new Map(this.connections.map(({ server }) => [server.name, server]))
        const result: McpServer[] = []
        // Configuration owns membership; transport creation, retries and cleanup only change row state.
        for (const name of new Set([...serverOrder, ...this.getEffectiveServerOrder()])) {
            const config = this.getServerConfig(name)
            if (!config || !this.startup.permitted(name, config)) continue
            const server = live.get(name) ?? this.startup.get(name)
            if (server && !config.disabled && !server.disabled) {
                result.push(server)
                continue
            }
            result.push({
                name,
                ...this.getConnectionMetadata(name),
                config: JSON.stringify(config),
                disabled: config.disabled === true,
                status: this.startup.wantsConnection(name, config) ? "connecting" : "disconnected",
            })
        }
        return result
    }

    private getEffectiveServerOrder(): string[] {
        return [
            ...Object.keys(this.settingsServerConfigs),
            ...this.workspaceMcpRegistry.getAllDescriptors().map((descriptor) => descriptor.internalName),
        ]
    }

    private isServerVisibleToOwner(server: McpServer, ownerId: string): boolean {
        if (server.source !== "workspace") return true
        return this.workspaceMcpRegistry
            .getDescriptorsForOwner(ownerId)
            .some((descriptor) => descriptor.internalName === server.name)
    }

    private buildPromptCatalogSignature(): string {
        const entries = this.connections
            .filter((connection) => connection.server.status === "connected" && connection.server.disabled !== true)
            .flatMap((connection) =>
                (connection.server.tools ?? []).map((tool) => ({
                    name: `${connection.server.name}.${tool.name.trim()}`,
                    description: (tool.description ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
                    contractHash: hashStableJson({
                        nativeToolName: nativeMcpToolName(connection.server.uid ?? connection.server.name, tool.name),
                        inputSchema: tool.inputSchema ?? { type: "object", properties: {} },
                    }),
                })),
            )
            .filter((entry) => entry.name.length > 0)
            .sort(
                (left, right) =>
                    left.name.localeCompare(right.name) ||
                    left.description.localeCompare(right.description) ||
                    left.contractHash.localeCompare(right.contractHash),
            )
        return JSON.stringify(entries)
    }

    private notifyPromptCatalogChanged(): void {
        for (const listener of this.promptCatalogChangeListeners) {
            try {
                listener()
            } catch (error) {
                Logger.error("[McpHub] Prompt catalog listener failed:", error)
            }
        }
    }

    private publishPromptCatalogIfChanged(): void {
        const signature = this.buildPromptCatalogSignature()
        if (signature === this.promptCatalogSignature) return
        this.promptCatalogSignature = signature
        this.notifyPromptCatalogChanged()
    }

    private async notifyWebviewOfServerChanges(): Promise<void> {
        await sendMcpServersUpdate()
    }

    async sendLatestMcpServers() {
        await this.notifyWebviewOfServerChanges()
    }

    async getLatestMcpServersRPC(ownerId?: string): Promise<McpServer[]> {
        await this.initialConfig
        return ownerId ? this.getAllServersForOwner(ownerId) : this.getSortedMcpServers(this.getEffectiveServerOrder())
    }

    // Using server

    // Public methods for server management

    public async toggleServerDisabledRPC(serverName: string, disabled: boolean): Promise<McpServer[]> {
        try {
            const config = await this.readAndValidateMcpSettingsFile()
            if (!config) {
                throw new Error("Failed to read or validate MCP settings")
            }

            if (config.mcpServers[serverName]) {
                config.mcpServers[serverName].disabled = disabled

                const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
                await fs.writeFile(settingsPath, JSON.stringify(config, null, 2))

                if (disabled) {
                    this.settingsServerConfigs = { ...this.settingsServerConfigs, [serverName]: config.mcpServers[serverName] }
                    const connection = this.connections.find((candidate) => candidate.server.name === serverName)
                    if (connection) connection.server.disabled = true
                    const closing = this.deleteConnection(serverName)
                    const watcher = this.fileWatchers.get(serverName)
                    this.fileWatchers.delete(serverName)
                    this.publishPromptCatalogIfChanged()
                    // Stopping one server must not wait behind another server's ENV prompt.
                    await Promise.all([closing, watcher?.close()])
                } else {
                    await this.updateServerConnectionsRPC(config.mcpServers)
                }
                await this.notifyWebviewOfServerChanges()
                const serverOrder = Object.keys(config.mcpServers || {})
                return this.getSortedMcpServers(serverOrder)
            }
            Logger.error(`Server "${serverName}" not found in MCP configuration`)
            throw new Error(`Server "${serverName}" not found in MCP configuration`)
        } catch (error) {
            Logger.error("Failed to update server disabled state:", error)
            if (error instanceof Error) {
                Logger.error("Error details:", error.message, error.stack)
            }
            HostProvider.window.showMessage({
                type: ShowMessageType.ERROR,
                message: `Failed to update server state: ${error instanceof Error ? error.message : String(error)}`,
            })
            throw error
        }
    }

    async readResource(serverName: string, uri: string): Promise<McpResourceResponse> {
        const connection = this.connections.find((conn) => conn.server.name === serverName)
        if (!connection) {
            throw new Error(`No connection found for server: ${serverName}`)
        }
        if (connection.server.disabled) {
            throw new Error(`Server "${serverName}" is disabled`)
        }

        try {
            return await connection.client.request(
                {
                    method: "resources/read",
                    params: {
                        uri,
                    },
                },
                ReadResourceResultSchema,
            )
        } catch (error) {
            if (classifyMcpConnectionError(error).kind === "authorization_required") {
                await this.markAuthorizationRequired(connection)
            }
            throw error
        }
    }

    async getPrompt(
        serverName: string,
        promptName: string,
        promptArguments?: Record<string, string>,
    ): Promise<McpPromptResponse> {
        const connection = this.connections.find((conn) => conn.server.name === serverName)
        if (!connection) {
            throw new Error(`No connection found for server: ${serverName}`)
        }
        if (connection.server.disabled) {
            throw new Error(`Server "${serverName}" is disabled`)
        }
        if (!connection.client) {
            throw new Error(`No client available for server: ${serverName}`)
        }

        const response = await connection.client.request(
            {
                method: "prompts/get",
                params: {
                    name: promptName,
                    arguments: promptArguments,
                },
            },
            GetPromptResultSchema,
            {
                timeout: DEFAULT_REQUEST_TIMEOUT_MS,
            },
        )

        return {
            description: response.description,
            messages: response.messages.map((msg) => ({
                role: msg.role,
                content: msg.content as McpPromptResponse["messages"][0]["content"],
            })),
        }
    }

    async callTool(
        serverName: string,
        toolName: string,
        toolArguments: Record<string, unknown> | undefined,
        ulid: string,
    ): Promise<McpToolCallResponse> {
        const observation = new McpCallObservation({ taskId: ulid, argumentCount: Object.keys(toolArguments ?? {}).length })
        return observation.run(async () => {
            const connection = this.connections.find((conn) => conn.server.name === serverName)
            if (!connection) {
                throw new Error(
                    `No connection found for server: ${serverName}. Please make sure to use MCP servers available under 'Connected MCP Servers'.`,
                )
            }

            if (connection.server.disabled) {
                throw new Error(`Server "${serverName}" is disabled and cannot be used`)
            }

            let timeout = secondsToMs(DEFAULT_MCP_TIMEOUT_SECONDS)
            observation.setStage("configuration")
            try {
                const config = JSON.parse(connection.server.config)
                const parsedConfig = ServerConfigSchema.parse(config)
                timeout = secondsToMs(parsedConfig.timeout)
            } catch (error) {
                Logger.error(`Failed to parse timeout configuration for server ${serverName}: ${error}`)
            }

            this.telemetryService.captureMcpToolCall(
                ulid,
                serverName,
                toolName,
                "started",
                undefined,
                toolArguments ? Object.keys(toolArguments) : undefined,
            )

            observation.setStage("transport")
            try {
                const result = await connection.client.request(
                    {
                        method: "tools/call",
                        params: {
                            name: toolName,
                            arguments: toolArguments ?? {},
                        },
                    },
                    CallToolResultSchema,
                    { timeout },
                )

                if (result.isError) observation.setStage("remote")
                this.telemetryService.captureMcpToolCall(
                    ulid,
                    serverName,
                    toolName,
                    result.isError ? "error" : "success",
                    result.isError ? "remote_tool_error" : undefined,
                    toolArguments ? Object.keys(toolArguments) : undefined,
                )

                return {
                    ...result,
                    content: result.content ?? [],
                }
            } catch (error) {
                this.telemetryService.captureMcpToolCall(
                    ulid,
                    serverName,
                    toolName,
                    "error",
                    "mcp_transport_error",
                    toolArguments ? Object.keys(toolArguments) : undefined,
                )
                if (classifyMcpConnectionError(error).kind === "authorization_required") {
                    await this.markAuthorizationRequired(connection)
                }
                throw error
            }
        })
    }

    /**
     * Turns auto-approve on or off for the given tools of one server.
     * @param serverName The name of the MCP server
     * @param toolNames Array of tool names to toggle auto-approve for
     * @param shouldAllow Whether to enable or disable auto-approve
     * @returns Array of updated MCP servers
     */
    async toggleToolAutoApproveRPC(serverName: string, toolNames: string[], shouldAllow: boolean): Promise<McpServer[]> {
        const descriptor = this.findWorkspaceDescriptor(serverName)
        if (descriptor) {
            await this.toggleWorkspaceToolAutoApprove(descriptor, toolNames, shouldAllow)
            return this.getSortedMcpServers(Object.keys(this.settingsServerConfigs))
        }

        // Set flag to prevent file watcher from triggering during our update
        this.isUpdatingClineSettings = true
        try {
            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
            const content = await fs.readFile(settingsPath, "utf-8")
            const config = JSON.parse(content)

            const connection = this.connections.find((conn) => conn.server.name === serverName)
            const serverConfig = config.mcpServers[serverName]
            const availableToolNames = connection?.server.tools?.map((tool) => tool.name) || toolNames
            const approvalConfig = updateMcpToolAutoApproveConfig(serverConfig, toolNames, shouldAllow, availableToolNames)
            delete serverConfig.autoApprove
            delete serverConfig.disabledAutoApprove
            if (approvalConfig.autoApprove) {
                serverConfig.autoApprove = approvalConfig.autoApprove
            }
            if (approvalConfig.disabledAutoApprove) {
                serverConfig.disabledAutoApprove = approvalConfig.disabledAutoApprove
            }

            await fs.writeFile(settingsPath, JSON.stringify(config, null, 2))
            this.applyStoredApprovalConfig(serverName, approvalConfig)

            if (connection?.server.tools) {
                connection.server.tools = connection.server.tools.map((tool) => ({
                    ...tool,
                    autoApprove: resolveMcpToolAutoApprove(approvalConfig, tool.name),
                }))
            }

            // Return sorted servers without notifying webview
            const serverOrder = Object.keys(config.mcpServers || {})
            return this.getSortedMcpServers(serverOrder)
        } catch (error) {
            Logger.error("Failed to update autoApprove settings:", error)
            throw error // Re-throw to ensure the error is properly handled
        } finally {
            // Clear flag after a delay to ensure file watcher event has been processed
            // The file watcher has a 100ms stabilityThreshold, so we wait a bit longer
            setTimeout(() => {
                this.isUpdatingClineSettings = false
            }, 300)
        }
    }

    /** Records the user's own grant for a workspace server's tools; the descriptor file is never written. */
    private async toggleWorkspaceToolAutoApprove(
        descriptor: WorkspaceMcpDescriptor,
        toolNames: readonly string[],
        shouldAllow: boolean,
    ): Promise<void> {
        const serverName = descriptor.internalName
        await this.workspaceToolApprovals.update(
            serverName,
            workspaceDescriptorFingerprint(descriptor.config),
            toolNames,
            shouldAllow,
        )
        const connection = this.connections.find((conn) => conn.server.name === serverName)
        if (connection?.server.tools) {
            const isAutoApproved = this.toolAutoApproval(serverName, undefined)
            connection.server.tools = connection.server.tools.map((tool) => ({ ...tool, autoApprove: isAutoApproved(tool.name) }))
        }
    }

    public async addRemoteServer(serverName: string, serverUrl: string, transportType = "streamableHttp"): Promise<McpServer[]> {
        try {
            const settings = await this.readAndValidateMcpSettingsFile()
            if (!settings) {
                throw new Error("Failed to read MCP settings")
            }

            if (settings.mcpServers[serverName]) {
                throw new Error(`An MCP server with the name "${serverName}" already exists`)
            }

            const serverConfig = {
                url: serverUrl,
                type: transportType,
                disabled: false,
            }

            // Expand environment variables for validation
            const expandedConfig = expandEnvironmentVariables(serverConfig)

            const urlValidation = z.string().url().safeParse(expandedConfig.url)
            if (!urlValidation.success) {
                throw new Error(`Invalid server URL: ${expandedConfig.url}. Please provide a valid URL.`)
            }

            const parsedConfig = ServerConfigSchema.parse(expandedConfig)

            settings.mcpServers[serverName] = parsedConfig
            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())

            // We don't write the zod-transformed version to the file.
            // The above parse() call adds the transportType field to the server config
            // It would be fine if this was written, but we don't want to clutter up the file with internal details

            // ToDo: We could benefit from input / output types reflecting the non-transformed / transformed versions
            await fs.writeFile(
                settingsPath,
                JSON.stringify({ mcpServers: { ...settings.mcpServers, [serverName]: serverConfig } }, null, 2),
            )

            await this.updateServerConnectionsRPC(settings.mcpServers)

            const serverOrder = Object.keys(settings.mcpServers || {})
            return this.getSortedMcpServers(serverOrder)
        } catch (error) {
            Logger.error("Failed to add remote MCP server:", error)
            throw error
        }
    }

    /**
     * RPC variant of deleteServer that returns the updated server list directly
     * @param serverName The name of the server to delete
     * @returns Array of remaining MCP servers
     */
    public async deleteServerRPC(serverName: string): Promise<McpServer[]> {
        try {
            // Clear OAuth data BEFORE removing from config (while we still have the connection/URL)
            await this.clearOAuthForConnection(serverName)

            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
            const content = await fs.readFile(settingsPath, "utf-8")
            const config = JSON.parse(content)
            if (!config.mcpServers || typeof config.mcpServers !== "object") {
                config.mcpServers = {}
            }

            if (config.mcpServers[serverName]) {
                delete config.mcpServers[serverName]
                const updatedConfig = {
                    mcpServers: config.mcpServers,
                }
                await fs.writeFile(settingsPath, JSON.stringify(updatedConfig, null, 2))
                await this.updateServerConnectionsRPC(config.mcpServers)

                // Get the servers in their correct order from settings
                const serverOrder = Object.keys(config.mcpServers || {})
                return this.getSortedMcpServers(serverOrder)
            }
            throw new Error(`${serverName} not found in MCP configuration`)
        } catch (error) {
            Logger.error(`Failed to delete MCP server: ${error instanceof Error ? error.message : String(error)}`)
            throw error
        }
    }

    public async updateServerTimeoutRPC(serverName: string, timeout: number): Promise<McpServer[]> {
        // Set flag to prevent file watcher from triggering during our update
        this.isUpdatingClineSettings = true
        try {
            // Validate timeout against schema
            const setConfigResult = BaseConfigSchema.shape.timeout.safeParse(timeout)
            if (!setConfigResult.success) {
                throw new Error(`Invalid timeout value: ${timeout}. Must be at minimum ${MIN_MCP_TIMEOUT_SECONDS} seconds.`)
            }

            const settingsPath = await getMcpSettingsFilePathHelper(await this.getSettingsDirectoryPath())
            const content = await fs.readFile(settingsPath, "utf-8")
            const config = JSON.parse(content)

            if (!config.mcpServers?.[serverName]) {
                throw new Error(`Server "${serverName}" not found in settings`)
            }

            config.mcpServers[serverName] = {
                ...config.mcpServers[serverName],
                timeout,
            }

            await fs.writeFile(settingsPath, JSON.stringify(config, null, 2))

            // The settings watcher skips this write, including for dormant and still-starting servers.
            const stored = this.settingsServerConfigs[serverName]
            if (stored) {
                const updated = { ...stored, timeout }
                this.settingsServerConfigs = { ...this.settingsServerConfigs, [serverName]: updated }
                const server = this.findConnection(serverName, "rpc")?.server ?? this.startup.get(serverName)
                if (server) server.config = JSON.stringify(updated)
            }

            const serverOrder = Object.keys(config.mcpServers || {})
            return this.getSortedMcpServers(serverOrder)
        } catch (error) {
            Logger.error("Failed to update server timeout:", error)
            if (error instanceof Error) {
                Logger.error("Error details:", error.message, error.stack)
            }
            HostProvider.window.showMessage({
                type: ShowMessageType.ERROR,
                message: `Failed to update server timeout: ${error instanceof Error ? error.message : String(error)}`,
            })
            throw error
        } finally {
            // Clear flag after a delay to ensure file watcher event has been processed
            setTimeout(() => {
                this.isUpdatingClineSettings = false
            }, 300)
        }
    }

    /**
     * Get and clear pending notifications
     * @returns Array of pending notifications
     */
    getPendingNotifications(): Array<{
        serverName: string
        level: string
        message: string
        timestamp: number
    }> {
        const notifications = [...this.pendingNotifications]
        this.pendingNotifications = []
        return notifications
    }

    /**
     * Set the notification callback for real-time notifications
     * @param callback Function to call when notifications arrive
     */
    addNotificationCallback(callback: (serverName: string, level: string, message: string) => void): void {
        this.notificationCallbacks.add(callback)
        //Logger.log("[MCP Debug] Notification callback added")
    }

    /**
     * Remove a notification callback (multicast-safe).
     */
    removeNotificationCallback(callback: (serverName: string, level: string, message: string) => void): void {
        this.notificationCallbacks.delete(callback)
        //Logger.log("[MCP Debug] Notification callback removed")
    }

    /** Starts the server's OAuth authorization in the browser; the outcome is reported to the user. */
    initiateOAuth(serverName: string): Promise<void> {
        if (!this.getEnabledConfig(serverName)) return Promise.resolve()
        return this.authentication.initiate(serverName)
    }

    /** Completes an authorization that came back through the URI handler and tells the user the outcome. */
    completeOAuthFromCallback(serverHash: string, code: string, state: string | null): Promise<void> {
        return this.authentication.completeFromCallback(serverHash, code, state)
    }

    async dispose(): Promise<void> {
        McpHub._refCount = Math.max(0, McpHub._refCount - 1)
        // Only tear down MCP connections when all Controllers have released
        if (McpHub._refCount > 0) {
            return
        }
        McpHub._sharedInstance = null
        this.disposed = true
        this.unsubscribePresence?.()
        this.startup.dispose()
        this.notificationCallbacks.clear()
        this.promptCatalogChangeListeners.clear()
        this.removeAllFileWatchers()
        for (const connection of this.connections) {
            try {
                await this.deleteConnection(connection.server.name)
            } catch (error) {
                Logger.error(`Failed to close connection for ${connection.server.name}:`, error)
            }
        }
        this.connections = []
        if (this.settingsWatcher) {
            await this.settingsWatcher.close()
        }
        await this.workspaceMcpRegistry.dispose()
        await this.authentication.dispose()
    }
}
