import { createHash } from "node:crypto"
import fs, { type FileHandle } from "node:fs/promises"
import path from "node:path"
import { type LinkCopy, reviewLinks } from "./FilesystemLinks"
import { FilesystemOperationPlanner } from "./FilesystemOperationPlanner"
import {
    checkEntry,
    checkParent,
    checkTree,
    type EntryIdentity,
    entryIdentity,
    entryKind,
    errnoCode,
    type FilesystemEntry,
    FilesystemReviewError,
    sameEntry,
    samePath,
    sameVersion,
    statEntry,
} from "./FilesystemTree"
import type {
    FilesystemChange,
    FilesystemEntryKind,
    FilesystemFailure,
    FilesystemOperationPlan,
    FilesystemOperationResult,
    FilesystemPermission,
    FilesystemPhase,
} from "./types"

type CopyContents = (source: FileHandle, target: FileHandle, signal?: AbortSignal) => Promise<void>
type Operations = Pick<typeof fs, "rename" | "unlink"> & {
    copyContents: CopyContents
    moveToTrash?: (path: string, recursive: boolean) => Promise<void>
}

function codedError(code: string): Error {
    return Object.assign(new Error(code), { code })
}

function sameTree(left: FilesystemEntry | undefined, right: FilesystemEntry | undefined): boolean {
    if (!left || !right) return left === right
    return (
        samePath(left.path, right.path) &&
        left.kind === right.kind &&
        sameVersion(left.identity, right.identity) &&
        left.children.length === right.children.length &&
        left.children.every((child, index) => sameTree(child, right.children[index]))
    )
}

async function openFile(entry: FilesystemEntry, write = false): Promise<FileHandle> {
    await checkEntry(entry, true)
    const handle = await fs.open(entry.path, write ? "r+" : "r")
    try {
        const stats = await handle.stat({ bigint: true })
        if (!stats.isFile() || !sameVersion(entry.identity, stats) || (write && stats.nlink !== 1n)) {
            throw new FilesystemReviewError(entry.path, "target_changed")
        }
        return handle
    } catch (error) {
        await handle.close()
        throw error
    }
}

const FILE_CHUNK_SIZE = 64 * 1024

async function* readChunks(source: FileHandle, signal?: AbortSignal): AsyncGenerator<Buffer> {
    const buffer = Buffer.alloc(FILE_CHUNK_SIZE)
    for (;;) {
        signal?.throwIfAborted()
        const { bytesRead } = await source.read(buffer, 0, buffer.length, null)
        if (!bytesRead) return
        yield buffer.subarray(0, bytesRead)
    }
}

async function copyContents(source: FileHandle, target: FileHandle, signal?: AbortSignal): Promise<void> {
    for await (const chunk of readChunks(source, signal)) {
        let offset = 0
        while (offset < chunk.length) {
            signal?.throwIfAborted()
            const { bytesWritten } = await target.write(chunk, offset, chunk.length - offset, null)
            if (!bytesWritten) throw codedError("EIO")
            offset += bytesWritten
        }
    }
}

async function fileHash(entry: FilesystemEntry, signal?: AbortSignal): Promise<string> {
    const handle = await openFile(entry)
    try {
        const hash = createHash("sha256")
        for await (const chunk of readChunks(handle, signal)) hash.update(chunk)
        return hash.digest("hex")
    } finally {
        await handle.close()
    }
}

class OperationRun {
    readonly changes: FilesystemChange[] = []
    readonly failed: FilesystemFailure[] = []
    readonly notExecuted: string[] = []
    private readonly copied = new Map<string, EntryIdentity>()
    private phase: FilesystemPhase = "create"
    private target = ""

    constructor(
        private readonly io: Operations,
        private readonly roots: readonly string[],
        private readonly signal?: AbortSignal,
        private readonly allow?: FilesystemPermission,
    ) {}

    private step(phase: FilesystemPhase, target: string): void {
        this.phase = phase
        this.target = target
        this.signal?.throwIfAborted()
    }

    private change(path: string, kind: FilesystemEntryKind, effect: FilesystemChange["effect"]): void {
        this.changes.push({ path, kind, effect })
    }

    private async create(target: string, kind: "file" | "directory", existing?: FilesystemEntry): Promise<void> {
        this.step("create", target)
        await checkParent(target)
        if (existing) {
            const handle = await openFile(existing, true)
            try {
                await handle.truncate(0)
                this.change(target, kind, "modified")
            } finally {
                await handle.close()
            }
            return
        }
        if (kind === "directory") await fs.mkdir(target)
        else await fs.writeFile(target, "", { flag: "wx" })
        this.change(target, kind, "created")
    }

    private async forChildren(
        entry: FilesystemEntry,
        root: string,
        visit: (child: FilesystemEntry, mappedPath: string) => Promise<void>,
    ): Promise<void> {
        for (const [index, child] of entry.children.entries()) {
            try {
                await visit(child, path.join(root, path.basename(child.path)))
            } catch (error) {
                this.notExecuted.push(...entry.children.slice(index + 1).map((next) => path.join(root, path.basename(next.path))))
                throw error
            }
        }
    }

    private recordRemoval(entry: FilesystemEntry): void {
        for (const child of entry.children) this.recordRemoval(child)
        this.change(entry.path, entry.kind, "removed")
    }

    private async recycle(entry: FilesystemEntry, recursive: boolean): Promise<FilesystemOperationResult> {
        this.step("delete", entry.path)
        const failure = { status: "error", path: entry.path, code: "delete_failed" } as const
        if (!this.io.moveToTrash) return failure
        await checkTree(entry, this.signal)
        this.signal?.throwIfAborted()
        // Submit the reviewed root once. After dispatch, wait for the actual outcome even on cancellation.
        try {
            await this.io.moveToTrash(entry.path, recursive)
            if (await statEntry(entry.path)) return failure
        } catch {
            return failure
        }
        this.recordRemoval(entry)
        return { status: "completed", changes: this.changes }
    }

    /** Only for replacing an approved destination or retiring a verified cross-volume source. */
    private async remove(entry: FilesystemEntry, phase: "delete" | "remove_source"): Promise<void> {
        this.step(phase, entry.path)
        await checkEntry(entry, true)
        if (entry.kind === "directory") {
            try {
                await this.forChildren(entry, entry.path, (child) => this.remove(child, phase))
            } catch (error) {
                this.notExecuted.push(entry.path)
                throw error
            }
            this.step(phase, entry.path)
            await checkEntry(entry)
            await fs.rmdir(entry.path)
        } else {
            await this.io.unlink(entry.path)
        }
        this.change(entry.path, entry.kind, "removed")
    }

    private async copyFile(entry: FilesystemEntry, target: string, mode: number): Promise<void> {
        const source = await openFile(entry)
        try {
            await checkParent(target)
            const dest = await fs.open(target, "wx", mode)
            this.change(target, entry.kind, "created")
            try {
                this.copied.set(target, entryIdentity(await dest.stat({ bigint: true })))
                await this.io.copyContents(source, dest, this.signal)
            } finally {
                await dest.close()
            }
        } finally {
            await source.close()
        }
    }

    private async copy(entry: FilesystemEntry, target: string, links: ReadonlyMap<string, LinkCopy>): Promise<void> {
        this.step("copy", target)
        const stats = await checkEntry(entry, true)
        await checkParent(target)
        if (entry.kind === "file") {
            await this.copyFile(entry, target, Number(stats.mode & 0o777n))
            return
        }
        if (entry.kind === "directory") await fs.mkdir(target)
        else {
            const link = links.get(entry.path)
            if (!link) throw codedError("link_kind_unverified")
            await fs.symlink(link.text, target, link.type)
        }
        this.change(target, entry.kind, "created")
        await checkParent(target)
        const created = await statEntry(target)
        if (!created || entryKind(created) !== entry.kind) throw codedError("target_changed")
        this.copied.set(target, entryIdentity(created))
        if (entry.kind === "directory") {
            await this.forChildren(entry, target, (child, mappedPath) => this.copy(child, mappedPath, links))
        }
    }

    private async verify(entry: FilesystemEntry, target: string): Promise<FilesystemEntry> {
        this.step("verify", target)
        await checkEntry(entry, true)
        await checkParent(target)
        const stats = await statEntry(target)
        const created = this.copied.get(target)
        if (!created || !stats || entryKind(stats) !== entry.kind || !sameEntry(created, stats)) {
            throw codedError("verification_failed")
        }
        const dest = { path: target, kind: entry.kind, identity: entryIdentity(stats), children: [] as FilesystemEntry[] }
        if (entry.kind === "link") {
            if ((await fs.readlink(entry.path)) !== (await fs.readlink(target))) throw codedError("verification_failed")
        } else if (entry.kind === "directory") {
            const names = (await fs.readdir(target)).sort()
            if (
                names.length !== entry.children.length ||
                names.some((name, index) => name !== path.basename(entry.children[index].path))
            ) {
                throw codedError("verification_failed")
            }
            for (const child of entry.children)
                dest.children.push(await this.verify(child, path.join(target, path.basename(child.path))))
        } else if ((await fileHash(entry, this.signal)) !== (await fileHash(dest, this.signal))) {
            throw codedError("verification_failed")
        }
        return dest
    }

    private async cleanupCopy(from: number): Promise<void> {
        for (const entry of this.changes.slice(from).reverse()) {
            try {
                await checkParent(entry.path)
                const expected = this.copied.get(entry.path)
                const stats = await statEntry(entry.path)
                if (!stats || !expected || entryKind(stats) !== entry.kind || !sameEntry(expected, stats)) {
                    throw codedError("target_changed")
                }
                if (entry.kind === "directory") await fs.rmdir(entry.path)
                else await this.io.unlink(entry.path)
                this.change(entry.path, entry.kind, "removed")
            } catch (error) {
                this.failed.push({ path: entry.path, phase: "cleanup", code: errnoCode(error) })
            }
        }
    }

    private recordMove(entry: FilesystemEntry, target: string): void {
        this.change(entry.path, entry.kind, "removed")
        this.change(target, entry.kind, "created")
        for (const child of entry.children) this.recordMove(child, path.join(target, path.basename(child.path)))
    }

    private async move(entry: FilesystemEntry, target: string): Promise<void> {
        this.step("rename", target)
        await checkTree(entry, this.signal)
        await checkParent(target)
        if (await statEntry(target)) throw codedError("target_changed")
        try {
            await this.io.rename(entry.path, target)
            this.recordMove(entry, target)
            return
        } catch (error) {
            if (errnoCode(error) !== "EXDEV") throw error
        }

        const firstCopyChange = this.changes.length
        try {
            this.step("copy", target)
            const links = await reviewLinks(entry, this.roots, this.allow, this.signal)
            await this.copy(entry, target, links)
        } catch (error) {
            this.notExecuted.push(entry.path)
            await this.cleanupCopy(firstCopyChange)
            throw error
        }
        try {
            const dest = await this.verify(entry, target)
            await checkTree(dest, this.signal)
            await checkTree(entry, this.signal)
        } catch (error) {
            this.notExecuted.push(entry.path)
            throw error
        }
        await this.remove(entry, "remove_source")
    }

    async execute(plan: FilesystemOperationPlan, links: ReadonlyMap<string, LinkCopy>): Promise<FilesystemOperationResult> {
        const {
            request,
            targets: [sourcePath, target],
            missingParents,
            source,
            destination,
        } = plan
        try {
            for (const parent of missingParents) await this.create(parent, "directory")
            if (request.operation === "create") {
                await this.create(sourcePath, request.entryType, source)
            } else if (!source) {
                throw codedError("source_missing")
            } else if (request.operation === "delete") {
                return await this.recycle(source, request.recursive === true)
            } else {
                if (destination) await this.remove(destination, "delete")
                if (request.operation === "copy") await this.copy(source, target, links)
                else await this.move(source, target)
            }
            return { status: "completed", changes: this.changes }
        } catch (error) {
            if (this.signal?.aborted && this.changes.length === 0 && this.failed.length === 0) {
                return { status: "cancelled", changes: [] }
            }
            const failedPath = error instanceof FilesystemReviewError ? error.path : this.target || sourcePath
            this.failed.unshift({ path: failedPath, phase: this.phase, code: errnoCode(error) })
            return { status: "partial", changes: this.changes, failed: this.failed, notExecuted: this.notExecuted }
        }
    }
}

/** Executes a reviewed plan and returns the actual effects, including interrupted work. */
export class FilesystemOperationService {
    private readonly io: Operations

    constructor(overrides: Partial<Operations> = {}) {
        this.io = { copyContents, rename: fs.rename, unlink: fs.unlink, ...overrides }
    }

    async execute(
        plan: FilesystemOperationPlan,
        signal?: AbortSignal,
        allow?: FilesystemPermission,
    ): Promise<FilesystemOperationResult> {
        if (signal?.aborted) return { status: "cancelled", changes: [] }
        let links: ReadonlyMap<string, LinkCopy> = new Map()
        try {
            const current = await new FilesystemOperationPlanner().plan(plan.request, plan.approvedScope, plan.roots, {
                allow,
                signal,
            })
            if (current.status === "error") return current
            if (
                !sameTree(current.plan.source, plan.source) ||
                !sameTree(current.plan.destination, plan.destination) ||
                current.plan.targets.some((target, index) => !samePath(target, plan.targets[index])) ||
                current.plan.missingParents.length !== plan.missingParents.length
            ) {
                return { status: "error", path: plan.request.path, code: "target_changed" }
            }
            if (plan.request.operation === "copy" && plan.source) {
                links = await reviewLinks(plan.source, plan.canonicalRoots, allow, signal)
            }
        } catch (error) {
            if (signal?.aborted) return { status: "cancelled", changes: [] }
            if (error instanceof FilesystemReviewError) return { status: "error", path: error.path, code: error.code }
            throw error
        }
        return new OperationRun(this.io, plan.canonicalRoots, signal, allow).execute(plan, links)
    }
}
