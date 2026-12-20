import type { ToggleMcpServerRequest } from "@shared/proto/dline/mcp"
import { McpServers } from "@shared/proto/dline/mcp"
import { HostProvider } from "@/hosts/host-provider"
import { Logger } from "@/shared/services/Logger"
import { convertMcpServersToProtoMcpServers } from "../../../shared/proto-conversions/mcp/mcp-server-conversion"
import type { Controller } from "../index"
import { sendMcpServersUpdate } from "./subscribeToMcpServers"

/**
 * Toggles an MCP server's enabled/disabled status
 * @param controller The controller instance
 * @param request The request containing server ID and disabled status
 * @returns A response indicating success or failure
 */
export async function toggleMcpServer(controller: Controller, request: ToggleMcpServerRequest): Promise<McpServers> {
    try {
        const workspaceOnly = !request.globalSettings && (await HostProvider.workspace.getWorkspacePaths({})).paths.length > 0
        if (workspaceOnly) {
            controller.setWorkspaceMcpServerEnabled(request.serverName, !request.disabled)
            await sendMcpServersUpdate()
        } else {
            await controller.mcpHub?.toggleServerDisabledRPC(request.serverName, request.disabled)
        }
        const mcpServers = await controller.getLatestMcpServersForOwner()

        // Convert from McpServer[] to ProtoMcpServer[] ensuring all required fields are set
        const protoServers = convertMcpServersToProtoMcpServers(mcpServers)

        return McpServers.create({ mcpServers: protoServers })
    } catch (error) {
        Logger.error(`Failed to toggle MCP server ${request.serverName}:`, error)
        throw error
    }
}
