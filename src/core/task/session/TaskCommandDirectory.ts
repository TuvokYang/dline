import type { CommandLocation, WorktreeLocation } from "@shared/multi-root/types"
import { listWorktrees } from "@utils/git-worktree"
import { arePathsEqual } from "@utils/path"

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value)
}

/** Serialize the chosen workspace root and worktree for task-level persistence. */
export function encodeCommandLocation(location: CommandLocation): string {
    return JSON.stringify(location)
}

/**
 * Read one persisted CommandLocation. A malformed value is treated as absence so a
 * damaged task setting falls back to the workspace root instead of moving commands.
 */
export function decodeCommandLocation(raw: string | undefined): CommandLocation | undefined {
    if (!raw) return undefined
    let parsed: unknown
    try {
        parsed = JSON.parse(raw)
    } catch {
        return undefined
    }
    if (!isRecord(parsed)) return undefined
    const rootPath = parsed.rootPath
    if (typeof rootPath !== "string" || rootPath.length === 0) return undefined
    const rawWorktree = parsed.worktree
    if (rawWorktree === undefined) return { rootPath }
    if (!isRecord(rawWorktree)) return undefined
    const path = rawWorktree.path
    if (typeof path !== "string" || path.length === 0) return undefined
    const branch = rawWorktree.branch
    if (branch !== undefined && typeof branch !== "string") return undefined
    const commit = rawWorktree.commit
    if (commit !== undefined && typeof commit !== "string") return undefined
    const worktree: WorktreeLocation = {
        path,
        ...(branch !== undefined ? { branch } : {}),
        ...(commit !== undefined ? { commit } : {}),
    }
    return { rootPath, worktree }
}

/**
 * Read a task's saved directory choice and keep only the parts the current workspace still
 * publishes: an unknown root is ignored, and a removed worktree falls back to its root.
 */
export async function restoreCommandLocation(
    raw: string | undefined,
    roots: readonly string[] | undefined,
    fallbackRoot: string,
): Promise<CommandLocation | undefined> {
    const location = decodeCommandLocation(raw)
    if (!location) return undefined
    const matched = roots?.find((root) => arePathsEqual(root, location.rootPath))
    const rootPath = matched ?? (roots === undefined && arePathsEqual(fallbackRoot, location.rootPath) ? fallbackRoot : undefined)
    if (!rootPath) return undefined
    if (!location.worktree) return { rootPath }
    const savedWorktree = location.worktree.path
    const listed = await listWorktrees(rootPath).catch(() => undefined)
    if (!listed || listed.error || !listed.isGitRepo) return { rootPath }
    const worktree = listed.worktrees.find((tree) => !tree.isBare && arePathsEqual(tree.path, savedWorktree))
    if (!worktree) return { rootPath }
    return { rootPath, worktree: { path: worktree.path, branch: worktree.branch, commit: worktree.commitHash } }
}

export interface TaskCommandDirectoryOptions {
    /** A persisted selection already validated against the current workspace by its opener. */
    readonly restored?: CommandLocation
    /** Persist one committed selection so a reopened task keeps the same directory. */
    readonly persist?: (location: CommandLocation) => void
}

/** A preference of one live opening, never a change to the task's workspace roots. */
export class TaskCommandDirectory {
    private selected?: CommandLocation
    private context?: Readonly<CommandLocation>
    private generation = 0

    constructor(
        readonly initial: string,
        private readonly options: TaskCommandDirectoryOptions = {},
    ) {
        if (options.restored) {
            this.selected = options.restored
            this.context = options.restored
        }
    }

    get location(): Readonly<CommandLocation> {
        return this.selected ?? { rootPath: this.initial }
    }

    get contextLocation(): Readonly<CommandLocation> {
        return this.context ?? { rootPath: this.initial }
    }

    refreshContext() {
        this.context = this.location
    }

    get override(): string | undefined {
        return this.selected?.worktree?.path ?? this.selected?.rootPath
    }

    get path(): string {
        return this.override ?? this.initial
    }

    /** A slow Git lookup must not replace a newer choice, even if that choice was rejected. */
    beginSelection() {
        const generation = ++this.generation
        return (location: CommandLocation) => {
            if (generation !== this.generation) return false
            this.selected = location
            this.options.persist?.(location)
            return true
        }
    }

    disableWorktrees() {
        if (!this.selected?.worktree) return
        // Hiding worktrees only suspends the live choice; the persisted selection stays so
        // re-enabling the feature and reopening the task can restore it.
        this.selected = { rootPath: this.selected.rootPath }
    }
}
