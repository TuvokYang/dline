import path from "node:path"
import { IgnoreController } from "@core/ignore/IgnoreController"
import { isPathInsideRoot } from "@core/workspace/CanonicalPathBoundary"
import { samePath, statEntry } from "./FilesystemTree"
import type { FilesystemPermission } from "./types"

/** Scope-local permission snapshots. Neither nested rules nor links are traversed at admission time. */
export function filesystemAccess(roots: readonly string[]): FilesystemPermission {
    const rules = new Map<string, Promise<IgnoreController>>()
    const load = (base: string): Promise<IgnoreController> => {
        let snapshot = rules.get(base)
        if (!snapshot) {
            snapshot = IgnoreController.loadSnapshot(base)
            rules.set(base, snapshot)
        }
        return snapshot
    }
    return async (target, kind, access) => {
        for (const root of roots) {
            if (!isPathInsideRoot(target, root) || samePath(target, root)) continue
            const nested = path.relative(root, path.dirname(target)).split(path.sep).filter(Boolean)
            let base = root
            for (const name of [...nested, undefined]) {
                const snapshot = await load(base)
                const allowed =
                    kind === "directory"
                        ? snapshot.validateDirectoryAccess(target, access)
                        : snapshot.validateAccess(target, access)
                if (!allowed) return false
                if (name === undefined) break
                base = path.join(base, name)
                // A lexical alias stops here. The separately reviewed canonical path gets its own rules.
                if (!(await statEntry(base))?.isDirectory()) break
            }
        }
        return true
    }
}
