import type { McpServer } from "@shared/mcp"
import { StringRequest } from "@shared/proto/dline/common"
import { ToggleMcpServerRequest } from "@shared/proto/dline/mcp"
import { beforeEach, describe, expect, it, vi } from "vitest"
import type { Controller } from "../index"
import { authenticateMcpServer } from "./authenticateMcpServer"
import { clearMcpServerVariables } from "./clearMcpServerVariables"
import { projectMcpServersWithToggleOverrides } from "./mcp-server-toggle-projection"
import { restartMcpServer } from "./restartMcpServer"
import { toggleMcpServer } from "./toggleMcpServer"

const host = vi.hoisted(() => ({ getWorkspacePaths: vi.fn<() => Promise<{ paths: string[] }>>() }))
vi.mock("@/hosts/host-provider", () => ({ HostProvider: { workspace: host } }))
vi.mock("./subscribeToMcpServers", () => ({ sendMcpServersUpdate: vi.fn(async () => {}) }))

const serverName = "fixture"
const serverRequest = StringRequest.create({ value: serverName })

function setup() {
    const server: McpServer = { name: serverName, config: "{}", status: "connected", disabled: false }
    const preferences: Record<string, boolean> = {}
    const events: string[] = []
    const hub = {
        getAllServersForOwner: () => [server],
        async toggleServerDisabledRPC(_name: string, disabled: boolean) {
            server.disabled = disabled
            server.status = disabled ? "disconnected" : "connected"
            events.push(disabled ? "stop" : "start")
        },
        async restartConnectionRPC() {
            events.push("restart")
        },
        async initiateOAuth() {
            events.push("oauth")
        },
        async clearSavedVariablesRPC(_name: string, reconnect: boolean) {
            events.push(reconnect ? "clear-and-reconnect" : "clear")
        },
    }
    const controller = {
        mcpHub: hub,
        mcpOwnerId: "owner",
        getLatestMcpServersForOwner: async () => projectMcpServersWithToggleOverrides([server], preferences),
        setWorkspaceMcpServerEnabled: (name: string, enabled: boolean) => {
            preferences[name] = enabled
        },
    } as unknown as Controller
    const toggle = (disabled: boolean, globalSettings = false) =>
        toggleMcpServer(controller, ToggleMcpServerRequest.create({ serverName, disabled, globalSettings }))
    return { controller, events, preferences, toggle }
}

describe("MCP connection and workspace controls", () => {
    beforeEach(() => host.getWorkspacePaths.mockResolvedValue({ paths: ["/workspace"] }))

    it("keeps the shared connection manageable when a workspace stops using it", async () => {
        const { controller, events, toggle } = setup()
        expect((await toggle(true)).mcpServers[0]).toMatchObject({ disabled: true, connectionDisabled: false })
        expect(events).toEqual([])
        await restartMcpServer(controller, serverRequest)
        await authenticateMcpServer(controller, serverRequest)
        expect(events).toEqual(["restart", "oauth"])
    })

    it("stops globally regardless of the workspace preference and clears ENV without reconnecting", async () => {
        const { controller, events, preferences, toggle } = setup()
        expect((await toggle(true, true)).mcpServers[0]).toMatchObject({ disabled: true, connectionDisabled: true })
        expect(preferences).toEqual({})
        expect((await toggle(false)).mcpServers[0]).toMatchObject({ disabled: true, connectionDisabled: true })
        await restartMcpServer(controller, serverRequest)
        await authenticateMcpServer(controller, serverRequest)
        await clearMcpServerVariables(controller, serverRequest)
        expect(events).toEqual(["stop", "clear"])
    })

    it("stops and starts globally from chat when no workspace is open", async () => {
        host.getWorkspacePaths.mockResolvedValue({ paths: [] })
        const { events, preferences, toggle } = setup()
        expect((await toggle(true)).mcpServers[0]).toMatchObject({ disabled: true, connectionDisabled: true })
        expect((await toggle(false)).mcpServers[0]).toMatchObject({ disabled: false, connectionDisabled: false })
        expect(events).toEqual(["stop", "start"])
        expect(preferences).toEqual({})
    })
})
