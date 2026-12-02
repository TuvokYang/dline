import path from "node:path"
import type { InitializeResponse } from "@agentclientprotocol/sdk"
import { resolveAntigravityBinary } from "./binary"
import { AntigravityAcpClient } from "./protocol-client"
import type { AntigravityAcpLaunchConfig } from "./types"

const DEFAULT_IDLE_TTL_MS = 5 * 60 * 1000

export interface AntigravityAcpLease {
    readonly client: AntigravityAcpClient
    readonly initResponse: InitializeResponse
    release(): void
    evict(): Promise<void>
}

interface PoolEntry {
    readonly key: string
    readonly cwd: string
    readonly client: AntigravityAcpClient
    readonly initResponse: InitializeResponse
    activeLeases: number
    idleTimer: ReturnType<typeof setTimeout> | undefined
}

function isPathWithinDirectory(candidatePath: string, rootDir: string): boolean {
    const resolvedCandidate = path.resolve(candidatePath)
    const resolvedRoot = path.resolve(rootDir)
    const normalizedCandidate = process.platform === "win32" ? resolvedCandidate.toLowerCase() : resolvedCandidate
    const normalizedRoot = process.platform === "win32" ? resolvedRoot.toLowerCase() : resolvedRoot
    const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
    return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(prefix)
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
    })
}

export class AntigravityAcpProcessPool {
    private readonly entries = new Map<string, PoolEntry>()
    private readonly pending = new Map<string, Promise<PoolEntry>>()

    constructor(private readonly idleTtlMs = DEFAULT_IDLE_TTL_MS) {}

    async acquire(config: AntigravityAcpLaunchConfig): Promise<AntigravityAcpLease> {
        const resolved = resolveAntigravityBinary(config.binaryPath)
        if (!resolved.found || !resolved.binaryPath) {
            throw new Error(resolved.error || "Antigravity CLI not found.")
        }

        const key = buildPoolKey(resolved.binaryPath, config)
        let entry = this.entries.get(key)

        if (entry && !entry.client.isAlive()) {
            this.clearEntry(entry)
            await entry.client.dispose()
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
        entry.activeLeases += 1

        let settled = false
        return {
            client: entry.client,
            initResponse: entry.initResponse,
            release: () => {
                if (settled) return
                settled = true
                entry.activeLeases = Math.max(0, entry.activeLeases - 1)
                if (entry.activeLeases === 0 && this.entries.get(key) === entry) {
                    if (!entry.client.isAlive()) {
                        this.clearEntry(entry)
                        void entry.client.dispose()
                        return
                    }
                    entry.idleTimer = setTimeout(() => {
                        if (entry.activeLeases === 0 && this.entries.get(key) === entry) {
                            this.clearEntry(entry)
                            void entry.client.dispose()
                        }
                    }, this.idleTtlMs)
                    entry.idleTimer.unref?.()
                }
            },
            evict: async () => {
                if (settled) {
                    if (this.entries.get(key) === entry) {
                        this.clearEntry(entry)
                        await entry.client.dispose()
                    }
                    return
                }
                settled = true
                entry.activeLeases = Math.max(0, entry.activeLeases - 1)
                if (this.entries.get(key) === entry) {
                    this.clearEntry(entry)
                }
                await entry.client.dispose()
            },
        }
    }

    async invalidateAll(): Promise<void> {
        const snapshot = [...this.entries.values()]
        for (const entry of snapshot) {
            this.clearEntry(entry)
            await entry.client.dispose()
        }
    }

    /** Evict pooled ACP processes whose working directory sits inside `dirPath`. */
    async evictByCwdPrefix(dirPath: string): Promise<void> {
        const snapshot = [...this.entries.values()]
        for (const entry of snapshot) {
            if (!isPathWithinDirectory(entry.cwd, dirPath)) continue
            this.clearEntry(entry)
            await entry.client.dispose()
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
        if (this.entries.get(entry.key) === entry) {
            this.entries.delete(entry.key)
        }
    }

    private async spawnAndInitialize(key: string, binaryPath: string, config: AntigravityAcpLaunchConfig): Promise<PoolEntry> {
        const client = new AntigravityAcpClient(binaryPath, config)
        try {
            const initResponse = await client.initialize({ enableTerminalAuth: true })
            const entry: PoolEntry = {
                key,
                cwd: path.resolve(config.cwd),
                client,
                initResponse,
                activeLeases: 0,
                idleTimer: undefined,
            }
            this.entries.set(key, entry)
            return entry
        } catch (error) {
            await client.dispose()
            throw error
        }
    }
}

export const antigravityAcpProcessPool = new AntigravityAcpProcessPool()

export async function invalidateAntigravityAcpProcesses(): Promise<void> {
    await antigravityAcpProcessPool.invalidateAll()
}

export async function evictAntigravityAcpProcessesUnder(dirPath: string): Promise<void> {
    await antigravityAcpProcessPool.evictByCwdPrefix(dirPath)
}

export async function disposeAllAntigravityAcpProcesses(): Promise<void> {
    await antigravityAcpProcessPool.invalidateAll()
}
