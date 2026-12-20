import type { BigIntStats } from "node:fs"
import * as fs from "node:fs/promises"
import path from "node:path"
import { isPathInsideRoot } from "@core/workspace/CanonicalPathBoundary"
import type { FilesystemAccess, FilesystemEntryKind, FilesystemPermission } from "./types"

export type EntryIdentity = Readonly<Pick<BigIntStats, "dev" | "ino" | "birthtimeNs" | "mtimeNs" | "ctimeNs">>

export interface FilesystemEntry {
    readonly path: string
    readonly kind: FilesystemEntryKind
    readonly identity: EntryIdentity
    readonly children: readonly FilesystemEntry[]
}

export interface EntryPath {
    readonly canonical: string
    readonly lexical: string
}

export function errnoCode(error: unknown): string {
    return (error as NodeJS.ErrnoException | undefined)?.code ?? "EIO"
}

export class FilesystemReviewError extends Error {
    constructor(
        readonly path: string,
        readonly code: "agentignore_denied" | "target_changed" | "type_mismatch" | "link_kind_unverified",
    ) {
        super(code)
    }
}

export async function statEntry(target: string): Promise<BigIntStats | undefined> {
    try {
        return await fs.lstat(target, { bigint: true })
    } catch (error) {
        if (errnoCode(error) !== "ENOENT") throw error
        return undefined
    }
}

export function entryKind(stats: BigIntStats): FilesystemEntryKind | undefined {
    if (stats.isSymbolicLink()) return "link"
    if (stats.isDirectory()) return "directory"
    if (stats.isFile()) return "file"
    return undefined
}

export function entryIdentity(stats: BigIntStats): EntryIdentity {
    const { dev, ino, birthtimeNs, mtimeNs, ctimeNs } = stats
    return Object.freeze({ dev, ino, birthtimeNs, mtimeNs, ctimeNs })
}

export function sameEntry(left: EntryIdentity, right: EntryIdentity): boolean {
    return left.dev === right.dev && left.ino === right.ino && left.birthtimeNs === right.birthtimeNs
}

export function sameVersion(left: EntryIdentity, right: EntryIdentity): boolean {
    return sameEntry(left, right) && left.mtimeNs === right.mtimeNs && left.ctimeNs === right.ctimeNs
}

export function samePath(left: string, right: string): boolean {
    return isPathInsideRoot(left, right) && isPathInsideRoot(right, left)
}

export async function checkParent(target: string): Promise<void> {
    const parent = path.dirname(target)
    if (!samePath(await fs.realpath(parent), parent)) throw new FilesystemReviewError(target, "target_changed")
}

export async function checkEntry(entry: FilesystemEntry, version = false): Promise<BigIntStats> {
    await checkParent(entry.path)
    const stats = await statEntry(entry.path)
    const matches = version ? sameVersion : sameEntry
    if (!stats || entryKind(stats) !== entry.kind || !matches(entry.identity, stats)) {
        throw new FilesystemReviewError(entry.path, "target_changed")
    }
    return stats
}

export async function checkTree(entry: FilesystemEntry, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    await checkEntry(entry, true)
    if (entry.kind !== "directory") return
    const names = (await fs.readdir(entry.path)).sort()
    if (
        names.length !== entry.children.length ||
        names.some((name, index) => name !== path.basename(entry.children[index].path))
    ) {
        throw new FilesystemReviewError(entry.path, "target_changed")
    }
    for (const child of entry.children) await checkTree(child, signal)
    // Re-check the directory after the walk in case its entries changed during review.
    await checkEntry(entry, true)
}

export async function checkPermission(
    allow: FilesystemPermission | undefined,
    entry: EntryPath,
    kind: FilesystemEntryKind,
    accesses: readonly FilesystemAccess[],
): Promise<void> {
    if (!allow) return
    const paths = samePath(entry.canonical, entry.lexical) ? [entry.canonical] : [entry.lexical, entry.canonical]
    for (const target of paths) {
        for (const access of accesses) {
            if (!(await allow(target, kind, access))) throw new FilesystemReviewError(target, "agentignore_denied")
        }
    }
}

function childPath(parent: EntryPath, name: string): EntryPath {
    return { canonical: path.join(parent.canonical, name), lexical: path.join(parent.lexical, name) }
}

export class FilesystemTreeReview {
    constructor(
        private readonly allow?: FilesystemPermission,
        private readonly signal?: AbortSignal,
    ) {}

    /** Read only the authorized directory entries; never traverse a symbolic link. */
    async read(
        target: EntryPath,
        stats: BigIntStats,
        accesses: readonly FilesystemAccess[],
        destination?: EntryPath,
    ): Promise<FilesystemEntry> {
        this.signal?.throwIfAborted()
        const kind = entryKind(stats)
        if (!kind) throw new FilesystemReviewError(target.canonical, "type_mismatch")
        await checkPermission(this.allow, target, kind, accesses)
        if (destination) await checkPermission(this.allow, destination, kind, ["write"])
        const entry = { path: target.canonical, kind, identity: entryIdentity(stats), children: [] as FilesystemEntry[] }
        if (kind === "directory") {
            await checkEntry(entry, true)
            for (const name of (await fs.readdir(entry.path)).sort()) {
                const child = childPath(target, name)
                // Check the containing directory immediately before the next entry lookup.
                await checkEntry(entry, true)
                const childStats = await statEntry(child.canonical)
                if (!childStats) throw new FilesystemReviewError(child.canonical, "target_changed")
                entry.children.push(await this.read(child, childStats, accesses, destination && childPath(destination, name)))
            }
            await checkEntry(entry, true)
        }
        Object.freeze(entry.children)
        return Object.freeze(entry)
    }
}
