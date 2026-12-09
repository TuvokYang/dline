import { deriveUniqueMcpServerKey } from "@shared/mcp-native-name"

// Shared by the MCP connection lifecycle and the native tool preview.
const serverNames = new Map<string, string>()

export function registerServerKey(serverName: string): string {
    for (const [key, name] of serverNames) {
        if (name === serverName) return key
    }
    const key = deriveUniqueMcpServerKey(serverName, (candidate) => serverNames.has(candidate))
    serverNames.set(key, serverName)
    return key
}

export function resolveServerName(key: string): string {
    return serverNames.get(key) || key
}

export function forgetServerKey(key: string): boolean {
    return serverNames.delete(key)
}
