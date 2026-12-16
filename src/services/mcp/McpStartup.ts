import { StateManager } from "@core/storage/StateManager"
import type { McpServer } from "@shared/mcp"
import type { McpServerConfig } from "./types"

/** Connection policy and rows that do not have a transport yet. Live clients remain owned by McpHub. */
export class McpStartup {
    private readonly tasks = new Map<string, Readonly<Record<string, boolean>>>()
    private readonly pending = new Map<string, { server: McpServer; variable?: "deferred" | "missing" }>()

    setTask(owner: string, servers?: Readonly<Record<string, boolean>>): void {
        if (servers) this.tasks.set(owner, servers)
        else this.tasks.delete(owner)
    }

    /** Apply the same enterprise restrictions to discovery and transport creation. */
    permitted(name: string, config: McpServerConfig): boolean {
        const policy = StateManager.get().getRemoteConfigSettings()
        if (config.type === "stdio") {
            if (policy.mcpMarketplaceEnabled === false) return false
            return !policy.allowedMCPServers?.length || policy.allowedMCPServers.some((entry) => entry.id === name)
        }
        return !policy.blockPersonalRemoteMCPServers || !!policy.remoteMCPServers?.some((entry) => entry.url === config.url)
    }

    /** A task may opt into a dormant workspace default, never a disabled connection. */
    wantsConnection(name: string, config: McpServerConfig): boolean {
        if (config.disabled || !this.permitted(name, config)) return false
        const state = StateManager.get()
        if (!state.getCanonicalSettingsKey("mcpEnabled")) return false
        if (state.getWorkspaceStateKey("mcpServersToggles")?.[name] !== false) return true
        for (const selection of this.tasks.values()) {
            if (selection[name] === true) return true
        }
        return false
    }

    get isConnecting(): boolean {
        return Array.from(this.pending.values()).some(({ server }) => server.status === "connecting")
    }

    begin(server: McpServer): void {
        this.pending.set(server.name, { server })
    }

    get(name: string): McpServer | undefined {
        return this.pending.get(name)?.server
    }

    waitForVariable(server: McpServer, variable: "deferred" | "missing"): void {
        this.pending.set(server.name, { server, variable })
    }

    waitingForVariable(name: string): boolean {
        return this.pending.get(name)?.variable !== undefined
    }

    /** Only deferred prompts resume automatically; a declined prompt needs a manual restart. */
    releaseDeferred(): void {
        for (const [name, entry] of this.pending) {
            if (entry.variable === "deferred") this.forget(name)
        }
    }

    forget(name: string): void {
        this.pending.delete(name)
    }

    retain(names: ReadonlySet<string>): void {
        for (const name of this.pending.keys()) {
            if (!names.has(name)) this.forget(name)
        }
    }

    dispose(): void {
        this.pending.clear()
        this.tasks.clear()
    }
}
