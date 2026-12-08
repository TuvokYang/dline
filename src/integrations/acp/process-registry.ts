import fs from "node:fs/promises"
import path from "node:path"
import { getDlineHomePath } from "@core/storage/documents-path"
import { writeJsonAtomic } from "@shared/storage/atomic-file"
import { isProcessAlive, matchesExpectedProcess, terminateProcessTreeByPid } from "./process-utils"

/** Minimum continuous idle duration before workspace maintenance cleans up an ACP child process. */
export const DEFAULT_ACP_IDLE_CLEANUP_MS = 24 * 60 * 60 * 1000

const RECORD_FILE_PATTERN = /^(\d+)\.json$/

export type AcpProcessActivityState = "busy" | "idle"

export interface PersistedAcpProcessRecord {
    readonly version: 1
    readonly provider: string
    readonly pid: number
    readonly ownerPid: number
    readonly workspacePath?: string
    readonly cwd: string
    readonly binaryPath: string
    readonly commandHint?: string
    readonly state: AcpProcessActivityState
    readonly startedAtMs: number
    readonly lastActiveAtMs: number
    /** Timestamp when the process entered the idle state; null while actively running. */
    readonly idleSinceMs: number | null
}

export interface CleanupIdleAcpProcessesOptions {
    readonly workspacePath?: string
    readonly provider?: string
    readonly maxIdleMs?: number
    readonly nowMs?: number
    readonly activePids?: ReadonlySet<number>
    readonly isAlive?: (pid: number) => boolean
    readonly verifyProcess?: (pid: number, binaryPath: string, commandHint?: string) => Promise<boolean>
    readonly terminatePid?: (pid: number) => Promise<void>
}

export interface CleanupIdleAcpProcessesResult {
    readonly removed: number
    readonly terminated: number
}

function normalizeComparablePath(targetPath: string): string {
    const resolved = path.resolve(targetPath)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

export function isSameOrNestedPath(candidatePath: string, rootDir: string): boolean {
    const normalizedCandidate = normalizeComparablePath(candidatePath)
    const normalizedRoot = normalizeComparablePath(rootDir)
    const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
    return normalizedCandidate === normalizedRoot || normalizedCandidate.startsWith(prefix)
}

export function matchesWorkspaceScope(
    record: Pick<PersistedAcpProcessRecord, "workspacePath" | "cwd">,
    workspacePath: string | undefined,
): boolean {
    if (!workspacePath || !record.workspacePath) {
        return true
    }
    return (
        normalizeComparablePath(record.workspacePath) === normalizeComparablePath(workspacePath) ||
        isSameOrNestedPath(record.cwd, workspacePath)
    )
}

function parseRecord(raw: unknown): PersistedAcpProcessRecord | undefined {
    if (!raw || typeof raw !== "object") {
        return undefined
    }
    const record = raw as Record<string, unknown>
    if (
        record.version !== 1 ||
        typeof record.provider !== "string" ||
        record.provider.trim().length === 0 ||
        typeof record.pid !== "number" ||
        !Number.isInteger(record.pid) ||
        record.pid <= 0 ||
        typeof record.ownerPid !== "number" ||
        !Number.isInteger(record.ownerPid) ||
        record.ownerPid <= 0 ||
        typeof record.cwd !== "string" ||
        typeof record.binaryPath !== "string" ||
        (record.state !== "busy" && record.state !== "idle") ||
        typeof record.startedAtMs !== "number" ||
        !Number.isFinite(record.startedAtMs) ||
        typeof record.lastActiveAtMs !== "number" ||
        !Number.isFinite(record.lastActiveAtMs)
    ) {
        return undefined
    }
    if (record.workspacePath !== undefined && typeof record.workspacePath !== "string") {
        return undefined
    }
    if (record.commandHint !== undefined && typeof record.commandHint !== "string") {
        return undefined
    }
    if (record.idleSinceMs !== null && (typeof record.idleSinceMs !== "number" || !Number.isFinite(record.idleSinceMs))) {
        return undefined
    }
    return {
        version: 1,
        provider: record.provider,
        pid: record.pid,
        ownerPid: record.ownerPid,
        workspacePath: record.workspacePath,
        cwd: record.cwd,
        binaryPath: record.binaryPath,
        commandHint: record.commandHint,
        state: record.state,
        startedAtMs: record.startedAtMs,
        lastActiveAtMs: record.lastActiveAtMs,
        idleSinceMs: record.idleSinceMs,
    }
}

export function getDefaultAcpProcessRegistryDir(): string {
    return path.join(getDlineHomePath(), "providers", "acp-processes")
}

/**
 * Provider-agnostic persisted registry for ACP child process IDs.
 *
 * Each live child process is stored as an atomic `<pid>.json` record so
 * concurrent VS Code windows never contend on a shared file and workspace
 * maintenance can safely clean up processes that have remained idle for >= 24h
 * without ever terminating actively running processes.
 */
export class AcpProcessRegistry {
    constructor(private readonly registryDirProvider: () => string = getDefaultAcpProcessRegistryDir) {}

    private get dir(): string {
        return this.registryDirProvider()
    }

    private recordFilePath(pid: number): string {
        return path.join(this.dir, `${pid}.json`)
    }

    /**
     * Tail of the mutation chain for one PID record.
     *
     * Activity transitions arrive as fire-and-forget calls, and each one reads the current record
     * before rewriting it. Two overlapping transitions could therefore install the earlier state
     * last, so a released process could be persisted as busy with no idle timestamp. Chaining the
     * mutations per PID keeps the last issued transition authoritative.
     */
    private readonly pendingMutations = new Map<number, Promise<void>>()

    private mutateRecord(pid: number, operation: () => Promise<void>): Promise<void> {
        const previous = this.pendingMutations.get(pid) ?? Promise.resolve()
        const next = previous.then(operation, operation)
        const tracked = next.catch(() => undefined)
        this.pendingMutations.set(pid, tracked)
        void tracked.then(() => {
            if (this.pendingMutations.get(pid) === tracked) {
                this.pendingMutations.delete(pid)
            }
        })
        return next
    }

    private async awaitPendingMutation(pid: number): Promise<void> {
        const pending = this.pendingMutations.get(pid)
        if (pending) {
            await pending
        }
    }

    async record(entry: Omit<PersistedAcpProcessRecord, "version">): Promise<void> {
        if (!Number.isInteger(entry.pid) || entry.pid <= 0) {
            return
        }
        await this.mutateRecord(entry.pid, async () => {
            const dir = this.dir
            await fs.mkdir(dir, { recursive: true })
            const payload: PersistedAcpProcessRecord = {
                version: 1,
                ...entry,
            }
            await writeJsonAtomic(this.recordFilePath(entry.pid), payload)
        })
    }

    async markBusy(pid: number, nowMs = Date.now()): Promise<void> {
        await this.updateActivity(pid, "busy", nowMs, null)
    }

    async markIdle(pid: number, nowMs = Date.now()): Promise<void> {
        await this.updateActivity(pid, "idle", nowMs, nowMs)
    }

    private async updateActivity(
        pid: number,
        state: AcpProcessActivityState,
        lastActiveAtMs: number,
        idleSinceMs: number | null,
    ): Promise<void> {
        if (!Number.isInteger(pid) || pid <= 0) {
            return
        }
        await this.mutateRecord(pid, async () => {
            const filePath = this.recordFilePath(pid)
            let existing: PersistedAcpProcessRecord | undefined
            try {
                const content = await fs.readFile(filePath, "utf8")
                existing = parseRecord(JSON.parse(content))
            } catch {
                return
            }
            if (!existing) {
                return
            }
            await writeJsonAtomic(filePath, {
                ...existing,
                state,
                lastActiveAtMs,
                idleSinceMs,
            })
        })
    }

    async remove(pid: number): Promise<void> {
        if (!Number.isInteger(pid) || pid <= 0) {
            return
        }
        await this.mutateRecord(pid, async () => {
            await fs.rm(this.recordFilePath(pid), { force: true }).catch(() => undefined)
        })
    }

    async list(options?: { readonly provider?: string; readonly workspacePath?: string }): Promise<PersistedAcpProcessRecord[]> {
        let entries: string[]
        try {
            entries = await fs.readdir(this.dir)
        } catch {
            return []
        }
        const records: PersistedAcpProcessRecord[] = []
        for (const name of entries) {
            if (!RECORD_FILE_PATTERN.test(name)) {
                continue
            }
            await this.awaitPendingMutation(Number.parseInt(name, 10))
            try {
                const content = await fs.readFile(path.join(this.dir, name), "utf8")
                const parsed = parseRecord(JSON.parse(content))
                if (!parsed) continue
                if (options?.provider && parsed.provider !== options.provider) continue
                if (!matchesWorkspaceScope(parsed, options?.workspacePath)) continue
                records.push(parsed)
            } catch {
                // Skip concurrent removals or corrupt entries; cleanupIdle prunes them.
            }
        }
        return records
    }

    async cleanupIdle(options?: CleanupIdleAcpProcessesOptions): Promise<CleanupIdleAcpProcessesResult> {
        const maxIdleMs = options?.maxIdleMs ?? DEFAULT_ACP_IDLE_CLEANUP_MS
        const nowMs = options?.nowMs ?? Date.now()
        const isAlive = options?.isAlive ?? isProcessAlive
        const verifyProcess = options?.verifyProcess ?? matchesExpectedProcess
        const terminatePid = options?.terminatePid ?? terminateProcessTreeByPid

        let entries: string[]
        try {
            entries = await fs.readdir(this.dir)
        } catch {
            return { removed: 0, terminated: 0 }
        }

        let removed = 0
        let terminated = 0

        for (const name of entries) {
            if (!RECORD_FILE_PATTERN.test(name)) {
                continue
            }
            await this.awaitPendingMutation(Number.parseInt(name, 10))
            const filePath = path.join(this.dir, name)
            let record: PersistedAcpProcessRecord | undefined
            try {
                const content = await fs.readFile(filePath, "utf8")
                record = parseRecord(JSON.parse(content))
            } catch (error) {
                if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
                    continue
                }
            }

            if (!record) {
                await fs.rm(filePath, { force: true }).catch(() => undefined)
                removed += 1
                continue
            }

            if (options?.provider && record.provider !== options.provider) {
                continue
            }

            if (!matchesWorkspaceScope(record, options?.workspacePath)) {
                continue
            }

            if (options?.activePids?.has(record.pid)) {
                continue
            }

            if (record.pid === process.pid || !isAlive(record.pid)) {
                await fs.rm(filePath, { force: true }).catch(() => undefined)
                removed += 1
                continue
            }

            // Never terminate a process that is actively running under a live host window.
            if (record.state === "busy") {
                if (isAlive(record.ownerPid)) {
                    continue
                }
                if (nowMs - record.lastActiveAtMs < maxIdleMs) {
                    continue
                }
            } else {
                const idleSinceMs = record.idleSinceMs ?? record.lastActiveAtMs
                if (nowMs - idleSinceMs < maxIdleMs) {
                    continue
                }
            }

            const matches = await verifyProcess(record.pid, record.binaryPath, record.commandHint).catch(() => false)
            if (matches) {
                await terminatePid(record.pid).catch(() => undefined)
                terminated += 1
            }
            await fs.rm(filePath, { force: true }).catch(() => undefined)
            removed += 1
        }

        return { removed, terminated }
    }
}
