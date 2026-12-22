import { WorktreeList } from "@shared/proto/dline/worktree"
import { act, renderHook, waitFor } from "@testing-library/react"
import { afterEach, describe, expect, it, vi } from "vitest"
import { WorktreeServiceClient } from "@/services/grpc-client"
import { useWorktreeList } from "../worktreeList"

function worktreeList(
    paths: readonly string[],
    overrides: { readonly error?: string; readonly isGitRepo?: boolean } = {},
): WorktreeList {
    return WorktreeList.create({
        worktrees: paths.map((path) => ({
            path,
            branch: path.split("/").at(-1),
            commitHash: "1234567890",
            isCurrent: path.endsWith("/main"),
            isBare: false,
            isDetached: false,
            isLocked: false,
        })),
        isGitRepo: overrides.isGitRepo ?? true,
        error: overrides.error ?? "",
    })
}

afterEach(() => {
    vi.restoreAllMocks()
    vi.useRealTimers()
})

describe("useWorktreeList", () => {
    it("loads the named root and polls only while active", async () => {
        const rpc = vi
            .spyOn(WorktreeServiceClient, "listWorktrees")
            .mockImplementation(async (request) => worktreeList([`${request.rootPath}/main`]))
        try {
            const { result, rerender, unmount } = renderHook(
                ({ active }: { active: boolean }) => useWorktreeList({ rootPath: "/repo", active }),
                { initialProps: { active: false } },
            )
            await waitFor(() => expect(result.current.entries?.[0]?.path).toBe("/repo/main"))
            expect(rpc).toHaveBeenCalledTimes(1)
            expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ rootPath: "/repo" }))

            // RTL waitFor polls through setInterval, so fake only the interval after the first load.
            vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] })
            act(() => {
                vi.advanceTimersByTime(9000)
            })
            expect(rpc).toHaveBeenCalledTimes(1)

            rerender({ active: true })
            expect(rpc).toHaveBeenCalledTimes(2)
            // Let the open refresh settle before the interval fires; an in-flight poll coalesces.
            await act(async () => {
                await new Promise((resolve) => setTimeout(resolve, 0))
            })
            await act(async () => {
                vi.advanceTimersByTime(3000)
                await new Promise((resolve) => setTimeout(resolve, 0))
            })
            expect(rpc).toHaveBeenCalledTimes(3)

            rerender({ active: false })
            act(() => {
                vi.advanceTimersByTime(9000)
            })
            expect(rpc).toHaveBeenCalledTimes(3)
            unmount()
        } finally {
            vi.useRealTimers()
            rpc.mockRestore()
        }
    })

    it("merges concurrent refreshes and skips identical answers", async () => {
        let release!: (value: WorktreeList) => void
        const pending = new Promise<WorktreeList>((resolve) => {
            release = resolve
        })
        const answer = worktreeList(["/repo/main"])
        const rpc = vi
            .spyOn(WorktreeServiceClient, "listWorktrees")
            .mockImplementationOnce(() => pending)
            .mockImplementation(async () => answer)
        try {
            const { result } = renderHook(() => useWorktreeList({ rootPath: "/repo" }))
            await waitFor(() => expect(rpc).toHaveBeenCalledTimes(1))
            const first = result.current.refresh()
            const second = result.current.refresh()
            expect(first).toBe(second)
            expect(rpc).toHaveBeenCalledTimes(1)

            await act(async () => {
                release(answer)
                await first
            })
            expect(result.current.entries?.map((entry) => entry.path)).toEqual(["/repo/main"])
            const entries = result.current.entries

            await act(async () => {
                await result.current.refresh()
            })
            expect(rpc).toHaveBeenCalledTimes(2)
            expect(result.current.entries).toBe(entries)
        } finally {
            rpc.mockRestore()
        }
    })

    it("keeps the previous list when a refresh fails or reports an error, and recovers on retry", async () => {
        const rpc = vi
            .spyOn(WorktreeServiceClient, "listWorktrees")
            .mockResolvedValueOnce(worktreeList(["/repo/main"]))
            .mockRejectedValueOnce(new Error("offline"))
            .mockResolvedValueOnce(worktreeList([], { error: "Git is not installed" }))
            .mockResolvedValueOnce(worktreeList(["/repo/main", "/repo/feature"]))
        try {
            const { result } = renderHook(() => useWorktreeList({ rootPath: "/repo" }))
            await waitFor(() => expect(result.current.entries).toHaveLength(1))
            const entries = result.current.entries

            await act(async () => {
                await result.current.refresh()
            })
            expect(result.current.error).toBe("offline")
            expect(result.current.entries).toBe(entries)

            await act(async () => {
                await result.current.refresh()
            })
            expect(result.current.error).toBe("Git is not installed")
            expect(result.current.entries).toBe(entries)

            await act(async () => {
                await result.current.refresh()
            })
            expect(result.current.error).toBeUndefined()
            expect(result.current.entries?.map((entry) => entry.path)).toEqual(["/repo/main", "/repo/feature"])
        } finally {
            rpc.mockRestore()
        }
    })

    it("reports a rejected first load with product copy and loads on retry", async () => {
        const rpc = vi
            .spyOn(WorktreeServiceClient, "listWorktrees")
            .mockRejectedValueOnce("denied")
            .mockResolvedValueOnce(worktreeList(["/repo/main"]))
        try {
            const { result } = renderHook(() => useWorktreeList({ loadFailedMessage: "Failed to load worktrees" }))
            await waitFor(() => expect(result.current.error).toBe("Failed to load worktrees"))
            expect(result.current.loading).toBe(false)
            expect(result.current.entries).toBeUndefined()

            await act(async () => {
                await result.current.refresh()
            })
            expect(result.current.error).toBeUndefined()
            expect(result.current.entries?.map((entry) => entry.path)).toEqual(["/repo/main"])
        } finally {
            rpc.mockRestore()
        }
    })

    it("replaces the list when another workspace root is inspected", async () => {
        const rpc = vi
            .spyOn(WorktreeServiceClient, "listWorktrees")
            .mockImplementation(async (request) => worktreeList([`${request.rootPath}/main`]))
        try {
            const { result, rerender } = renderHook(({ rootPath }: { rootPath: string }) => useWorktreeList({ rootPath }), {
                initialProps: { rootPath: "/one" },
            })
            await waitFor(() => expect(result.current.entries?.[0]?.path).toBe("/one/main"))

            rerender({ rootPath: "/two" })
            await waitFor(() => expect(result.current.entries?.[0]?.path).toBe("/two/main"))
            expect(rpc).toHaveBeenLastCalledWith(expect.objectContaining({ rootPath: "/two" }))
        } finally {
            rpc.mockRestore()
        }
    })
})
