import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

/** A readable lease file written by this lease is filled before the create call returns. */
const UNREADABLE_LEASE_GRACE_MS = 5_000

const DEFAULT_LEASE_TTL_MS = 30_000
const DEFAULT_WAIT_MS = 30_000
const DEFAULT_POLL_MS = 100

export type McpOAuthRefreshErrorReason = "lease_timeout" | "transient_refresh_failure"

/**
 * The authorization could not be refreshed right now, while the saved refresh token is still
 * usable. Callers must surface a retryable failure instead of asking the user to authorize again.
 */
export class McpOAuthRefreshError extends Error {
    constructor(
        message: string,
        readonly reason: McpOAuthRefreshErrorReason,
    ) {
        super(message)
        this.name = "McpOAuthRefreshError"
    }
}

export interface McpOAuthRefreshLeaseHandle {
    release(): Promise<void>
}

/** Serializes token refresh and authorization-code exchange for one MCP server across Dline windows. */
export interface McpOAuthRefreshLease {
    acquire(): Promise<McpOAuthRefreshLeaseHandle>
}

export interface FileMcpOAuthRefreshLeaseOptions {
    /** A live owner's lease is reclaimed after this long, covering a request that never returns. */
    ttlMs?: number
    /** How long an acquiring window waits for the current owner before reporting a retryable failure. */
    waitMs?: number
    pollMs?: number
}

interface StoredLease {
    leaseId: string
    pid: number
    createdAt: number
}

type LeaseState =
    | { readonly kind: "missing" }
    | { readonly kind: "active" }
    | { readonly kind: "stale"; readonly raw: string; readonly mtimeMs: number }

function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) return false
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException).code === "EPERM"
    }
}

function isStoredLease(value: unknown): value is StoredLease {
    if (!value || typeof value !== "object") return false
    const record = value as Partial<StoredLease>
    return typeof record.leaseId === "string" && typeof record.pid === "number" && typeof record.createdAt === "number"
}

function delay(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Lease file used to hold the server's refresh token in one window at a time.
 *
 * Acquisition waits for the current owner instead of failing immediately, because a concurrent
 * refresh is short and its result is the token this window needs. The owner is identified by a
 * random lease id; releasing only removes the file it still owns. A dead process or a lease older
 * than its TTL is reclaimed after re-reading the same snapshot, so two reclaimers do not remove a
 * lease another window just wrote.
 */
export class FileMcpOAuthRefreshLease implements McpOAuthRefreshLease {
    private readonly ttlMs: number
    private readonly waitMs: number
    private readonly pollMs: number

    constructor(
        private readonly leasePath: string,
        options: FileMcpOAuthRefreshLeaseOptions = {},
    ) {
        this.ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS
        this.waitMs = options.waitMs ?? DEFAULT_WAIT_MS
        this.pollMs = options.pollMs ?? DEFAULT_POLL_MS
    }

    async acquire(): Promise<McpOAuthRefreshLeaseHandle> {
        await fs.mkdir(path.dirname(this.leasePath), { recursive: true })
        const deadline = Date.now() + this.waitMs
        for (;;) {
            const stored: StoredLease = { leaseId: randomUUID(), pid: process.pid, createdAt: Date.now() }
            if (await this.tryCreate(stored)) {
                return { release: () => this.release(stored.leaseId) }
            }

            const state = await this.readState()
            if (state.kind === "missing") continue
            if (state.kind === "stale") {
                await this.takeOver(state)
                continue
            }
            if (Date.now() >= deadline) {
                throw new McpOAuthRefreshError(
                    "Timed out waiting for another Dline window to refresh the saved MCP OAuth token.",
                    "lease_timeout",
                )
            }
            await delay(Math.min(this.pollMs, Math.max(1, deadline - Date.now())))
        }
    }

    private async tryCreate(stored: StoredLease): Promise<boolean> {
        let handle: fs.FileHandle
        try {
            handle = await fs.open(this.leasePath, "wx", 0o600)
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "EEXIST") return false
            throw error
        }
        try {
            await handle.writeFile(JSON.stringify(stored), "utf8")
            return true
        } catch (error) {
            // Leaving the empty file behind would make the next owner wait out the grace window.
            await fs.unlink(this.leasePath).catch(() => undefined)
            throw error
        } finally {
            await handle.close().catch(() => undefined)
        }
    }

    private async readState(): Promise<LeaseState> {
        let mtimeMs: number
        try {
            mtimeMs = (await fs.stat(this.leasePath)).mtimeMs
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
            // An unreadable stat says nothing about the owner; keep treating the lease as held.
            return { kind: "active" }
        }

        let raw: string
        try {
            raw = await fs.readFile(this.leasePath, "utf8")
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" }
            return { kind: "active" }
        }

        let stored: StoredLease
        try {
            const value: unknown = JSON.parse(raw)
            if (!isStoredLease(value)) throw new Error("Lease payload is not a stored lease")
            stored = value
        } catch {
            return Date.now() - mtimeMs < UNREADABLE_LEASE_GRACE_MS ? { kind: "active" } : { kind: "stale", raw, mtimeMs }
        }

        if (!isProcessAlive(stored.pid) || Date.now() - stored.createdAt > this.ttlMs) {
            return { kind: "stale", raw, mtimeMs }
        }
        return { kind: "active" }
    }

    private async takeOver(judged: Extract<LeaseState, { kind: "stale" }>): Promise<void> {
        const current = await this.readState()
        if (current.kind !== "stale" || current.raw !== judged.raw || current.mtimeMs !== judged.mtimeMs) return
        await fs.unlink(this.leasePath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error
        })
    }

    private async release(leaseId: string): Promise<void> {
        try {
            const value: unknown = JSON.parse(await fs.readFile(this.leasePath, "utf8"))
            if (!isStoredLease(value) || value.leaseId !== leaseId) return
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return
            // An unreadable lease cannot be proven ours; leave it for TTL reclamation.
            return
        }
        await fs.unlink(this.leasePath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error
        })
    }
}
