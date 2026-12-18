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
    const runtime: VscodeTerminalPoolRuntime = {
        createTerminal() {
            const terminal = {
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

    it("grows from three to four for one extra command without speculative replacements on return", async () => {
        const h = host()
        const { manager, take } = h.task("a")
        await manager.ensureWarm("a", root("a"))
        expect(h.live.size).toBe(3)
        const leases = await Promise.all([take(), take(), take(), take()])
        expect(new Set(leases.map((terminal) => terminal.id)).size).toBe(4)
        await Promise.all(leases.map((terminal) => manager.releaseUnused(terminal)))
        expect(h.created()).toBe(4)
        expect(h.live.size).toBe(4)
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
