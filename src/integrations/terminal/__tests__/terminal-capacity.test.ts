import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import {
    VscodeTerminalPool,
    type VscodeTerminalPoolOptions,
    type VscodeTerminalPoolRuntime,
} from "@/hosts/vscode/terminal/VscodeTerminalPool"
import type { TerminalInfo } from "@/hosts/vscode/terminal/VscodeTerminalRegistry"
import type { TerminalLaunchConfiguration } from "../types"

const cpu = vi.hoisted(() => ({ cores: 4 }))
vi.mock("node:os", async (original) => ({
    ...(await original<typeof import("node:os")>()),
    availableParallelism: () => cpu.cores,
}))

const pools: VscodeTerminalPool[] = []
beforeEach(() => {
    cpu.cores = 4
    vi.useFakeTimers()
})
afterEach(() => {
    for (const pool of pools.splice(0)) pool.dispose()
    vi.useRealTimers()
})

function root(workspaceRoot: string): TerminalLaunchConfiguration {
    return { workspaceRoot, profileId: "powershell-7", environmentFingerprint: "default" }
}

function host(options: VscodeTerminalPoolOptions = {}) {
    const live = new Map<number, TerminalInfo>()
    let serial = 0
    let peak = 0
    let closed: (terminal: TerminalInfo["terminal"]) => void
    const prepare = vi.fn(async () => {})
    const initialize = vi.fn(async () => {})
    const changeDirectory = vi.fn(async (_info: TerminalInfo, _cwd: string) => {})
    const runtime: VscodeTerminalPoolRuntime = {
        createTerminal(_cwd, _shellPath, _configuration, taskId) {
            const terminal = {
                name: taskId ? `Dline ${taskId}` : "Dline",
                shellIntegration: {
                    executeCommand: () => ({
                        async *read() {
                            yield "result\r\n__DLINE_INTERNAL_COMMAND_EXIT__test:0\r\n"
                        },
                    }),
                },
            } as unknown as TerminalInfo["terminal"]
            const info = { terminal, id: ++serial, busy: false, lastCommand: "", lastActive: Date.now() }
            live.set(info.id, info)
            peak = Math.max(peak, live.size)
            return info
        },
        prepareTerminal: prepare,
        initializeTerminal: initialize,
        prepareCwd: changeDirectory,
        isTerminalClosed: (info) => !live.has(info.id),
        disposeTerminal: (info) => live.delete(info.id),
        onDidCloseTerminal(listener) {
            closed = listener
            return { dispose() {} }
        },
    }
    const pool = new VscodeTerminalPool(runtime, { acquireWaitTimeoutMs: 100, ...options })
    pools.push(pool)
    const task = (taskId: string) => {
        const manager = new VscodeTerminalManager(pool)
        const take = (workspace = "a", signal = new AbortController().signal) =>
            manager.getOrCreateTerminal(workspace, workspace ? root(workspace) : undefined, { taskId, signal })
        return { manager, take }
    }
    return {
        pool,
        task,
        live,
        prepare,
        initialize,
        changeDirectory,
        created: () => serial,
        peak: () => peak,
        close(id: number) {
            const info = live.get(id)!
            live.delete(id)
            closed(info.terminal)
        },
    }
}

describe("VS Code terminal capacity across task managers", () => {
    it.each([
        { cores: 1, perTask: 2, total: 4 },
        { cores: 4, perTask: 8, total: 16 },
        { cores: 24, perTask: 32, total: 64 },
    ])("limits occupied shells separately from host capacity on $cores cores", async ({ cores, perTask, total }) => {
        cpu.cores = cores
        const h = host()
        const a = h.task("a")
        const b = h.task("b")
        const occupied = []
        for (let i = 0; i < perTask; i++) occupied.push(await a.take())
        const blocked = expect(a.take("other")).rejects.toMatchObject({ reason: "capacity_reached" })
        for (let i = 0; i < perTask; i++) occupied.push(await b.take())
        const overflow = expect(h.task("c").take("")).rejects.toMatchObject({ reason: "capacity_reached" })
        await vi.advanceTimersByTimeAsync(100)
        await Promise.all([blocked, overflow])
        expect(new Set(occupied.map((terminal) => terminal.id)).size).toBe(total)
        expect(h.peak()).toBe(total)
        expect(h.live.size).toBe(total)
    })

    it("serializes tasks in one slot without lending a shell to a queued or cancelled task", async () => {
        const h = host({ maxGlobalTerminals: 1 })
        const a = h.task("first")
        const b = h.task("second")
        await Promise.all([a.manager.ensureWarm("a", root("a")), b.manager.ensureWarm("a", root("a"))])
        expect(h.created()).toBe(0)
        const first = await a.take()
        expect(h.created()).toBe(1)
        const cancelled = new AbortController()
        expect(first.terminal.name).toBe("Dline first")
        const waiting = b.take("a", cancelled.signal)
        cancelled.abort()
        await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
        const next = b.take()
        await vi.advanceTimersByTimeAsync(10)
        expect(h.created()).toBe(1)
        expect(first.terminal.name).toBe("Dline first")
        await a.manager.runCommand(first, "fixture", { completionMarkerToken: "test" })
        const second = await next
        expect(second.id).not.toBe(first.id)
        expect(second.terminal).not.toBe(first.terminal)
        expect(h.live.has(first.id)).toBe(false)
        expect(first.terminal.name).toBe("Dline first")
        expect(second.terminal.name).toBe("Dline second")
        expect(second.lastCommand).toBe("")
        await b.manager.releaseUnused(second)
        const otherRoot = await a.take("b")
        expect([first.id, second.id]).not.toContain(otherRoot.id)
        expect(h.peak()).toBe(1)
        await a.manager.releaseUnused(otherRoot)
    })

    it("keeps a ready shell during initialization, restores cwd and respects close and one-shot mode", async () => {
        const h = host({ maxGlobalTerminals: 1 })
        const { manager, take } = h.task("a")
        h.initialize.mockImplementationOnce(() => new Promise<void>((resolve) => setTimeout(resolve, 150)))
        const pending = take()
        await vi.advanceTimersByTimeAsync(151)
        const first = await pending
        await manager.runCommand(first, "fixture", { completionMarkerToken: "test" })
        const next = await manager.getOrCreateTerminal("a/sub", root("a"), { taskId: "a", signal: new AbortController().signal })
        expect(next.id).toBe(first.id)
        expect(h.changeDirectory).toHaveBeenCalledWith(h.live.get(first.id), "a/sub")
        expect(h.initialize).toHaveBeenCalledTimes(1)
        await manager.releaseUnused(next)
        manager.configure({ ...manager.getConfiguration(), terminalReuseEnabled: false })
        const once = await take()
        expect(once.id).not.toBe(first.id)
        await manager.releaseUnused(once)
        expect(h.live.size).toBe(0)
        manager.configure({ ...manager.getConfiguration(), terminalReuseEnabled: true })
        const reopened = await take()
        await manager.releaseUnused(reopened)
        h.close(reopened.id)
        await vi.advanceTimersByTimeAsync(500)
        expect(h.created()).toBe(3)
        expect(h.live.size).toBe(0)
        expect(h.peak()).toBe(1)
    })

    it("does not retry a failed activation in a loop or retain an abandoned shell", async () => {
        const h = host({ maxGlobalTerminals: 1 })
        const { manager, take } = h.task("a")
        h.prepare.mockRejectedValueOnce(new Error("activation failed"))
        const cold = await take()
        expect(cold.acquisitionSource).toBe("cold_start")
        expect(cold.terminal.name).toBe("Dline a")
        expect(h.created()).toBe(2)
        await manager.releaseUnused(cold)
        h.prepare.mockImplementationOnce(() => new Promise<void>(() => {}))
        const abort = new AbortController()
        const waiting = take("a", abort.signal)
        abort.abort()
        await expect(waiting).rejects.toMatchObject({ name: "AbortError" })
        expect(h.live.size).toBe(0)
        h.initialize.mockRejectedValueOnce(new Error("startup interrupted"))
        await expect(take()).rejects.toMatchObject({ reason: "initialization_failed" })
        expect(h.created()).toBe(4)
        expect((await take()).acquisitionSource).toBe("warm_pool")
        expect(h.peak()).toBe(1)
    })

    it("grows from three to four for one extra command without speculative replacements on return", async () => {
        const h = host({ targetStandby: 3 })
        const { manager, take } = h.task("a")
        await manager.ensureWarm("a", root("a"), "a")
        expect(h.live.size).toBe(3)
        const leases = await Promise.all([take(), take(), take(), take()])
        expect(new Set(leases.map((terminal) => terminal.id)).size).toBe(4)
        await Promise.all(leases.map((terminal) => manager.releaseUnused(terminal)))
        expect(h.created()).toBe(4)
        expect(h.live.size).toBe(4)
    })

    it("keeps the verified shell when an earlier slot finishes warming late", async () => {
        const h = host({ targetStandby: 2 })
        const { manager, take } = h.task("one")
        let ready!: () => void
        h.prepare.mockImplementationOnce(() => new Promise<void>((resolve) => (ready = resolve)))
        const warming = manager.ensureWarm("a", root("a"), "one")
        const first = await take()
        expect(first.id).toBe(2)
        await manager.runCommand(first, "fixture", { completionMarkerToken: "test" })
        ready()
        await warming
        const second = await take()
        expect(second.id).toBe(first.id)
        expect(h.created()).toBe(2)
        await manager.releaseUnused(second)
    })

    it("returns each task to its idle shell after interleaved commands, never a busy or foreign root", async () => {
        const h = host({ targetStandby: 2 })
        const a = h.task("first")
        const b = h.task("second")
        const left = await a.take()
        const right = await b.take()
        expect(left.id).not.toBe(right.id)
        await a.manager.runCommand(left, "fixture", { completionMarkerToken: "test" })
        await b.manager.runCommand(right, "fixture", { completionMarkerToken: "test" })
        const again = await b.take()
        expect(again.id).toBe(right.id)
        const other = await a.take()
        expect(other.id).toBe(left.id)
        const elsewhere = await a.take("b")
        expect([left.id, right.id]).not.toContain(elsewhere.id)
        await Promise.all([a.manager.releaseUnused(other), a.manager.releaseUnused(elsewhere), b.manager.releaseUnused(again)])
    })

    it("rechecks one task across workspaces when several waiters wake on a shared release", async () => {
        const h = host({ maxConcurrentLeases: 1 })
        const a = h.task("same")
        const b = h.task("same")
        const first = await a.take()
        const waiting = b.take("b")
        const cold = a.take("")
        const other = await h.task("other").take()
        expect(other.id).not.toBe(first.id)
        await a.manager.releaseUnused(first)
        const second = await waiting
        expect(second.acquisitionSource).toBe("warm_pool")
        expect([...h.live.values()].filter((terminal) => terminal.busy)).toHaveLength(2)
        await b.manager.releaseUnused(second)
        expect((await cold).acquisitionSource).toBe("cold_start")
    })

    it("counts warming, draining and cold shells and never evicts a busy shell", async () => {
        const h = host({ maxGlobalTerminals: 2, targetStandby: 1 })
        const a = h.task("a")
        const first = await a.take()
        h.pool.drainAll("profile_changed")
        let ready!: () => void
        h.prepare.mockImplementationOnce(() => new Promise<void>((resolve) => (ready = resolve)))
        const warming = a.manager.ensureWarm("b", root("b"))
        const pending = h.task("b").take("")
        expect(h.live.size).toBe(2)
        ready()
        await warming
        const cold = await pending
        expect(h.live.has(first.id)).toBe(true)
        expect(h.live.has(cold.id)).toBe(true)
        expect(h.peak()).toBe(2)
        await a.manager.releaseUnused(first)
        expect(h.live.has(first.id)).toBe(false)
    })

    it("cancels queued demand without starting a cold fallback and recovers after an external close", async () => {
        const h = host({ maxGlobalTerminals: 1 })
        const a = h.task("a")
        const first = await a.take("")
        const abort = new AbortController()
        const cancelled = a.take("b", abort.signal)
        abort.abort()
        await expect(cancelled).rejects.toMatchObject({ name: "AbortError" })
        const pending = a.take("c")
        h.close(first.id)
        const next = await pending
        expect(h.created()).toBe(2)
        expect(h.peak()).toBe(1)
        expect(h.live.has(next.id)).toBe(true)
    })

    it("releases the task lease on verified completion and on launch failure", async () => {
        const h = host({ maxConcurrentLeases: 1, maxGlobalTerminals: 1 })
        const { manager, take } = h.task("a")
        const first = await take()
        const pending = take()
        await manager.runCommand(first, "fixture", { completionMarkerToken: "test" })
        const reused = await pending
        expect(reused.id).toBe(first.id)
        reused.terminal.shellIntegration!.executeCommand = () => {
            throw new Error("launch failed")
        }
        await expect(manager.runCommand(reused, "fixture")).rejects.toThrow("launch failed")
        const replacement = await take()
        expect(replacement.id).not.toBe(first.id)
        expect(h.peak()).toBe(1)
    })
})
