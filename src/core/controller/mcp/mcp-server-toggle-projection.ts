import type { McpServer } from "@shared/mcp"

/**
 * Apply one sparse capability scope without mutating the shared MCP server state.
 *
 * A workspace preference cannot enable a server disabled by its connection owner.
 */
export function projectMcpServersWithToggleOverrides(
    servers: readonly McpServer[],
    overrides: Readonly<Record<string, boolean>>,
): McpServer[] {
    return servers.map((server) => {
        const connectionDisabled = server.disabled === true
        return {
            ...server,
            connectionDisabled,
            disabled: connectionDisabled || (Object.hasOwn(overrides, server.name) && overrides[server.name] === false),
        }
    })
}
