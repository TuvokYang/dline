import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type { TelemetryService } from "../../telemetry/TelemetryService"
import { McpHub } from "../McpHub"
import { McpSettingsSchema } from "../schemas"
import { createWorkspaceMcpScopeHash } from "../WorkspaceMcpRegistry"

const fixture = vi.hoisted(() => ({
    enabled: true,
    language: "zh-CN",
    showMessage: vi.fn<(request: { message: string }) => void>(),
    register: vi.fn<(callback: (event: { params: Record<string, unknown> }) => void) => void>(),
    defaults: {} as Record<string, boolean>,
    start: vi.fn<(name: string) => void>(),
    connect: vi.fn<(name: string) => Promise<void>>(),
    close: vi.fn<(name: string) => void>(),
    publish: vi.fn<() => Promise<void>>(),
    readVariable: vi.fn(),
    saveVariable: vi.fn(),
    prompt: vi.fn(),
    shown: true,
    onShown: vi.fn<(listener: () => void) => () => void>(),
}))

vi.mock("@/hosts/host-provider", () => ({ HostProvider: { window: { showMessage: fixture.showMessage } } }))
vi.mock("@core/controller/mcp/subscribeToMcpServers", () => ({ sendMcpServersUpdate: fixture.publish }))
vi.mock("@core/storage/StateManager", () => ({
    StateManager: {
        get: () => ({
            getCanonicalSettingsKey: () => fixture.enabled,
            getUiLanguagePreference: () => fixture.language,
            getWorkspaceStateKey: () => fixture.defaults,
            getRemoteConfigSettings: () => ({}),
        }),
    },
}))
vi.mock("@core/storage/disk", () => ({ getMcpSettingsFilePath: async (file: string) => file }))
vi.mock("@/core/storage/secrets/McpVariableStore", () => ({
    getMcpVariableStore: () => ({ read: fixture.readVariable, save: fixture.saveVariable }),
}))
vi.mock("../variables/hostVariablePrompt", () => ({ promptForMcpVariable: fixture.prompt }))
vi.mock("@/core/webview/DlineUiPresence", () => ({
    dlineUiPresence: {
        get isShown() {
            return fixture.shown
        },
        onFirstShown: fixture.onShown,
    },
}))
vi.mock("chokidar", () => ({ default: { watch: () => ({ on: vi.fn(), close: async () => {} }) } }))
vi.mock("@/services/file-watch/watchPaths", () => ({
    watchPaths: () => ({
        on: vi.fn().mockReturnThis(),
        once: (_event: string, ready: () => void) => queueMicrotask(ready),
        close: async () => {},
    }),
}))
vi.mock("../McpAuthentication", () => ({
    McpAuthentication: class {
        readonly oauth = { getOrCreateProvider: async () => ({}), hasSavedTokens: () => false }
        async dispose() {}
    },
}))
vi.mock("@modelcontextprotocol/sdk/client/sse.js", async (importOriginal) => ({
    ...(await importOriginal<typeof import("@modelcontextprotocol/sdk/client/sse.js")>()),
    SSEClientTransport: class {
        readonly options = { command: "sse" }
        async close() {
            fixture.close("sse")
        }
    },
}))
vi.mock("@modelcontextprotocol/sdk/client/stdio.js", () => ({
    getDefaultEnvironment: () => ({}),
    StdioClientTransport: class {
        readonly stderr = { on: vi.fn() }
        constructor(readonly options: { command: string }) {}
        async start() {
            fixture.start(this.options.command)
        }
        async close() {
            fixture.close(this.options.command)
        }
    },
}))
vi.mock("@modelcontextprotocol/sdk/client/index.js", () => ({
    Client: class {
        connect(transport: { options: { command: string } }) {
            return fixture.connect(transport.options.command)
        }
        async request() {
            return { tools: [{ name: "echo" }], prompts: [], resources: [], resourceTemplates: [] }
        }
        setNotificationHandler(_schema: unknown, callback: (event: { params: Record<string, unknown> }) => void) {
            fixture.register(callback)
        }
        async close() {}
    },
}))

function deferred() {
    let resolve!: () => void
    const promise = new Promise<void>((done) => {
        resolve = done
    })
    return { promise, resolve }
}

const entry = (command: string) => ({ type: "stdio", command })
let slow: ReturnType<typeof deferred>
let directory: string
let hub: McpHub
let updates: string[][]

async function open(mcpServers: Record<string, object>) {
    const file = path.join(directory, "mcp_settings.json")
    await writeFile(file, JSON.stringify({ mcpServers }))
    hub = new McpHub(
        async () => directory,
        async () => file,
        "1.0.0",
        {} as TelemetryService,
    )
    fixture.publish.mockImplementation(async () => {
        updates.push(hub.getAllServersForOwner("owner").map((server) => `${server.name}:${server.status}`))
    })
    return hub.getLatestMcpServersRPC("owner")
}

beforeEach(async () => {
    vi.resetAllMocks()
    slow = deferred()
    directory = await mkdtemp(path.join(tmpdir(), "dline-mcp-rows-"))
    updates = []
    fixture.enabled = true
    fixture.language = "zh-CN"
    fixture.defaults = {}
    fixture.shown = true
    fixture.onShown.mockReturnValue(() => {})
    fixture.connect.mockResolvedValue(undefined)
})

afterEach(async () => {
    slow.resolve()
    await hub?.dispose()
    vi.unstubAllGlobals()
    await rm(directory, { recursive: true, force: true })
})

describe("MCP management catalog and automatic startup", () => {
    it("reports events without protocol names or payloads in host, queued and live notifications", async () => {
        await open({ demo: entry("demo") })
        await vi.waitFor(() => expect(updates).toContainEqual(["demo:connected"]))
        const notify = hub.connections[0].client.fallbackNotificationHandler!
        const params = { secret: "private-value", nested: { token: "private-token" } }
        await notify({ method: "notifications/tools/list_changed" })
        await notify({ method: "notifications/tools/list_changed", params: {} })
        await notify({ method: "notifications/tools/list_changed", params })
        const initial = fixture.showMessage.mock.calls.map(([request]) => request.message)
        expect(initial).toHaveLength(3)
        expect(new Set(initial).size).toBe(1)
        expect(initial[0]).toMatch(/demo.*工具列表/)

        fixture.language = "en"
        for (const method of ["resources/list_changed", "prompts/list_changed", "tasks/status", "private-call"]) {
            await notify({ method: `notifications/${method}`, params })
        }
        const notices = fixture.showMessage.mock.calls.map(([request]) => request.message)
        expect(notices[3]).toMatch(/resource list/i)
        expect(notices[4]).toMatch(/prompt list/i)
        expect(notices[5]).toMatch(/task.*status/i)
        expect(notices[6]).toMatch(/demo.*notification/i)

        const [log] = fixture.register.mock.calls[0]
        const event = { params: { level: "warning", logger: "private-logger", data: JSON.stringify(params) } }
        log(event)
        const queued = hub.getPendingNotifications()
        expect(queued).toMatchObject([{ serverName: "demo", level: "warning", message: expect.stringMatching(/warning/i) }])
        const live: Record<string, string> = {}
        hub.addNotificationCallback((_server, level, message) => {
            live[level] = message
        })
        const levels = ["debug", "info", "notice", "warning", "error", "critical", "alert", "emergency"]
        for (const level of levels) log({ params: { ...event.params, level } })
        expect(Object.keys(live)).toEqual(levels)
        expect(live.warning).toBe(queued[0].message)
        for (const level of levels.slice(4)) expect(live[level]).toMatch(/error/i)
        expect(hub.getPendingNotifications()).toEqual([])
        for (const text of [...notices, ...Object.values(live)]) {
            expect(text).not.toMatch(/private-|notifications\/|list_changed|[{}]/)
        }
    })

    it("publishes the entire list before handshake, starts siblings, and ignores a disabled server's late success", async () => {
        fixture.connect.mockImplementation(async (name) => {
            if (name === "slow") await slow.promise
        })
        const rows = await open({
            slow: entry("slow"),
            fast: entry("fast"),
            off: { ...entry("off"), disabled: true, env: { VALUE: "${env:UNSET_MCP_TEST}" } },
        })
        expect(rows.map((server) => server.name)).toEqual(["slow", "fast", "off"])
        await vi.waitFor(() => expect(updates).toContainEqual(["slow:connecting", "fast:connected", "off:disconnected"]))
        expect(fixture.readVariable).not.toHaveBeenCalled()
        expect(fixture.start.mock.calls.flat()).toEqual(["slow", "fast"])
        await hub.toggleServerDisabledRPC("slow", true)
        expect(fixture.close).toHaveBeenCalledWith("slow")
        slow.resolve()
        await vi.waitFor(() => expect(hub.isConnecting).toBe(false))
        expect((await hub.getLatestMcpServersRPC())[0]).toMatchObject({ disabled: true, status: "disconnected" })
        expect(hub.getServers().map((server) => server.name)).toEqual(["fast"])
    })

    it("applies a new configuration while another server is still handshaking", async () => {
        fixture.connect.mockImplementation(async (name) => {
            if (name === "slow") await slow.promise
        })
        await open({ slow: entry("slow") })
        await vi.waitFor(() => expect(fixture.connect).toHaveBeenCalledWith("slow"))
        const { mcpServers } = McpSettingsSchema.parse({ mcpServers: { slow: entry("slow"), added: entry("added") } })
        const refresh = hub.updateServerConnections(mcpServers)
        await vi.waitFor(() => expect(updates).toContainEqual(["slow:connecting", "added:connected"]))
        expect(fixture.start.mock.calls.flat()).toEqual(["slow", "added"])
        expect(hub.isConnecting).toBe(true)
        slow.resolve()
        await refresh
        await vi.waitFor(() => expect(updates).toContainEqual(["slow:connected", "added:connected"]))
    })

    it("replaces a pending configuration without saving the obsolete prompt or starting its command", async () => {
        fixture.prompt.mockImplementationOnce(async () => {
            await slow.promise
            return "obsolete"
        })
        await open({ local: { ...entry("old"), env: { VALUE: "${env:UNSET_MCP_TEST}" } } })
        await vi.waitFor(() => expect(fixture.prompt).toHaveBeenCalledOnce())
        expect(hub.getServers()).toEqual([])
        expect(hub.getAllServersForOwner("owner")[0].status).toBe("connecting")
        const { mcpServers } = McpSettingsSchema.parse({ mcpServers: { local: entry("new") } })
        await hub.updateServerConnections(mcpServers)
        await vi.waitFor(() => expect(updates).toContainEqual(["local:connected"]))
        const beforeAnswer = updates.length
        slow.resolve()
        await vi.waitFor(() => expect(updates.length).toBeGreaterThan(beforeAnswer))
        expect(fixture.saveVariable).not.toHaveBeenCalled()
        expect(fixture.start.mock.calls.flat()).toEqual(["new"])
        expect(hub.getServers().map((server) => server.status)).toEqual(["connected"])
    })

    it("resumes only included deferred prompts and wakes the other entry when enabled", async () => {
        fixture.shown = false
        const env = { VALUE: "${env:UNSET_MCP_TEST}" }
        await open({ local: { ...entry("local"), env }, other: { ...entry("other"), env } })
        await vi.waitFor(() => expect(updates).toContainEqual(["local:disconnected", "other:disconnected"]))
        expect(hub.getServers()).toEqual([])
        fixture.defaults = { local: false }
        hub.refreshMcpUsage()
        fixture.prompt.mockResolvedValue("fixture-value")
        fixture.shown = true
        fixture.onShown.mock.calls[0][0]()
        await vi.waitFor(() => expect(updates).toContainEqual(["local:disconnected", "other:connected"]))
        expect(fixture.prompt.mock.calls.map(([input]) => input.serverLabel)).toEqual(["other"])
        fixture.defaults = { local: true }
        hub.refreshMcpUsage()
        await vi.waitFor(() => expect(updates).toContainEqual(["local:connected", "other:connected"]))
        expect(fixture.start.mock.calls.flat()).toEqual(["other", "local"])
    })

    it("does not auto-start workspace exclusions; task opt-in respects a disabled connection", async () => {
        fixture.defaults = { local: false }
        const rows = await open({ local: entry("local"), blocked: { ...entry("blocked"), disabled: true } })
        await vi.waitFor(() => expect(hub.isConnecting).toBe(false))
        expect(rows.map((row) => row.status)).toEqual(["disconnected", "disconnected"])
        expect(fixture.start).not.toHaveBeenCalled()
        hub.setTaskUsage("owner", { local: true, blocked: true })
        await vi.waitFor(() => expect(updates).toContainEqual(["local:connected", "blocked:disconnected"]))
        hub.setTaskUsage("other", { local: false })
        expect(fixture.start.mock.calls.flat()).toEqual(["local"])
        expect(fixture.close).not.toHaveBeenCalled()
    })

    it("does not wake a disabled project server from inherited or restored task selections", async () => {
        const root = path.join(directory, ".agents", "mcp")
        const id = `docs@${createWorkspaceMcpScopeHash(directory)}`
        await mkdir(root, { recursive: true })
        await writeFile(
            path.join(root, "docs.json"),
            JSON.stringify({ name: "docs", ...entry("docs"), env: { VALUE: "${env:UNSET_MCP_TEST}" } }),
        )
        fixture.shown = false
        fixture.prompt.mockResolvedValue("fixture-value")
        await open({})
        await hub.registerWorkspaceOwner("owner", [directory])
        await vi.waitFor(() => expect(fixture.onShown).toHaveBeenCalledOnce())
        hub.setTaskUsage("owner", { [id]: true })
        fixture.defaults = { [id]: false }
        hub.refreshMcpUsage()
        fixture.shown = true
        fixture.onShown.mock.calls[0][0]()
        hub.setTaskUsage("owner")
        hub.setTaskUsage("owner", { [id]: true })
        hub.setTaskUsage("owner", { [id]: true, other: true })
        await vi.waitFor(() => expect(hub.isConnecting).toBe(false))
        expect(fixture.prompt).not.toHaveBeenCalled()
        expect(fixture.start).not.toHaveBeenCalled()
        expect(hub.getAllServersForOwner("owner")).toMatchObject([{ name: id, status: "disconnected" }])

        hub.setTaskUsage("owner", { [id]: false })
        hub.setTaskUsage("owner", { [id]: true })
        await vi.waitFor(() => expect(hub.getServersForOwner("owner")[0]?.status).toBe("connected"))
        expect(fixture.prompt.mock.calls.map(([request]) => request.serverLabel)).toEqual(["docs"])
        expect(fixture.start.mock.calls.flat()).toEqual(["docs"])
    })

    it("keeps configuration visible with the feature off, then starts only enabled entries", async () => {
        fixture.enabled = false
        const rows = await open({ local: entry("local"), off: { ...entry("off"), disabled: true } })
        await vi.waitFor(() => expect(hub.isConnecting).toBe(false))
        expect(rows).toHaveLength(2)
        expect(fixture.start).not.toHaveBeenCalled()
        fixture.enabled = true
        hub.refreshMcpUsage()
        await vi.waitFor(() => expect(updates).toContainEqual(["local:connected", "off:disconnected"]))
        expect(fixture.start.mock.calls.flat()).toEqual(["local"])
    })

    it("keeps a healthy shared SSE connection but stops recovery when no task wants it", async () => {
        vi.stubGlobal("EventSource", global.EventSource)
        await open({ remote: { type: "sse", url: "https://fixture.invalid/sse" } })
        await vi.waitFor(() => expect(updates).toContainEqual(["remote:connected"]))
        const { transport } = hub.connections[0]
        fixture.defaults = { remote: false }
        hub.refreshMcpUsage()
        expect(fixture.close).not.toHaveBeenCalled()
        await transport.onerror?.(new Error("offline"))
        expect(fixture.close).toHaveBeenCalledWith("sse")
        expect(hub.getServers()).toEqual([])
        expect(updates.at(-1)).toEqual(["remote:disconnected"])
        hub.setTaskUsage("owner", { remote: true })
        await vi.waitFor(() => expect(hub.getServers()[0]?.status).toBe("connected"))
        expect(hub.connections[0].transport).not.toBe(transport)
        expect(fixture.connect.mock.calls.flat()).toEqual(["sse", "sse"])
    })

    it("retains a server that failed before client registration and retries in the same row", async () => {
        fixture.start.mockImplementationOnce(() => {
            throw Object.assign(new Error("spawn failed"), { code: "ENOENT" })
        })
        await open({ broken: entry("broken") })
        await vi.waitFor(() => expect(updates).toContainEqual(["broken:disconnected"]))
        expect(hub.getAllServersForOwner("owner")[0].error).toBeTruthy()
        const result = await hub.restartConnectionRPC("broken")
        expect(result.map((row) => [row.name, row.status])).toEqual([["broken", "connected"]])
    })
})
