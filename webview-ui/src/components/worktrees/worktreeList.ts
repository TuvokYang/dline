import { WorktreeListRequest } from "@shared/proto/dline/worktree"
import { useCallback, useEffect, useRef, useState } from "react"
import { WorktreeServiceClient } from "@/services/grpc-client"

/** One repository worktree in the shape both the worktrees view and the worktree menu present. */
export interface WorktreeEntry {
    path: string
    branch: string
    commit: string
    isCurrent: boolean
    isBare: boolean
    isDetached: boolean
    isLocked: boolean
}

/** The repository facts the worktrees view reports with its list. */
export interface WorktreeListSnapshot {
    readonly worktrees: readonly WorktreeEntry[]
    readonly isGitRepo: boolean
    readonly isMultiRoot: boolean
    readonly isSubfolder: boolean
    readonly gitRootPath: string
}

/** One RPC answer: a list snapshot or the diagnostic the worktrees view reports. */
export interface WorktreeListResponse extends WorktreeListSnapshot {
    readonly error: string
}

/**
 * Read the worktrees of one workspace root, or of the active workspace when no root is named.
 *
 * This is the same RPC and source the worktrees view uses, so the menu and the view cannot
 * disagree about which worktrees exist.
 */
export async function fetchWorktrees(rootPath?: string): Promise<WorktreeListResponse> {
    const response = await WorktreeServiceClient.listWorktrees(WorktreeListRequest.create({ rootPath: rootPath ?? "" }))
    return {
        worktrees: response.worktrees.map(({ path, branch, commitHash, isCurrent, isBare, isDetached, isLocked }) => ({
            path,
            branch,
            commit: commitHash,
            isCurrent,
            isBare,
            isDetached,
            isLocked,
        })),
        isGitRepo: response.isGitRepo,
        isMultiRoot: response.isMultiRoot,
        isSubfolder: response.isSubfolder,
        gitRootPath: response.gitRootPath,
        error: response.error,
    }
}

const POLL_INTERVAL_MS = 3000

export interface WorktreeListOptions {
    /** Workspace root to inspect; omitted reads the active workspace with the worktrees view's rules. */
    readonly rootPath?: string
    /** Refreshes once and polls every 3 s while true; false keeps the last list without polling. */
    readonly active?: boolean
    /** False keeps the hook inert for a menu that does not list worktrees. */
    readonly enabled?: boolean
    /** Product copy used when a rejected request has no message of its own. */
    readonly loadFailedMessage?: string
}

export interface WorktreeListState {
    /** Loaded worktrees; undefined until the first answer for the selected root arrives. */
    readonly entries: readonly WorktreeEntry[] | undefined
    readonly isGitRepo: boolean
    readonly isMultiRoot: boolean
    readonly isSubfolder: boolean
    readonly gitRootPath: string
    /** True while the first answer for the selected root is still pending. */
    readonly loading: boolean
    /** Last failed refresh; the previous successful snapshot stays available while this is set. */
    readonly error?: string
    readonly refresh: () => Promise<void>
}

interface StoredState {
    readonly key: string
    readonly snapshot?: WorktreeListSnapshot
    readonly loading: boolean
    readonly error?: string
}

function initialState(key: string, enabled: boolean): StoredState {
    return { key, loading: enabled }
}

function responseSnapshot(response: WorktreeListResponse): WorktreeListSnapshot {
    return {
        worktrees: response.worktrees,
        isGitRepo: response.isGitRepo,
        isMultiRoot: response.isMultiRoot,
        isSubfolder: response.isSubfolder,
        gitRootPath: response.gitRootPath,
    }
}

function settled(previous: StoredState, key: string, response: WorktreeListResponse): StoredState {
    if (response.error) {
        // Keep the last successful list while reporting the failure. A first answer with an
        // error still publishes the response flags, so a folder that is not a repository
        // renders its own state instead of an empty list.
        const snapshot = previous.snapshot ?? responseSnapshot(response)
        if (previous.loading === false && previous.error === response.error) return previous
        return { key, snapshot, loading: false, error: response.error }
    }
    const snapshot = responseSnapshot(response)
    if (previous.snapshot && JSON.stringify(previous.snapshot) === JSON.stringify(snapshot)) {
        if (previous.loading === false && previous.error === undefined) return previous
        const { error: _error, ...rest } = previous
        return { ...rest, loading: false }
    }
    return { key, snapshot, loading: false }
}

/**
 * Loads and refreshes the worktree list through the shared RPC.
 *
 * A request already in flight is reused instead of discarded, so opening the menu while
 * the prefetch is running does not start a second Git query. Polling runs only while
 * `active` is true, and identical answers keep the previous state reference.
 */
export function useWorktreeList(options: WorktreeListOptions = {}): WorktreeListState {
    const { rootPath, active = false, enabled = true, loadFailedMessage } = options
    const key = rootPath ?? ""
    const [state, setState] = useState<StoredState>(() => initialState(key, enabled))
    const keyRef = useRef(key)
    const failedRef = useRef(loadFailedMessage)
    const mounted = useRef(false)
    const flight = useRef<{ readonly key: string; promise: Promise<void> } | null>(null)

    keyRef.current = key
    failedRef.current = loadFailedMessage
    // A new root starts from its own state instead of showing the previous repository's list.
    const current = state.key === key ? state : initialState(key, enabled)

    useEffect(() => {
        mounted.current = true
        return () => {
            mounted.current = false
        }
    }, [])

    useEffect(() => {
        if (state.key === key) return
        setState(initialState(key, enabled))
    }, [key, state.key, enabled])

    const refresh = useCallback((): Promise<void> => {
        if (!enabled) return Promise.resolve()
        const requestedKey = key
        const pending = flight.current
        if (pending && pending.key === requestedKey) return pending.promise
        const request: { readonly key: string; promise: Promise<void> } = { key: requestedKey, promise: Promise.resolve() }
        flight.current = request
        request.promise = (async () => {
            try {
                const response = await fetchWorktrees(requestedKey || undefined)
                if (!mounted.current || keyRef.current !== requestedKey) return
                setState((previous) => (previous.key === requestedKey ? settled(previous, requestedKey, response) : previous))
            } catch (error) {
                if (!mounted.current || keyRef.current !== requestedKey) return
                const message = error instanceof Error && error.message ? error.message : (failedRef.current ?? "")
                setState((previous) => {
                    if (previous.key !== requestedKey) return previous
                    if (previous.loading === false && previous.error === message) return previous
                    return { ...previous, loading: false, error: message }
                })
            } finally {
                if (flight.current === request) flight.current = null
            }
        })()
        return request.promise
    }, [enabled, key])

    // Prefetch once on mount and whenever the inspected root changes.
    useEffect(() => {
        if (!enabled) return
        void refresh()
    }, [enabled, refresh])

    // Poll only while the view or menu that shows the list is open.
    useEffect(() => {
        if (!enabled || !active) return
        void refresh()
        const interval = setInterval(() => {
            void refresh()
        }, POLL_INTERVAL_MS)
        return () => clearInterval(interval)
    }, [enabled, active, refresh])

    const snapshot = current.snapshot
    return {
        entries: snapshot?.worktrees,
        isGitRepo: snapshot?.isGitRepo ?? true,
        isMultiRoot: snapshot?.isMultiRoot ?? false,
        isSubfolder: snapshot?.isSubfolder ?? false,
        gitRootPath: snapshot?.gitRootPath ?? "",
        loading: current.loading,
        ...(current.error !== undefined ? { error: current.error } : {}),
        refresh,
    }
}
