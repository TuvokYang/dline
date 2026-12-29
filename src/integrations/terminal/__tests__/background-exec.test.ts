import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { join, resolve } from "node:path"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { buildShellEnvironmentCommand } from "../shell-environment"
import { BackgroundShellPool } from "../standalone/BackgroundShellPool"
import type { startStandby } from "../standalone/ShellStandby"
import { StandaloneTerminalManager } from "../standalone/StandaloneTerminalManager"
import type { TerminalInfo, TerminalOutputStream } from "../types"

vi.mock("@services/telemetry", () => ({ telemetryService: { captureTerminalExecution: vi.fn() } }))

const windows = process.platform === "win32"
const profile = windows ? "powershell-legacy" : "bash"
const probe = windows
    ? `Write-Output "probe:$PID|$($PWD.Path)|$env:DLINE_TEST_VALUE|$env:DLINE_TEST_REMOVE"; [Console]::Error.WriteLine('diagnostic'); exit 7`
    : `printf 'probe:%s|%s|%s|%s\\n' "$$" "$PWD" "$DLINE_TEST_VALUE" "$DLINE_TEST_REMOVE"; printf 'diagnostic\\n' >&2; exit 7`

function alive(pid: number): boolean {
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error
        return false
    }
}

async function ready(pool: BackgroundShellPool) {
    await vi.waitFor(() => expect(pool.readyPids()).toHaveLength(3), { timeout: 10_000 })
    const pids = pool.readyPids()
    expect(new Set(pids).size).toBe(3)
    expect(pids.every(alive)).toBe(true)
    return pids
}

async function run(manager: StandaloneTerminalManager, info: TerminalInfo, command: string) {
    const stdout: string[] = []
    const stderr: string[] = []
    const running = manager.runCommand(info, command)
    running.on("line", (line: string, stream: TerminalOutputStream) => {
        if (line) (stream === "stderr" ? stderr : stdout).push(line)
    })
    const pid = await info.terminal.processId
    await running
    return { pid, stdout, stderr, code: running.getCompletionDetails?.().exitCode }
}

describe("backgroundExec process ownership", () => {
    let pool: BackgroundShellPool
    let root: string
    const managers: StandaloneTerminalManager[] = []
    function connect() {
        // The cancellation fixture runs only a shell builtin, with no subprocesses.
        const manager = new StandaloneTerminalManager(
            {
                getProcessList: async (pid) => [{ pid, ppid: process.pid, name: "powershell" }],
            },
            pool,
        )
        managers.push(manager)
        manager.configure({ ...manager.getConfiguration(), defaultTerminalProfile: profile })
        manager.setBackgroundMode(true)
        return manager
    }

    beforeEach(async () => {
        const base = resolve("tmp", "test-result")
        await mkdir(base, { recursive: true })
        root = await mkdtemp(join(base, "background-exec-"))
        vi.stubEnv("DLINE_TEST_REMOVE", "inherited")
        pool = new BackgroundShellPool()
    })
    afterEach(async () => {
        await Promise.all(managers.splice(0).map((manager) => manager.disposeAsync()))
        await pool.dispose()
        vi.unstubAllEnvs()
        await rm(root, { recursive: true, force: true })
    })

    it("dispatches three concurrent commands to existing PIDs across tasks and replaces each one", async () => {
        const first = connect()
        const second = connect()
        const initial = await ready(pool)
        const owners = [first, second, first]
        const jobs = await Promise.all(
            owners.map(async (manager, index) => {
                const cwd = join(root, `dir '${index} [value]`)
                await mkdir(cwd)
                const value = `值 '${index}' $HOME ; &`
                const info = await manager.getOrCreateTerminal(
                    cwd,
                    { configurationId: `config-${index}`, environment: { DLINE_TEST_VALUE: value, DLINE_TEST_REMOVE: null } },
                    { taskId: `task-${index}`, signal: new AbortController().signal },
                )
                expect(info.terminal.name).toBe(`Dline task-${index}`)
                return { manager, cwd, info, value }
            }),
        )
        expect(jobs[0].info.id).not.toBe(jobs[2].info.id)
        const results = await Promise.all(jobs.map(({ manager, info }) => run(manager, info, probe)))
        expect(new Set(results.map(({ pid }) => pid))).toEqual(new Set(initial))
        for (const [index, { pid, code, stdout, stderr }] of results.entries()) {
            expect(stdout).toEqual([`probe:${pid}|${jobs[index].cwd}|${jobs[index].value}|`])
            expect(stderr).toEqual(["diagnostic"])
            expect(code).toBe(7)
        }
        expect(process.env.DLINE_TEST_REMOVE).toBe("inherited")
        const replacement = await ready(pool)
        expect(replacement.some((pid) => initial.includes(pid))).toBe(false)
        await first.disposeAsync()
        expect(pool.readyPids()).toEqual(replacement)
        const next = await second.getOrCreateTerminal(
            root,
            { configurationId: "config-1" },
            { taskId: "next", signal: new AbortController().signal },
        )
        expect(next.id).not.toBe(jobs[1].info.id)
        expect(next.terminal).not.toBe(jobs[1].info.terminal)
        expect(jobs[1].info.terminal.name).toBe("Dline task-1")
        expect(next.terminal.name).toBe("Dline next")
        expect(next.lastCommand).toBe("")
        const clean = await run(second, next, probe)
        expect(replacement).toContain(clean.pid)
        expect(clean.stdout).toEqual([`probe:${clean.pid}|${root}||inherited`])
        const final = await ready(pool)
        await second.disposeAsync()
        expect(final.some(alive)).toBe(false)
        expect(initial.some(alive)).toBe(false)
    }, 30_000)

    it.runIf(windows)(
        "preserves the final command status in warm and cold PowerShell processes",
        async () => {
            const manager = connect()
            const warm = await ready(pool)
            const execute = async (command: string) => {
                const script = buildShellEnvironmentCommand({ command, profile, diagnosticsPath: "", terminateShell: true })
                return run(manager, await manager.getOrCreateTerminal(root), script)
            }
            const failure = 'node -e "process.exit(7)"'
            const failed = await execute(`${failure} # trailing comment`)
            expect(warm).toContain(failed.pid)
            expect(failed.code).toBe(7)
            const recovered = await execute(`${failure}; Write-Output recovered`)
            expect(recovered.code).toBe(0)
            expect(recovered.stdout).toEqual(["recovered"])
            expect((await execute("Write-Error failed")).code).toBe(1)

            manager.configure({ ...manager.getConfiguration(), terminalReuseEnabled: false })
            expect((await execute(failure)).code).toBe(7)
        },
        30_000,
    )

    it("keeps two same-task shells live in the same directory and terminates only the selected process", async () => {
        const manager = connect()
        await ready(pool)
        const owner = { taskId: "same", signal: new AbortController().signal }
        const terminals = await Promise.all([1, 2].map(() => manager.getOrCreateTerminal(root, undefined, owner)))
        const commands = terminals.map((info) =>
            manager.runCommand(info, windows ? "Start-Sleep -Seconds 30" : "while :; do :; done"),
        )
        try {
            const pids = await Promise.all(terminals.map((info) => info.terminal.processId))
            expect(new Set(pids).size).toBe(2)
            expect(pids.every((pid) => pid !== undefined && alive(pid))).toBe(true)
            await commands[0].terminate?.()
            await commands[0]
            expect(alive(pids[0]!)).toBe(false)
            expect(alive(pids[1]!)).toBe(true)
            expect(manager.getTerminals(true).map(({ id }) => id)).toEqual([terminals[1].id])
        } finally {
            await Promise.all(commands.map((command) => command.terminate?.()))
            await Promise.allSettled(commands)
        }
    }, 30_000)

    it("cancels before dispatch and during silent work, then drains on opt-out", async () => {
        const manager = connect()
        const initial = await ready(pool)
        const signal = AbortSignal.abort()
        await expect(manager.getOrCreateTerminal(root, undefined, { taskId: "test", signal })).rejects.toMatchObject({
            name: "AbortError",
        })
        expect(pool.readyPids()).toEqual(initial)
        const info = await manager.getOrCreateTerminal(root)
        const running = manager.runCommand(info, windows ? "Start-Sleep -Seconds 60" : "while :; do :; done")
        const pid = await info.terminal.processId
        expect(initial).toContain(pid)
        await running.terminate?.()
        await running
        expect(alive(pid!)).toBe(false)
        const replacement = await ready(pool)
        manager.configure({ ...manager.getConfiguration(), terminalReuseEnabled: false })
        await vi.waitFor(() => expect(replacement.some(alive)).toBe(false))
        expect(pool.readyPids()).toEqual([])
        const cold = await run(manager, await manager.getOrCreateTerminal(root), probe)
        expect(cold.code).toBe(7)
        expect(cold.stdout).toEqual([`probe:${cold.pid}|${root}||inherited`])
        expect(pool.readyPids()).toEqual([])
    }, 30_000)

    it("replaces a dead standby without replaying work and can close during refill", async () => {
        const manager = connect()
        const before = await ready(pool)
        process.kill(before[0], "SIGKILL")
        await vi.waitFor(() => expect(pool.readyPids()).not.toContain(before[0]))
        const after = await ready(pool)
        expect(after).toEqual(expect.arrayContaining(before.slice(1)))
        const work = run(manager, await manager.getOrCreateTerminal(root), probe)
        await pool.dispose()
        expect((await work).code).toBe(7)
        expect(after.some(alive)).toBe(false)
    }, 30_000)

    it("falls back once when bootstrap fails and cancels the pending retry at shutdown", async () => {
        const start = vi.fn<typeof startStandby>(() => {
            throw new Error("unavailable")
        })
        pool = new BackgroundShellPool(start)
        const manager = connect()
        await vi.waitFor(() => expect(start).toHaveBeenCalled())
        const result = await run(manager, await manager.getOrCreateTerminal(root), probe)
        expect(result.code).toBe(7)
        expect(result.stdout).toEqual([`probe:${result.pid}|${root}||inherited`])
        await manager.disposeAsync()
        expect(pool.readyPids()).toEqual([])
        expect(start.mock.calls.length).toBeLessThanOrEqual(4)
    })

    it.runIf(windows)(
        "uses the Windows worker for cmd without routing through PowerShell",
        async () => {
            const manager = connect()
            manager.configure({ ...manager.getConfiguration(), defaultTerminalProfile: "cmd" })
            const pids = await ready(pool)
            const result = await run(manager, await manager.getOrCreateTerminal(root), "echo standby-cmd & exit /b 9")
            expect(pids).toContain(result.pid)
            expect(result.stdout).toEqual(["standby-cmd"])
            expect(result.code).toBe(9)
        },
        15_000,
    )
})
