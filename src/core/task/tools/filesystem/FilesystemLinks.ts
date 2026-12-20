import fs from "node:fs/promises"
import path from "node:path"
import { isPathInsideRoot } from "@core/workspace/CanonicalPathBoundary"
import { checkEntry, type FilesystemEntry, FilesystemReviewError, statEntry } from "./FilesystemTree"
import type { FilesystemPermission } from "./types"

export interface LinkCopy {
    readonly text: string
    readonly type?: "dir" | "file"
}

/** Windows' public fs API does not return the reparse subtype. Never probe an unapproved referent. */
async function windowsLinkType(
    entry: FilesystemEntry,
    text: string,
    roots: readonly string[],
    allow?: FilesystemPermission,
): Promise<NonNullable<LinkCopy["type"]>> {
    const referent = path.resolve(path.dirname(entry.path), text)
    const root = roots.find((candidate) => isPathInsideRoot(referent, candidate))
    const refused = () => new FilesystemReviewError(entry.path, "link_kind_unverified")
    if (!root || !/^[A-Z]:\\/i.test(referent)) throw refused()
    let current = root
    let stats = await statEntry(current)
    if (!stats?.isDirectory()) throw refused()
    for (const name of path.relative(root, referent).split(path.sep).filter(Boolean)) {
        if (!stats.isDirectory() || name.includes(":")) throw refused()
        current = path.join(current, name)
        stats = await statEntry(current)
        if (!stats || stats.isSymbolicLink()) throw refused()
        if (allow && !(await allow(current, stats.isDirectory() ? "directory" : "file", "read"))) throw refused()
    }
    if (stats.isFile()) return "file"
    // libuv returns the same absolute text for a directory symlink and a junction.
    if (stats.isDirectory() && !path.isAbsolute(text)) return "dir"
    throw refused()
}

export async function reviewLinks(
    entry: FilesystemEntry,
    roots: readonly string[],
    allow?: FilesystemPermission,
    signal?: AbortSignal,
): Promise<ReadonlyMap<string, LinkCopy>> {
    const links = new Map<string, LinkCopy>()
    const visit = async (node: FilesystemEntry): Promise<void> => {
        signal?.throwIfAborted()
        if (node.kind === "link") {
            await checkEntry(node, true)
            const text = await fs.readlink(node.path)
            const type = process.platform === "win32" ? await windowsLinkType(node, text, roots, allow) : undefined
            links.set(node.path, { text, type })
        }
        for (const child of node.children) await visit(child)
    }
    await visit(entry)
    return links
}
