import path from "node:path"
import { getWorkspacePath } from "@utils/path"
import { beforeEach, describe, expect, it, vi } from "vitest"
import { resolveWorktreeRoot } from "../worktreeRoot"

const host = vi.hoisted(() => ({ paths: [] as string[] }))
vi.mock("@/hosts/host-provider", () => ({
    HostProvider: { workspace: { getWorkspacePaths: async () => ({ paths: host.paths }) } },
}))
vi.mock("@utils/path", async (importOriginal) => {
    const actual = await importOriginal<typeof import("@utils/path")>()
    return { ...actual, getWorkspacePath: vi.fn() }
})

const first = path.resolve("workspace-a")
const second = path.resolve("workspace-b")
const unrelated = path.resolve("outside")

describe("resolveWorktreeRoot", () => {
    beforeEach(() => {
        host.paths = [first, second]
        vi.mocked(getWorkspacePath).mockReset()
    })

    it("returns the named workspace root only when the host publishes it", async () => {
        expect(await resolveWorktreeRoot(first)).toBe(first)
        expect(await resolveWorktreeRoot(` ${second} `)).toBe(second)
        expect(await resolveWorktreeRoot(unrelated)).toBeUndefined()
        expect(getWorkspacePath).not.toHaveBeenCalled()
    })

    it("falls back to the active workspace when the request names no root", async () => {
        vi.mocked(getWorkspacePath).mockResolvedValue(first)
        expect(await resolveWorktreeRoot()).toBe(first)
        expect(await resolveWorktreeRoot("  ")).toBe(first)
        expect(getWorkspacePath).toHaveBeenCalledTimes(2)
    })
})
