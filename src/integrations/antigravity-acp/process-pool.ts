import path from "node:path"
import type { InitializeResponse } from "@agentclientprotocol/sdk"
import {
    type AcpParticipantCleanupResult,
    type AcpProcessParticipant,
    AcpProcessRegistry,
    type CleanupIdleAcpProcessesOptions,
    type CleanupIdleAcpProcessesResult,
    DEFAULT_ACP_IDLE_CLEANUP_MS,
    isSameOrNestedPath,
    matchesWorkspaceScope,
    workspaceAcpProcessManager,
} from "../acp"
import { resolveAntigravityBinary } from "./binary"
import { AntigravityAcpClient } from "./protocol-client"
import type { AntigravityAcpLaunchConfig } from "./types"

const ANTIGRAVITY_ACP_PROVIDER_ID = "antigravity"
const ANTIGRAVITY_ACP_COMMAND_HINT = "acp"

export interface AntigravityAcpLease {
    readonly client: AntigravityAcpClient
    readonly initResponse: InitializeResponse
    release(): void
    evict(): Promise<void>
}

export interface AntigravityAcpProcessPoolOptions {
    /**
     * Optional per-release idle timer override. When omitted (the default),
     * pooled ACP children stay alive across idle periods and are cleaned up by
     * workspace 24-hour maintenance, task deletion, auth changes, or extension
     * deactivation.
     */
    readonly idleTtlMs?: number
    /** Minimum continuous idle duration before workspace cleanup terminates a process (defaults to 24 hours). */
    readonly maxIdleMs?: number
    /** Override the shared ACP PID registry (mainly for isolated tests). */
    readonly registry?: AcpProcessRegistry
}

interface PoolEntry {
    readonly key: string
    readonly cwd: string
    readonly workspacePath?: string
    readonly binaryPath: string
    readonly pid: number | undefined
    readonly client: AntigravityAcpClient
    readonly initResponse: InitializeResponse
    readonly unsubscribeExit: () => void
    activeLeases: number
    lastActiveAtMs: number
    /** Timestamp when `activeLeases` dropped to 0; `null` while any lease is active. */
    idleSinceMs: number | null
    idleTimer: ReturnType<typeof setTimeout> | undefined
}

function buildPoolKey(binaryPath: string, config: AntigravityAcpLaunchConfig): string {
    return JSON.stringify({
        binaryPath,
        mode: config.mode,
        cwd: config.cwd,
        additionalDirectories: [...(config.additionalDirectories ?? [])].sort(),
        agentName: config.agentName?.trim() || "",
        enableSandbox: Boolean(config.enableSandbox),
        disableTelemetry: config.disableTelemetry !== false,
        includeDefaultCustomizations: config.includeDefaultCustomizations !== false,
        // AGY reads this at process startup, not when a session is opened.
        autoCompactTokens: config.autoCompactTokens,
    })
}

export class AntigravityAcpProcessPool implements AcpProcessParticipant {
    readonly provider = ANTIGRAVITY_ACP_PROVIDER_ID

    private readonly entries = new Map<string, PoolEntry>()
    private readonly pending = new Map<string, Promise<PoolEntry>>()
    private readonly idleTtlMs: number | undefined
    private readonly maxIdleMs: number
    private readonly registry: AcpProcessRegistry
    private workspacePathProvider: (() => string | undefined) | undefined

    constructor(options?: number | AntigravityAcpProcessPoolOptions) {
        if (typeof options === "number") {
            this.idleTtlMs = options > 0 ? options : undefined
            this.maxIdleMs = DEFAULT_ACP_IDLE_CLEANUP_MS
            this.registry = workspaceAcpProcessManager.registry
        } else {
            this.idleTtlMs = options?.idleTtlMs && options.idleTtlMs > 0 ? options.idleTtlMs : undefined
            this.maxIdleMs = options?.maxIdleMs ?? DEFAULT_ACP_IDLE_CLEANUP_MS
            this.registry = options?.registry ?? workspaceAcpProcessManager.registry
        }
    }

    setWorkspacePathProvider(provider: (() => string | undefined) | undefined): void {
        this.workspacePathProvider = provider
    }

    private resolveWorkspacePath(explicitWorkspacePath?: string): string | undefined {
        const candidate = explicitWorkspacePath?.trim() || this.workspacePathProvider?.()?.trim()
        return candidate ? path.resolve(candidate) : undefined
    }

    async acquire(config: AntigravityAcpLaunchConfig): Promise<AntigravityAcpLease> {
        const resolved = resolveAntigravityBinary(config.binaryPath)
        if (!resolved.found || !resolved.binaryPath) {
            throw new Error(resolved.error || "Antigravity CLI not found.")
        }

        const key = buildPoolKey(resolved.binaryPath, config)
        let entry = this.entries.get(key)

        if (entry && !entry.client.isAlive()) {
            await this.disposeAndClearEntry(entry)
            entry = undefined
        }

        if (!entry) {
            let pendingEntry = this.pending.get(key)
            if (!pendingEntry) {
                pendingEntry = this.spawnAndInitialize(key, resolved.binaryPath, config)
                this.pending.set(key, pendingEntry)
            }
            try {
                entry = await pendingEntry
            } finally {
                if (this.pending.get(key) === pendingEntry) {
                    this.pending.delete(key)
                }
            }
        }

        if (entry.idleTimer) {
            clearTimeout(entry.idleTimer)
            entry.idleTimer = undefined
        }
        const nowMs = Date.now()
        entry.activeLeases += 1
        entry.lastActiveAtMs = nowMs
        entry.idleSinceMs = null
        if (entry.pid) {
            void this.registry.markBusy(entry.pid, nowMs).catch(() => undefined)
        }

        let settled = false
        return {
            client: entry.client,
            initResponse: entry.initResponse,
            release: () => {
                if (settled) return
                settled = true
                const releaseNowMs = Date.now()
                entry.activeLeases = Math.max(0, entry.activeLeases - 1)
                entry.lastActiveAtMs = releaseNowMs
                if (entry.activeLeases === 0 && this.entries.get(key) === entry) {
                    if (!entry.client.isAlive()) {
                        void this.disposeAndClearEntry(entry)
                        return
                    }
                    entry.idleSinceMs = releaseNowMs
                    if (entry.pid) {
                        void this.registry.markIdle(entry.pid, releaseNowMs).catch(() => undefined)
                    }
                    if (this.idleTtlMs !== undefined) {
                        entry.idleTimer = setTimeout(() => {
                            if (entry.activeLeases === 0 && this.entries.get(key) === entry) {
                                void this.disposeAndClearEntry(entry)
                            }
                        }, this.idleTtlMs)
                        entry.idleTimer.unref?.()
                    }
                } else if (entry.pid) {
                    void this.registry.markBusy(entry.pid, releaseNowMs).catch(() => undefined)
                }
            },
            evict: async () => {
                if (settled) {
                    if (this.entries.get(key) === entry) {
                        await this.disposeAndClearEntry(entry)
                    }
                    return
                }
                settled = true
                entry.activeLeases = Math.max(0, entry.activeLeases - 1)
                await this.disposeAndClearEntry(entry)
            },
        }
    }

    async invalidateAll(): Promise<void> {
        const snapshot = [...this.entries.values()]
        for (const entry of snapshot) {
            await this.disposeAndClearEntry(entry)
        }
    }

    async disposeAll(): Promise<void> {
        await this.invalidateAll()
    }

    /** Evict pooled ACP processes whose working directory sits inside `dirPath`. */
    async evictByCwdPrefix(dirPath: string): Promise<void> {
        const snapshot = [...this.entries.values()]
        for (const entry of snapshot) {
            if (!isSameOrNestedPath(entry.cwd, dirPath)) continue
            await this.disposeAndClearEntry(entry)
        }
    }

    /**
     * Clean up in-memory pooled processes that have been continuously idle for
     * at least `maxIdleMs`. Actively running processes (`activeLeases > 0` or
     * `idleSinceMs === null`) are always retained.
     */
    async cleanupIdle(options: {
        readonly workspacePath?: string
        readonly maxIdleMs?: number
        readonly nowMs?: number
    }): Promise<AcpParticipantCleanupResult> {
        const maxIdleMs = options.maxIdleMs ?? this.maxIdleMs
        const nowMs = options.nowMs ?? Date.now()
        const workspacePath = options.workspacePath ? path.resolve(options.workspacePath) : undefined

        let removed = 0
        let terminated = 0
        const retainedPids = new Set<number>()

        for (const entry of [...this.entries.values()]) {
            if (!entry.client.isAlive()) {
                await this.disposeAndClearEntry(entry)
                removed += 1
                continue
            }

            const inScope = matchesWorkspaceScope(entry, workspacePath)
            const isIdleLongEnough =
                entry.activeLeases === 0 && entry.idleSinceMs !== null && nowMs - entry.idleSinceMs >= maxIdleMs

            if (inScope && isIdleLongEnough) {
                await this.disposeAndClearEntry(entry)
                removed += 1
                terminated += 1
                continue
            }

            if (entry.pid) {
                retainedPids.add(entry.pid)
            }
        }

        return { removed, terminated, retainedPids }
    }

    /** Convenience method to sweep both this pool's idle processes and persisted records. */
    async cleanupIdleWithRegistry(
        options?: Omit<CleanupIdleAcpProcessesOptions, "activePids">,
    ): Promise<CleanupIdleAcpProcessesResult> {
        const maxIdleMs = options?.maxIdleMs ?? this.maxIdleMs
        const nowMs = options?.nowMs ?? Date.now()
        const workspacePath = options?.workspacePath ? path.resolve(options.workspacePath) : undefined
        const poolResult = await this.cleanupIdle({ workspacePath, maxIdleMs, nowMs })
        const registryResult = await this.registry.cleanupIdle({
            ...options,
            workspacePath,
            maxIdleMs,
            nowMs,
            activePids: poolResult.retainedPids,
        })
        return {
            removed: poolResult.removed + registryResult.removed,
            terminated: poolResult.terminated + registryResult.terminated,
        }
    }

    size(): number {
        return this.entries.size
    }

    private clearEntry(entry: PoolEntry): void {
        if (entry.idleTimer) {
            clearTimeout(entry.idleTimer)
            entry.idleTimer = undefined
        }
        entry.unsubscribeExit()
        if (this.entries.get(entry.key) === entry) {
            this.entries.delete(entry.key)
        }
    }

    private async disposeAndClearEntry(entry: PoolEntry): Promise<void> {
        this.clearEntry(entry)
        await entry.client.dispose()
        if (entry.pid) {
            await this.registry.remove(entry.pid).catch(() => undefined)
        }
    }

    private async spawnAndInitialize(key: string, binaryPath: string, config: AntigravityAcpLaunchConfig): Promise<PoolEntry> {
        const client = new AntigravityAcpClient(binaryPath, config)
        try {
            const initResponse = await client.initialize({ enableTerminalAuth: true })
            const nowMs = Date.now()
            const cwd = path.resolve(config.cwd)
            const workspacePath = this.resolveWorkspacePath(config.workspacePath)
            const pid = client.pid

            let entryRef: PoolEntry | undefined
            const unsubscribeExit = client.onExit(() => {
                if (entryRef) {
                    this.clearEntry(entryRef)
                }
                if (pid) {
                    void this.registry.remove(pid).catch(() => undefined)
                }
            })

            const entry: PoolEntry = {
                key,
                cwd,
                workspacePath,
                binaryPath,
                pid,
                client,
                initResponse,
                unsubscribeExit,
                activeLeases: 0,
                lastActiveAtMs: nowMs,
                idleSinceMs: null,
                idleTimer: undefined,
            }
            entryRef = entry
            this.entries.set(key, entry)

            if (pid) {
                await this.registry
                    .record({
                        provider: ANTIGRAVITY_ACP_PROVIDER_ID,
                        pid,
                        ownerPid: process.pid,
                        workspacePath,
                        cwd,
                        binaryPath,
                        commandHint: ANTIGRAVITY_ACP_COMMAND_HINT,
                        state: "busy",
                        startedAtMs: nowMs,
                        lastActiveAtMs: nowMs,
                        idleSinceMs: null,
                    })
                    .catch(() => undefined)
            }

            return entry
        } catch (error) {
            await client.dispose()
            throw error
        }
    }
}

export const antigravityAcpProcessPool = new AntigravityAcpProcessPool()
workspaceAcpProcessManager.register(antigravityAcpProcessPool)

export async function invalidateAntigravityAcpProcesses(): Promise<void> {
    await antigravityAcpProcessPool.invalidateAll()
}

export async function evictAntigravityAcpProcessesUnder(dirPath: string): Promise<void> {
    await antigravityAcpProcessPool.evictByCwdPrefix(dirPath)
}

export async function disposeAllAntigravityAcpProcesses(): Promise<void> {
    await antigravityAcpProcessPool.invalidateAll()
}
