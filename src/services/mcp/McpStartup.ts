import { StateManager } from "@core/storage/StateManager"
import type { McpServer } from "@shared/mcp"
import type { McpServerConfig } from "./types"

interface TaskUsage {
    selection: Readonly<Record<string, boolean>>
    optedIn: ReadonlySet<string>
}

/** Connection policy and rows that do not have a transport yet. Live clients remain owned by McpHub. */
export class McpStartup {
    private readonly tasks = new Map<string, TaskUsage>()
    private readonly pending = new Map<string, { server: McpServer; variable?: "deferred" | "missing" }>()

    constructor(private readonly isProjectServer: (name: string) => boolean) {}

    setTask(owner: string, selection?: Readonly<Record<string, boolean>>): void {
        if (!selection) {
            this.tasks.delete(owner)
            return
        }
        // A task's first snapshot can contain inherited or restored values. Only a later
        // off-to-on edit can opt a project server back into startup against its default.
        const previous = this.tasks.get(owner)
        const optedIn = new Set<string>()
        if (previous) {
            const defaults = StateManager.get().getWorkspaceStateKey("mcpServersToggles")
            for (const [name, enabled] of Object.entries(selection)) {
                if (!enabled || defaults?.[name] !== false) continue
                if (previous.selection[name] === false || previous.optedIn.has(name)) optedIn.add(name)
            }
        }
        this.tasks.set(owner, { selection, optedIn })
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
        const project = this.isProjectServer(name)
        for (const { selection, optedIn } of this.tasks.values()) {
            if (project ? optedIn.has(name) : selection[name] === true) return true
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
