import fs from "fs/promises"
import * as path from "path"
import { Logger } from "@/shared/services/Logger"

/** Time a shadow index lock is tolerated before cleanup and again before reuse. */
export const LOCK_RETRY_MS = 60_000
export const LOCK_POLL_MS = 3_000

const LOCK_ERROR_PREFIX = "Shadow index lock:"

type LockPhase = "waiting" | "verifying"

interface LockObservation {
    firstObservedAt: number
    removedAt?: number
}

const observations = new Map<string, LockObservation>()

export class ShadowIndexLockError extends Error {
    constructor(
        readonly lockPath: string,
        readonly phase: LockPhase,
        message: string,
    ) {
        super(message)
        this.name = "ShadowIndexLockError"
    }
}

/** Match the lock error even after a caller aggregates or wraps its message. */
export function isIndexLockError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error)
    return (
        message.includes(LOCK_ERROR_PREFIX) ||
        (/index\.lock/i.test(message) && /(EEXIST|file exists|unable to create)/i.test(message))
    )
}

function observationKey(lockPath: string): string {
    const resolved = path.resolve(lockPath)
    return process.platform === "win32" ? resolved.toLowerCase() : resolved
}

async function readLockMtime(lockPath: string): Promise<number | undefined> {
    try {
        return (await fs.stat(lockPath)).mtimeMs
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
        throw error
    }
}

function waitingMessage(lockPath: string): string {
    return (
        `Shadow index lock: ${lockPath} exists (EEXIST: file already exists). ` +
        `Returning immediately; polling every ${LOCK_POLL_MS / 1000}s, cleanup after ${LOCK_RETRY_MS / 1000}s.`
    )
}

function verifyingMessage(lockPath: string, seconds: number): string {
    return (
        `Shadow index lock: ${lockPath} was removed; ` +
        `confirming it stays absent for ${seconds}s more before reusing the shadow repository.`
    )
}

/**
 * Ensure the shared shadow index can be touched without waiting for a lock.
 *
 * One workspace has one extension host running multiple tasks. An index lock
 * left by an interrupted Git process therefore has no live owner once the
 * mutex is held. The first observation returns immediately, the lock is
 * deleted after 60s, and the repository is reused only after another 60s
 * confirms no new lock appeared.
 */
export async function assertIndexAvailable(shadowGitPath: string, taskId: string): Promise<void> {
    const lockPath = path.join(shadowGitPath, "index.lock")
    const key = observationKey(lockPath)
    const now = Date.now()
    const lockMtime = await readLockMtime(lockPath)
    const observed = observations.get(key)

    if (lockMtime === undefined) {
        if (!observed) return
        if (observed.removedAt !== undefined) {
            const elapsed = now - observed.removedAt
            if (elapsed < LOCK_RETRY_MS) {
                throw new ShadowIndexLockError(
                    lockPath,
                    "verifying",
                    verifyingMessage(lockPath, Math.ceil((LOCK_RETRY_MS - elapsed) / 1000)),
                )
            }
            Logger.info(
                `[Task ${taskId}] Shadow index lock stayed absent for ${LOCK_RETRY_MS / 1000}s; ` +
                    `reusing existing shadow git at ${shadowGitPath}`,
            )
        } else {
            Logger.info(`[Task ${taskId}] Shadow index lock is already gone; reusing existing shadow git at ${shadowGitPath}`)
        }
        observations.delete(key)
        return
    }

    if (!observed || observed.removedAt !== undefined) {
        if (observed) {
            Logger.info(`[Task ${taskId}] Shadow index lock reappeared during verification; restarting cleanup wait: ${lockPath}`)
        } else {
            Logger.info(
                `[Task ${taskId}] Shadow index lock detected: ${lockPath} ` +
                    `(age ${Math.round(Math.max(0, now - lockMtime))}ms). ` +
                    `Returning immediately; polling every ${LOCK_POLL_MS / 1000}s, cleanup after ${LOCK_RETRY_MS / 1000}s.`,
            )
        }
        observations.set(key, { firstObservedAt: now })
        throw new ShadowIndexLockError(lockPath, "waiting", waitingMessage(lockPath))
    }

    const elapsed = now - observed.firstObservedAt
    if (elapsed < LOCK_RETRY_MS) {
        throw new ShadowIndexLockError(lockPath, "waiting", waitingMessage(lockPath))
    }

    Logger.info(`[Task ${taskId}] Removing stale shadow index lock after ${Math.round(elapsed)}ms: ${lockPath}`)
    try {
        await fs.rm(lockPath, { force: true })
    } catch (error) {
        Logger.error(`[Task ${taskId}] Failed to remove shadow index lock: ${lockPath}`, error)
        throw new ShadowIndexLockError(lockPath, "waiting", waitingMessage(lockPath))
    }
    if ((await readLockMtime(lockPath)) !== undefined) {
        Logger.warn(`[Task ${taskId}] Shadow index lock still exists after removal; retrying cleanup later: ${lockPath}`)
        throw new ShadowIndexLockError(lockPath, "waiting", waitingMessage(lockPath))
    }

    observations.set(key, { firstObservedAt: observed.firstObservedAt, removedAt: Date.now() })
    Logger.info(
        `[Task ${taskId}] Stale shadow index lock removed; confirming every ${LOCK_POLL_MS / 1000}s ` +
            `for ${LOCK_RETRY_MS / 1000}s before reusing shadow git: ${lockPath}`,
    )
    throw new ShadowIndexLockError(lockPath, "verifying", verifyingMessage(lockPath, LOCK_RETRY_MS / 1000))
}

/** Owns the single scheduled retry for one task's shadow index lock recovery. */
export class LockRetryScheduler {
    private timer?: ReturnType<typeof setTimeout>

    schedule(taskId: string, delayMs: number, retry: () => boolean): void {
        if (this.timer) return
        const waitMs = Math.max(0, Math.ceil(delayMs))
        this.timer = setTimeout(() => {
            this.timer = undefined
            if (!retry()) {
                Logger.debug(`[Task ${taskId}] Scheduled checkpoint lock retry was not admitted`)
            }
        }, waitMs)
    }

    clear(): void {
        if (!this.timer) return
        clearTimeout(this.timer)
        this.timer = undefined
    }
}
