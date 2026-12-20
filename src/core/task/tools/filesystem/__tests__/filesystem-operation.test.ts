import {
    link,
    lstat,
    mkdir,
    mkdtemp,
    readdir,
    readFile,
    readlink,
    rename,
    rm,
    symlink,
    unlink,
    writeFile,
} from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { afterEach, beforeEach, describe, expect, it } from "vitest"
import { filesystemAccess } from "../FilesystemAccess"
import { FilesystemOperationPlanner } from "../FilesystemOperationPlanner"
import { FilesystemOperationService } from "../FilesystemOperationService"
import type { FilesystemOperationRequest, FilesystemPermission } from "../types"

function errno(code: string): NodeJS.ErrnoException {
    return Object.assign(new Error(code), { code })
}

describe("approved filesystem operations", () => {
    let sandbox: string
    let root: string

    beforeEach(async () => {
        sandbox = await mkdtemp(path.join(os.tmpdir(), "dline-filesystem-"))
        root = path.join(sandbox, "workspace")
        await mkdir(root)
    })

    afterEach(async () => {
        await rm(sandbox, { force: true, recursive: true })
    })

    function entry(...parts: string[]) {
        return path.join(root, ...parts)
    }

    function recycle(target: string) {
        return rename(target, path.join(sandbox, "recycled"))
    }

    async function perform(
        request: FilesystemOperationRequest,
        service = new FilesystemOperationService({ moveToTrash: recycle }),
        signal?: AbortSignal,
        allow?: FilesystemPermission,
    ) {
        const planned = await new FilesystemOperationPlanner().plan(request, "workspace", [root], { allow })
        return planned.status === "ready" ? service.execute(planned.plan, signal, allow) : planned
    }

    it("requires opt-in for creating parents and truncating an existing file", async () => {
        const target = entry("src", "index.ts")
        const create = { operation: "create", path: target, entryType: "file" } as const

        expect(await perform(create)).toMatchObject({ status: "error", code: "parent_missing" })
        expect(await readdir(root)).toEqual([])
        expect(await perform({ ...create, createParents: true })).toMatchObject({ status: "completed" })
        expect(await readFile(target, "utf8")).toBe("")

        await writeFile(target, "keep me")
        expect(await perform(create)).toMatchObject({ status: "error", code: "target_exists" })
        expect(await readFile(target, "utf8")).toBe("keep me")
        expect(await perform({ ...create, overwrite: true })).toMatchObject({ status: "completed" })
        expect(await readFile(target, "utf8")).toBe("")
    })

    it("copies, moves and deletes a directory without changing a refused destination", async () => {
        const source = entry("source")
        const copy = entry("copy")
        const moved = entry("moved")

        expect(await perform({ operation: "create", path: source, entryType: "directory" })).toMatchObject({
            status: "completed",
        })
        await writeFile(path.join(source, "entry.txt"), "original")
        expect(await perform({ operation: "copy", path: source, destinationPath: copy })).toMatchObject({ status: "error" })
        expect(await readdir(root)).toEqual(["source"])
        expect(await perform({ operation: "copy", path: source, destinationPath: copy, recursive: true })).toMatchObject({
            status: "completed",
        })
        expect(await readFile(path.join(copy, "entry.txt"), "utf8")).toBe("original")
        expect(await perform({ operation: "move", path: copy, destinationPath: moved, recursive: true })).toMatchObject({
            status: "completed",
        })
        await expect(lstat(copy)).rejects.toMatchObject({ code: "ENOENT" })
        expect(await perform({ operation: "delete", path: moved })).toMatchObject({ status: "error", code: "not_empty" })
        expect(await readFile(path.join(moved, "entry.txt"), "utf8")).toBe("original")
        expect(await perform({ operation: "delete", path: moved, recursive: true })).toEqual({
            status: "completed",
            changes: [
                { path: path.join(moved, "entry.txt"), kind: "file", effect: "removed" },
                { path: moved, kind: "directory", effect: "removed" },
            ],
        })
        expect(await readdir(root)).toEqual(["source"])
        await rename(path.join(sandbox, "recycled"), moved)
        expect(await readFile(path.join(moved, "entry.txt"), "utf8")).toBe("original")
    })

    it.each([
        { suffix: [], code: "same_path" },
        { suffix: ["nested"], code: "destination_inside_source" },
    ])("rejects a copy whose target is $code before changing files", async ({ suffix, code }) => {
        const source = entry("source")
        await mkdir(source)
        await writeFile(path.join(source, "entry.txt"), "original")

        expect(
            await perform({
                operation: "copy",
                path: source,
                destinationPath: path.join(source, ...suffix),
                recursive: true,
                overwrite: true,
            }),
        ).toMatchObject({ status: "error", code })
        expect(await readdir(source)).toEqual(["entry.txt"])
    })

    it.skipIf(process.platform === "win32")("copies directory links without touching their target", async () => {
        const source = entry("source")
        const target = entry("target")
        await mkdir(source)
        await mkdir(target)
        await writeFile(path.join(target, "canary"), "untouched")
        await symlink(target, path.join(source, "ref"), "dir")

        const copied = entry("copied")
        expect(await perform({ operation: "copy", path: source, destinationPath: copied, recursive: true })).toMatchObject({
            status: "completed",
        })
        const reference = path.join(copied, "ref")
        expect((await lstat(reference)).isSymbolicLink()).toBe(true)
        expect(await readlink(reference)).toBe(await readlink(path.join(source, "ref")))
        expect(await perform({ operation: "delete", path: reference })).toMatchObject({ status: "completed" })
        await expect(lstat(reference)).rejects.toMatchObject({ code: "ENOENT" })
        expect(await readFile(path.join(target, "canary"), "utf8")).toBe("untouched")
    })

    it.skipIf(process.platform !== "win32")("refuses ambiguous link copies without overwriting", async () => {
        const referent = entry("target")
        const source = entry("junction")
        const destination = entry("existing")
        await mkdir(referent)
        await writeFile(path.join(referent, "canary"), "untouched")
        await symlink(referent, source, "junction")
        await writeFile(destination, "keep destination")

        expect(await perform({ operation: "copy", path: source, destinationPath: destination, overwrite: true })).toMatchObject({
            status: "error",
            code: "link_kind_unverified",
        })
        expect(await readFile(destination, "utf8")).toBe("keep destination")
        const moved = entry("moved")
        expect(await perform({ operation: "move", path: source, destinationPath: moved })).toMatchObject({ status: "completed" })
        expect(await readlink(moved)).toBe(referent)
        expect(await perform({ operation: "delete", path: moved })).toMatchObject({ status: "completed" })
        await expect(lstat(moved)).rejects.toMatchObject({ code: "ENOENT" })
        expect(await readFile(path.join(referent, "canary"), "utf8")).toBe("untouched")
    })

    it.skipIf(process.platform === "win32")("copies a broken symlink verbatim without requiring a target", async () => {
        const source = entry("broken")
        const destination = entry("copied")
        await symlink("missing", source)

        expect(await perform({ operation: "copy", path: source, destinationPath: destination })).toMatchObject({
            status: "completed",
        })
        expect(await readlink(destination)).toBe("missing")
        await expect(lstat(entry("missing"))).rejects.toMatchObject({ code: "ENOENT" })
    })

    it("rejects a workspace-approved write through a link into another root", async () => {
        const otherRoot = path.join(sandbox, "external")
        await mkdir(otherRoot)
        await symlink(otherRoot, entry("out"), process.platform === "win32" ? "junction" : "dir")

        expect(await perform({ operation: "create", path: entry("out", "escape"), entryType: "file" })).toMatchObject({
            status: "error",
            code: "scope_widened",
        })
        expect(await readdir(otherRoot)).toEqual([])
    })

    it.each([
        "copy",
        "verify",
        "remove",
    ] as const)("reports a cross-volume move %s failure without losing its source", async (stage) => {
        const source = entry("source")
        const destination = entry("destination")
        await writeFile(source, "original")
        const service = new FilesystemOperationService({
            rename: async () => {
                throw errno("EXDEV")
            },
            copyContents: async (from, to) => {
                await to.writeFile(stage === "verify" ? "mismatch" : await from.readFile())
                if (stage === "copy") throw errno("EIO")
            },
            unlink: async (target) => {
                if (stage === "remove" && target === source) throw errno("EPERM")
                await unlink(target)
            },
        })

        const result = await perform({ operation: "move", path: source, destinationPath: destination }, service)
        const phase = { copy: "copy", verify: "verify", remove: "remove_source" }[stage]
        expect(result).toEqual({
            status: "partial",
            changes: [
                { path: destination, kind: "file", effect: "created" },
                ...(stage === "copy" ? [{ path: destination, kind: "file", effect: "removed" }] : []),
            ],
            failed: [
                {
                    path: stage === "remove" ? source : destination,
                    phase,
                    code: { copy: "EIO", verify: "verification_failed", remove: "EPERM" }[stage],
                },
            ],
            notExecuted: stage === "remove" ? [] : [source],
        })
        expect(await readFile(source, "utf8")).toBe("original")
        if (stage === "copy") {
            await expect(lstat(destination)).rejects.toMatchObject({ code: "ENOENT" })
        } else {
            expect(await readFile(destination, "utf8")).toBe(stage === "verify" ? "mismatch" : "original")
        }
    })

    it.each(["workspace", "nested"])("protects every affected descendant under a %s rule", async (rulesRoot) => {
        const source = entry("source")
        const destination = entry("nested", "destination")
        const denied = path.join(destination, "protected.txt")
        const first = path.join(destination, "first.txt")
        await mkdir(source)
        await mkdir(destination, { recursive: true })
        if (rulesRoot === "workspace") await writeFile(entry(".agentignore"), "nested/destination/protected.txt -w\n")
        else await writeFile(entry("nested", ".agentignore"), "destination/protected.txt -w\n")
        await writeFile(entry("source", "protected.txt"), "source")
        await writeFile(first, "keep first")
        await writeFile(denied, "keep protected")
        const allow = filesystemAccess([root])

        const copy = { operation: "copy", path: source, destinationPath: destination, recursive: true, overwrite: true } as const
        const remove = { operation: "delete", path: destination, recursive: true } as const
        for (const request of [copy, remove]) {
            expect(await perform(request, undefined, undefined, allow)).toEqual({
                status: "error",
                path: denied,
                code: "agentignore_denied",
            })
        }
        expect(await readFile(first, "utf8")).toBe("keep first")
        expect(await readFile(denied, "utf8")).toBe("keep protected")
    })

    it.each(["unavailable", "rejected", "no effect"])("keeps a tree intact if recycling is %s", async (mode) => {
        const target = entry("bundle")
        const child = path.join(target, "keep.txt")
        await mkdir(target)
        await writeFile(child, "recoverable")
        const service = new FilesystemOperationService({
            moveToTrash:
                mode === "unavailable"
                    ? undefined
                    : async () => {
                          if (mode === "rejected") throw errno("EPERM")
                      },
        })
        expect(await perform({ operation: "delete", path: target, recursive: true }, service)).toEqual({
            status: "error",
            path: target,
            code: "delete_failed",
        })
        expect(await readFile(child, "utf8")).toBe("recoverable")
    })

    it("reports completed, failed and pending entries when recursive destination replacement stops", async () => {
        const source = entry("source")
        const removed = path.join(source, "a.txt")
        const blocked = path.join(source, "b.txt")
        const pending = path.join(source, "c.txt")
        await mkdir(source)
        for (const file of [removed, blocked, pending]) await writeFile(file, path.basename(file))
        const service = new FilesystemOperationService({
            unlink: async (target) => {
                if (target === blocked) throw errno("EPERM")
                await unlink(target)
            },
        })
        const replacement = entry("replacement")
        await mkdir(replacement)
        const request = {
            operation: "copy",
            path: replacement,
            destinationPath: source,
            recursive: true,
            overwrite: true,
        } as const
        expect(await perform(request, service)).toEqual({
            status: "partial",
            changes: [{ path: removed, kind: "file", effect: "removed" }],
            failed: [{ path: blocked, phase: "delete", code: "EPERM" }],
            notExecuted: [pending, source],
        })
        expect((await readdir(source)).sort()).toEqual(["b.txt", "c.txt"])
    })

    it("does not act on a replacement at a previously approved path", async () => {
        const source = entry("source")
        await writeFile(source, "original")
        const planned = await new FilesystemOperationPlanner().plan({ operation: "delete", path: source }, "workspace", [root])
        if (planned.status !== "ready") throw new Error("Expected an approved plan")
        await rename(source, entry("original"))
        await writeFile(source, "replacement")

        expect(await new FilesystemOperationService().execute(planned.plan)).toMatchObject({
            status: "error",
            code: "target_changed",
        })
        expect(await readFile(source, "utf8")).toBe("replacement")
    })

    it("keeps an unrelated replacement when cleaning up a failed cross-volume copy", async () => {
        const source = entry("source")
        const destination = entry("destination")
        await writeFile(source, "original")
        const service = new FilesystemOperationService({
            rename: async () => {
                throw errno("EXDEV")
            },
            copyContents: async () => {
                await rename(destination, entry("old-copy"))
                await writeFile(destination, "unrelated replacement")
                throw errno("EIO")
            },
        })
        expect(await perform({ operation: "move", path: source, destinationPath: destination }, service)).toMatchObject({
            status: "partial",
            failed: [
                { path: destination, phase: "copy", code: "EIO" },
                { path: destination, phase: "cleanup", code: "target_changed" },
            ],
        })
        expect(await readFile(destination, "utf8")).toBe("unrelated replacement")
        expect(await readFile(source, "utf8")).toBe("original")
    })

    it("does not truncate a file shared with a path outside the approved root", async () => {
        const external = path.join(sandbox, "shared.txt")
        const target = entry("shared.txt")
        await writeFile(external, "keep shared content")
        await link(external, target)
        expect(await perform({ operation: "create", path: target, entryType: "file", overwrite: true })).toMatchObject({
            status: "error",
            code: "shared_file",
        })
        expect(await readFile(external, "utf8")).toBe("keep shared content")
    })

    it("preserves filesystem content when cancellation is already requested", async () => {
        const source = entry("source")
        await writeFile(source, "preserve")
        const result = await perform({ operation: "delete", path: source }, undefined, AbortSignal.abort())

        expect(result).toMatchObject({ status: "cancelled" })
        expect(await readFile(source, "utf8")).toBe("preserve")
    })
})
