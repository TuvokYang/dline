import path from "node:path"
import {
    AcpProcessRegistry,
    type CleanupIdleAcpProcessesOptions,
    type CleanupIdleAcpProcessesResult,
    DEFAULT_ACP_IDLE_CLEANUP_MS,
} from "./process-registry"

const DEFAULT_WORKSPACE_SWEEP_INTERVAL_MS = 60 * 60 * 1000

export interface AcpParticipantCleanupResult extends CleanupIdleAcpProcessesResult {
    /** Live in-memory PIDs retained by this participant (either busy or idle < maxIdleMs). */
    readonly retainedPids: ReadonlySet<number>
}

export interface AcpProcessParticipant {
    readonly provider: string
    setWorkspacePathProvider(provider: (() => string | undefined) | undefined): void
    cleanupIdle(options: {
        readonly workspacePath?: string
        readonly maxIdleMs: number
        readonly nowMs: number
    }): Promise<AcpParticipantCleanupResult>
    disposeAll(): Promise<void>
}

export interface AcpWorkspaceMaintenanceHandle {
    dispose(): void
}

/**
 * Shared workspace-level coordinator for all ACP child process pools/runners.
 *
 * Any ACP provider registers its pool here so extension activation, periodic
 * 24-hour idle sweeps, and extension deactivation manage all ACP child
 * processes uniformly.
 */
export class WorkspaceAcpProcessManager {
    private readonly participants = new Set<AcpProcessParticipant>()
    private workspacePathProvider: (() => string | undefined) | undefined

    constructor(readonly registry: AcpProcessRegistry = new AcpProcessRegistry()) {}

    register(participant: AcpProcessParticipant): () => void {
        this.participants.add(participant)
        if (this.workspacePathProvider) {
            participant.setWorkspacePathProvider(this.workspacePathProvider)
        }
        return () => {
            this.participants.delete(participant)
        }
    }

    setWorkspacePathProvider(provider: (() => string | undefined) | undefined): void {
        this.workspacePathProvider = provider
        for (const participant of this.participants) {
            participant.setWorkspacePathProvider(provider)
        }
    }

    async cleanupIdle(options?: Omit<CleanupIdleAcpProcessesOptions, "activePids">): Promise<CleanupIdleAcpProcessesResult> {
        const maxIdleMs = options?.maxIdleMs ?? DEFAULT_ACP_IDLE_CLEANUP_MS
        const nowMs = options?.nowMs ?? Date.now()
        const workspacePath = options?.workspacePath ? path.resolve(options.workspacePath) : undefined

        let removed = 0
        let terminated = 0
        const retainedPids = new Set<number>()

        for (const participant of this.participants) {
            if (options?.provider && participant.provider !== options.provider) {
                continue
            }
            const result = await participant.cleanupIdle({ workspacePath, maxIdleMs, nowMs })
            removed += result.removed
            terminated += result.terminated
            for (const pid of result.retainedPids) {
                retainedPids.add(pid)
            }
        }

        const registryResult = await this.registry.cleanupIdle({
            ...options,
            workspacePath,
            maxIdleMs,
            nowMs,
            activePids: retainedPids,
        })

        return {
            removed: removed + registryResult.removed,
            terminated: terminated + registryResult.terminated,
        }
    }

    startWorkspaceMaintenance(
        workspacePathProvider: () => string | undefined,
        options?: { readonly maxIdleMs?: number; readonly sweepIntervalMs?: number },
    ): AcpWorkspaceMaintenanceHandle {
        this.setWorkspacePathProvider(workspacePathProvider)
        const maxIdleMs = options?.maxIdleMs ?? DEFAULT_ACP_IDLE_CLEANUP_MS
        const sweepIntervalMs = options?.sweepIntervalMs ?? DEFAULT_WORKSPACE_SWEEP_INTERVAL_MS

        const runSweep = () => {
            const workspacePath = workspacePathProvider()?.trim() || undefined
            void this.cleanupIdle({ workspacePath, maxIdleMs }).catch(() => undefined)
        }

        runSweep()
        const timer = setInterval(runSweep, sweepIntervalMs)
        timer.unref?.()

        return {
            dispose: () => {
                clearInterval(timer)
                if (this.workspacePathProvider === workspacePathProvider) {
                    this.setWorkspacePathProvider(undefined)
                }
            },
        }
    }

    async disposeAll(): Promise<void> {
        for (const participant of [...this.participants]) {
            await participant.disposeAll().catch(() => undefined)
        }
    }
}

export const workspaceAcpProcessManager = new WorkspaceAcpProcessManager()

export async function cleanupIdleWorkspaceAcpProcesses(
    options?: Omit<CleanupIdleAcpProcessesOptions, "activePids">,
): Promise<CleanupIdleAcpProcessesResult> {
    return await workspaceAcpProcessManager.cleanupIdle(options)
}

export function startWorkspaceAcpProcessMaintenance(
    workspacePathProvider: () => string | undefined,
    options?: { readonly maxIdleMs?: number; readonly sweepIntervalMs?: number },
): AcpWorkspaceMaintenanceHandle {
    return workspaceAcpProcessManager.startWorkspaceMaintenance(workspacePathProvider, options)
}

export async function disposeAllWorkspaceAcpProcesses(): Promise<void> {
    await workspaceAcpProcessManager.disposeAll()
}
