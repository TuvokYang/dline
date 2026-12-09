import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { afterEach, describe, expect, it, vi } from "vitest"
import { AntigravityAcpProcessPool } from "../../antigravity-acp/process-pool"
import { type AcpProcessParticipant, AcpProcessRegistry, DEFAULT_ACP_IDLE_CLEANUP_MS, WorkspaceAcpProcessManager } from "../index"

const FAKE_SERVER_PATH = path.resolve(__dirname, "../../antigravity-acp/__tests__/fixtures/fake-acp-server.mjs")

describe("Workspace ACP process PID persistence and 24-hour idle cleanup", () => {
    const savedEnv = { ...process.env }
    const createdTempDirs: string[] = []

    function createTempDir(prefix: string): string {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
        createdTempDirs.push(dir)
        return dir
    }

    afterEach(() => {
        process.env = { ...savedEnv }
        while (createdTempDirs.length > 0) {
            const dir = createdTempDirs.pop()
            if (dir) {
                fs.rmSync(dir, { recursive: true, force: true })
            }
        }
    })

    it("persists child PIDs, retains active and <24h idle processes, and cleans up once continuously idle >= 24h", async () => {
        process.env.FAKE_AGY_VERSION = "1.6.0"
        process.env.FAKE_AGY_SCENARIO = "normal"

        const rootDir = createTempDir("dline-acp-workspace-")
        const registryDir = path.join(rootDir, "registry")
        const workspaceA = path.join(rootDir, "workspace-a")
        const workspaceB = path.join(rootDir, "workspace-b")
        const taskACwd = path.join(rootDir, "tasks", "task-a", "dline-antigravity-provider")
        const taskBCwd = path.join(rootDir, "tasks", "task-b", "dline-antigravity-provider")
        fs.mkdirSync(workspaceA, { recursive: true })
        fs.mkdirSync(workspaceB, { recursive: true })
        fs.mkdirSync(taskACwd, { recursive: true })
        fs.mkdirSync(taskBCwd, { recursive: true })

        const registry = new AcpProcessRegistry(() => registryDir)
        const manager = new WorkspaceAcpProcessManager(registry)
        const pool = new AntigravityAcpProcessPool({ registry })
        manager.register(pool)
        manager.setWorkspacePathProvider(() => workspaceA)

        try {
            const leaseA = await pool.acquire({ binaryPath: FAKE_SERVER_PATH, mode: "provider", cwd: taskACwd })
            const leaseB = await pool.acquire({
                binaryPath: FAKE_SERVER_PATH,
                mode: "provider",
                cwd: taskBCwd,
                workspacePath: workspaceB,
            })
            const pidA = leaseA.client.pid ?? 0
            const pidB = leaseB.client.pid ?? 0
            expect(pidA).toBeGreaterThan(0)
            expect(pidB).toBeGreaterThan(0)

            // Both are actively leased -> persisted as busy with idleSinceMs: null
            const busyRecords = await registry.list()
            expect(busyRecords.find((r) => r.pid === pidA)).toMatchObject({
                provider: "antigravity",
                state: "busy",
                idleSinceMs: null,
                workspacePath: path.resolve(workspaceA),
            })

            // Never clean up an actively running process even after > 24h elapsed
            const busySweep = await manager.cleanupIdle({
                workspacePath: workspaceA,
                maxIdleMs: DEFAULT_ACP_IDLE_CLEANUP_MS,
                nowMs: Date.now() + DEFAULT_ACP_IDLE_CLEANUP_MS + 60_000,
            })
            expect(busySweep).toEqual({ removed: 0, terminated: 0 })
            expect(leaseA.client.isAlive()).toBe(true)

            // Release both -> no immediate idle destruction; state transitions to idle
            leaseA.release()
            leaseB.release()
            await vi.waitFor(async () => {
                const records = await registry.list()
                expect(records.find((r) => r.pid === pidA)?.state).toBe("idle")
                expect(records.find((r) => r.pid === pidA)?.idleSinceMs).not.toBeNull()
            })

            const idleSinceA = (await registry.list()).find((r) => r.pid === pidA)?.idleSinceMs ?? 0
            expect(idleSinceA).toBeGreaterThan(0)

            // Still retained at 23h59m idle
            const beforeExpiry = await manager.cleanupIdle({
                workspacePath: workspaceA,
                maxIdleMs: DEFAULT_ACP_IDLE_CLEANUP_MS,
                nowMs: idleSinceA + DEFAULT_ACP_IDLE_CLEANUP_MS - 60_000,
            })
            expect(beforeExpiry).toEqual({ removed: 0, terminated: 0 })
            expect(leaseA.client.isAlive()).toBe(true)

            // Re-acquiring resets idle timer; releasing starts a fresh 24h window
            const reacquiredA = await pool.acquire({ binaryPath: FAKE_SERVER_PATH, mode: "provider", cwd: taskACwd })
            expect(reacquiredA.client).toBe(leaseA.client)
            reacquiredA.release()
            await vi.waitFor(async () => {
                const refreshed = (await registry.list()).find((r) => r.pid === pidA)
                expect(refreshed?.state).toBe("idle")
                expect(refreshed?.idleSinceMs).not.toBeNull()
            })

            const refreshedIdleSinceA = (await registry.list()).find((r) => r.pid === pidA)?.idleSinceMs ?? 0
            expect(refreshedIdleSinceA).toBeGreaterThan(0)

            // Sweeping workspaceA at >= 24h terminates only workspaceA's idle process and leaves workspaceB untouched
            const afterExpiry = await manager.cleanupIdle({
                workspacePath: workspaceA,
                maxIdleMs: DEFAULT_ACP_IDLE_CLEANUP_MS,
                nowMs: refreshedIdleSinceA + DEFAULT_ACP_IDLE_CLEANUP_MS + 1_000,
            })
            expect(afterExpiry).toEqual({ removed: 1, terminated: 1 })
            expect(leaseA.client.isAlive()).toBe(false)
            expect(leaseB.client.isAlive()).toBe(true)
            expect(pool.size()).toBe(1)

            const remainingRecords = await registry.list()
            expect(remainingRecords.map((r) => r.pid)).toEqual([pidB])
        } finally {
            await manager.disposeAll()
        }

        expect(await registry.list()).toEqual([])
    })

    it("manages persisted PIDs across multiple ACP providers while honoring busy state and PID reuse guards", async () => {
        const rootDir = createTempDir("dline-acp-generic-")
        const registryDir = path.join(rootDir, "registry")
        const workspaceA = path.join(rootDir, "workspace-a")
        const workspaceB = path.join(rootDir, "workspace-b")
        fs.mkdirSync(workspaceA, { recursive: true })
        fs.mkdirSync(workspaceB, { recursive: true })

        const registry = new AcpProcessRegistry(() => registryDir)
        const manager = new WorkspaceAcpProcessManager(registry)
        const disposeOther = vi.fn().mockResolvedValue(undefined)
        const otherParticipant: AcpProcessParticipant = {
            provider: "custom-acp",
            setWorkspacePathProvider: vi.fn(),
            cleanupIdle: vi.fn().mockResolvedValue({ removed: 0, terminated: 0, retainedPids: new Set<number>() }),
            disposeAll: disposeOther,
        }
        manager.register(otherParticipant)

        const baseTime = 1_700_000_000_000
        const nowMs = baseTime + DEFAULT_ACP_IDLE_CLEANUP_MS + 10_000

        // 1. Live busy process owned by a live host -> MUST NOT be terminated even after >24h
        await registry.record({
            provider: "custom-acp",
            pid: 41001,
            ownerPid: 40001,
            workspacePath: workspaceA,
            cwd: workspaceA,
            binaryPath: "/usr/local/bin/custom-acp",
            commandHint: "acp",
            state: "busy",
            startedAtMs: baseTime,
            lastActiveAtMs: baseTime,
            idleSinceMs: null,
        })
        // 2. Live idle process >= 24h matching expected binary -> MUST be terminated and removed
        await registry.record({
            provider: "custom-acp",
            pid: 41002,
            ownerPid: 40001,
            workspacePath: workspaceA,
            cwd: workspaceA,
            binaryPath: "/usr/local/bin/custom-acp",
            commandHint: "acp",
            state: "idle",
            startedAtMs: baseTime,
            lastActiveAtMs: baseTime,
            idleSinceMs: baseTime,
        })
        // 3. Live idle process >= 24h whose PID was reused by an unrelated process -> remove record, DO NOT kill
        await registry.record({
            provider: "antigravity",
            pid: 41003,
            ownerPid: 40001,
            workspacePath: workspaceA,
            cwd: workspaceA,
            binaryPath: "/usr/local/bin/agy",
            commandHint: "acp",
            state: "idle",
            startedAtMs: baseTime,
            lastActiveAtMs: baseTime,
            idleSinceMs: baseTime,
        })
        // 4. Dead PID record -> prune record without calling terminate
        await registry.record({
            provider: "custom-acp",
            pid: 41004,
            ownerPid: 40001,
            workspacePath: workspaceA,
            cwd: workspaceA,
            binaryPath: "/usr/local/bin/custom-acp",
            commandHint: "acp",
            state: "idle",
            startedAtMs: baseTime,
            lastActiveAtMs: baseTime,
            idleSinceMs: baseTime,
        })
        // 5. Idle process >= 24h in another workspace -> untouched during workspaceA sweep
        await registry.record({
            provider: "custom-acp",
            pid: 41005,
            ownerPid: 40001,
            workspacePath: workspaceB,
            cwd: workspaceB,
            binaryPath: "/usr/local/bin/custom-acp",
            commandHint: "acp",
            state: "idle",
            startedAtMs: baseTime,
            lastActiveAtMs: baseTime,
            idleSinceMs: baseTime,
        })

        const alivePids = new Set([40001, 41001, 41002, 41003, 41005])
        const terminatedPids: number[] = []
        const result = await manager.cleanupIdle({
            workspacePath: workspaceA,
            maxIdleMs: DEFAULT_ACP_IDLE_CLEANUP_MS,
            nowMs,
            isAlive: (pid) => alivePids.has(pid),
            verifyProcess: async (pid) => pid === 41002,
            terminatePid: async (pid) => {
                terminatedPids.push(pid)
            },
        })

        expect(terminatedPids).toEqual([41002])
        expect(result).toEqual({ removed: 3, terminated: 1 })

        const remainingPids = (await registry.list()).map((r) => r.pid).sort((a, b) => a - b)
        expect(remainingPids).toEqual([41001, 41005])

        await manager.disposeAll()
        expect(disposeOther).toHaveBeenCalledTimes(1)
    })

    it("keeps the last issued activity transition when busy and idle writes overlap", async () => {
        const rootDir = createTempDir("dline-acp-ordering-")
        const registryDir = path.join(rootDir, "registry")
        const registry = new AcpProcessRegistry(() => registryDir)
        const pid = 42001

        await registry.record({
            provider: "antigravity",
            pid,
            ownerPid: process.pid,
            workspacePath: rootDir,
            cwd: rootDir,
            binaryPath: "/usr/local/bin/agy",
            commandHint: "acp",
            state: "idle",
            startedAtMs: 1_000,
            lastActiveAtMs: 1_000,
            idleSinceMs: 1_000,
        })

        // The process pool issues both transitions without awaiting them, so acquire/release of one
        // pooled child can overlap here. The later transition must be the persisted state.
        await Promise.all([registry.markBusy(pid, 2_000), registry.markIdle(pid, 3_000)])

        expect(await registry.list()).toEqual([
            {
                version: 1,
                provider: "antigravity",
                pid,
                ownerPid: process.pid,
                workspacePath: rootDir,
                cwd: rootDir,
                binaryPath: "/usr/local/bin/agy",
                commandHint: "acp",
                state: "idle",
                startedAtMs: 1_000,
                lastActiveAtMs: 3_000,
                idleSinceMs: 3_000,
            },
        ])
    })
})
