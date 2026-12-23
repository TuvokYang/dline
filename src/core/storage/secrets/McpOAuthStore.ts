/**
 * McpOAuthStore — persistent storage for MCP OAuth tokens.
 *
 * Backed by data/secrets/mcp_oauth.json (0o600 permissions).
 * Each entry is keyed by MCP server hash.
 */
import fs from "node:fs"
import path from "node:path"
import { ClineFileStorage } from "@shared/storage/ClineFileStorage"
import { FileLock } from "../backend/jsonl/FileLock"
import { getDlineDataDir } from "../disk"

const MCP_OAUTH_FILE = "mcp_oauth.json"
/** Writes are short; this bound only waits out another window's read-modify-write. */
const STORE_LOCK_ATTEMPTS = 50

export interface McpOAuthServerData {
    client_info?: Record<string, unknown>
    redirect_url_at_registration?: string
    tokens?: Record<string, unknown>
    tokens_saved_at?: number
    oauth_state?: string
    oauth_state_timestamp?: number
    pending_auth_url?: string
    code_verifier?: string
    reauthorization_required?: boolean
}

let _store: ClineFileStorage<McpOAuthServerData> | null = null
let _writeLock: FileLock | null = null
let _protectedPath: string | null = null
let _writeQueue: Promise<void> = Promise.resolve()

function storeDirectory(): string {
    return path.join(getDlineDataDir(), "secrets")
}

function getStore(): ClineFileStorage<McpOAuthServerData> {
    if (!_store) {
        _store = new ClineFileStorage<McpOAuthServerData>(path.join(storeDirectory(), MCP_OAUTH_FILE), "McpOAuthStore", {
            fileMode: 0o600,
        })
    }
    return _store
}

function getWriteLock(): { lock: FileLock; protectedPath: string } {
    if (!_writeLock || !_protectedPath) {
        _protectedPath = path.join(storeDirectory(), MCP_OAUTH_FILE)
        _writeLock = new FileLock({ maxAcquireAttempts: STORE_LOCK_ATTEMPTS })
    }
    return { lock: _writeLock, protectedPath: _protectedPath }
}

/**
 * Runs one write against the latest persisted file while holding the cross-process lock.
 *
 * The in-process queue keeps callers in this window from polling the lock file against
 * themselves; the file lock keeps other windows from overwriting the whole server record
 * with a snapshot read before this write.
 */
async function withLockedStore<T>(work: (store: ClineFileStorage<McpOAuthServerData>) => T): Promise<T> {
    const previous = _writeQueue
    let releaseQueue!: () => void
    _writeQueue = new Promise<void>((resolve) => {
        releaseQueue = resolve
    })
    await previous
    try {
        const { lock, protectedPath } = getWriteLock()
        fs.mkdirSync(path.dirname(protectedPath), { recursive: true })
        return await lock.withLock(protectedPath, async () => {
            const store = getStore()
            store.reload()
            return work(store)
        })
    } finally {
        releaseQueue()
    }
}

/**
 * The latest persisted data for one server.
 *
 * Every Dline window shares this file, and another window may have registered a client or rotated
 * tokens since this process last wrote it, so the file is read again on every call.
 */
export function getMcpOAuthServer(serverHash: string): McpOAuthServerData | undefined {
    const store = getStore()
    store.reload()
    return store.get(serverHash)
}

/**
 * Applies a change to one server's data on top of its latest persisted copy, so fields another
 * window wrote meanwhile survive. Returning undefined removes the server's data.
 */
export async function updateMcpOAuthServer(
    serverHash: string,
    change: (current: McpOAuthServerData) => McpOAuthServerData | undefined,
): Promise<void> {
    await withLockedStore((store) => {
        const next = change({ ...(store.get(serverHash) ?? {}) })
        if (next === undefined) {
            store.delete(serverHash)
        } else {
            store.set(serverHash, next)
        }
    })
}

export async function deleteMcpOAuthServer(serverHash: string): Promise<void> {
    await withLockedStore((store) => {
        store.delete(serverHash)
    })
}

export function resetMcpOAuthStore(): void {
    _store = null
    _writeLock = null
    _protectedPath = null
}
