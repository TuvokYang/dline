import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TerminalOptions } from "vscode"
import { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import { VscodeTerminalPool } from "@/hosts/vscode/terminal/VscodeTerminalPool"
import { DefaultVscodeTerminalPoolRuntime } from "@/hosts/vscode/terminal/VscodeTerminalPoolRuntime"
import { WINDOWS_POWERSHELL_7_PATH, WINDOWS_POWERSHELL_LEGACY_PATH } from "@/utils/shell"
import { StandaloneTerminal } from "../standalone/StandaloneTerminal"
import { StandaloneTerminalProcess } from "../standalone/StandaloneTerminalProcess"

const spawn = vi.hoisted(() => vi.fn<(_shell: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => unknown>())
vi.mock("child_process", async (original) => ({ ...(await original<typeof import("child_process")>()), spawn }))

vi.mock("@/hosts/vscode/terminal/get-latest-output", () => ({ getLatestTerminalOutput: async () => "" }))
const createTerminal = vi.hoisted(() => vi.fn<(options: TerminalOptions) => unknown>())
vi.mock("vscode", async () => {
    const api = await import("@/test/vscode-mock")
    return {
        ...api,
        env: { ...api.env, shell: "/bin/pwsh" },
        window: { ...api.window, createTerminal, onDidCloseTerminal: () => ({ dispose() {} }) },
    }
})

const cwd = process.cwd()
const request = { taskId: "history", signal: new AbortController().signal }
const pools: VscodeTerminalPool[] = []

afterEach(() => {
    for (const pool of pools.splice(0)) pool.dispose()
    createTerminal.mockReset()
    spawn.mockReset()
    vi.unstubAllEnvs()
    vi.useRealTimers()
})

function host() {
    const submissions: string[] = []
    const executeCommand = vi.fn((line: string) => {
        submissions.push(line)
        return {
            async *read(): AsyncIterable<string> {
                yield line === "work" ? "visible\r\n__DLINE_INTERNAL_COMMAND_EXIT__fixture:7\r\n" : "internal\r\n"
            },
        }
    })
    const terminal = { processId: Promise.resolve(1), shellIntegration: { executeCommand }, dispose() {} }
    createTerminal.mockReturnValue(terminal)
    const pool = new VscodeTerminalPool(new DefaultVscodeTerminalPoolRuntime(), { targetStandby: 1, maxGlobalTerminals: 1 })
    pools.push(pool)
    const manager = new VscodeTerminalManager(pool)
    const warm = async (shellPath: string, environment: Record<string, string | null> = {}) => {
        await pool.ensureWarm({
            cwd,
            workspaceRoot: cwd,
            profileId: "fixture",
            shellPath,
            environmentFingerprint: "fixture",
            createLaunchConfiguration: () => ({ environment, initializationCommand: "startup" }),
        })
        return createTerminal.mock.calls[0][0]
    }
    return { manager, warm, submissions, executeCommand, terminal }
}

describe("automation terminal history", () => {
    it.each([
        "powershell",
        WINDOWS_POWERSHELL_7_PATH,
        WINDOWS_POWERSHELL_LEGACY_PATH,
    ])("prepares %s before project startup without overriding the shell arguments", async (path) => {
        const { warm, submissions } = host()
        const options = await warm(path, { TOOLCHAIN: "local" })
        expect(options.shellArgs).toBeUndefined()
        expect(options.shellPath).toBe(path)
        expect(options.env).toMatchObject({ DLINE_ACTIVE: "true", TOOLCHAIN: "local" })
        expect(submissions).toEqual([expect.stringMatching(/Set-PSReadLineOption/), "startup"])
    })

    it.runIf(process.platform === "win32")("applies only available editor options in a profile-free test process", async () => {
        const { warm, submissions } = host()
        await warm("powershell")
        const [setup] = submissions
        // The test function replaces the editor, never loading PSReadLine or accessing its files.
        const script = `
$PSModuleAutoLoadingPreference = 'None'
$ErrorActionPreference = 'Stop'
function Set-PSReadLineOption {
    [CmdletBinding()] param([string]$HistorySaveStyle, [scriptblock]$AddToHistoryHandler)
    if ($HistorySaveStyle) { "save:$HistorySaveStyle" }
    if ($AddToHistoryHandler) { "keep:$(& $AddToHistoryHandler 'fixture')" }
}
${setup}
function Set-PSReadLineOption {
    [CmdletBinding()] param([string]$HistorySaveStyle)
    "legacy:$HistorySaveStyle"
}
${setup}
function Get-Command { return $null }
${setup}
'finished'`
        const args = [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(script, "utf16le").toString("base64"),
        ]
        const result = await promisify(execFile)(WINDOWS_POWERSHELL_LEGACY_PATH, args, {
            cwd: process.env.DLINE_DIR,
            timeout: 5_000,
        })
        expect(result.stderr).toBe("")
        expect(result.stdout.trim().split(/\r?\n/)).toEqual(["save:SaveNothing", "keep:False", "legacy:SaveNothing", "finished"])
    })

    it("isolates a cold shell without a workspace and keeps the command's own output and status", async () => {
        const { manager, submissions } = host()
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        const command = manager.runCommand(info, "work", { completionMarkerToken: "fixture" })
        const lines: string[] = []
        command.on("line", (line) => lines.push(line))
        await command
        expect(submissions).toEqual([expect.stringMatching(/Set-PSReadLineOption/), "work"])
        expect(command.getCompletionDetails?.().exitCode).toBe(7)
        expect(lines.join("\n")).toContain("visible")
        expect(lines.join("\n")).not.toContain("internal")
    })

    it.each([
        ["/bin/bash", /set \+o history/],
        ["C:\\Program Files\\Git\\bin\\bash.exe", /set \+o history/],
        ["/bin/zsh", /unset HISTFILE && SAVEHIST=0/],
    ] as const)("isolates %s before and after the interactive profile", async (path, setup) => {
        vi.stubEnv("HISTFILE", "inherited")
        const { warm, submissions } = host()
        const environment = Object.freeze({ HISTFILE: "project", TOOLCHAIN: "configured" })
        const options = await warm(path, environment)
        expect(options.env).toMatchObject({ HISTFILE: "/dev/null", TOOLCHAIN: "configured" })
        expect(submissions).toEqual([expect.stringMatching(setup), "startup"])
        expect(process.env.HISTFILE).toBe("inherited")
    })

    it("passes the null device into WSL without assuming the distro shell or dropping other mappings", async () => {
        const { warm, submissions } = host()
        const options = await warm("C:\\Windows\\System32\\wsl.exe", { WSLENV: "SDK/p:HISTFILE/p:FLAGS/u" })
        expect(options.env).toMatchObject({ HISTFILE: "/dev/null", WSLENV: "SDK/p:FLAGS/u:HISTFILE/u" })
        expect(submissions).toEqual(["startup"])
    })

    it.each(["cmd.exe", "/opt/custom-bash", "pwsh-wrapper"])("does not send foreign syntax to %s", async (path) => {
        const { warm, submissions } = host()
        const options = await warm(path)
        expect(options.env).toEqual({ DLINE_ACTIVE: "true" })
        expect(submissions).toEqual(["startup"])
    })

    it("redirects standalone Bash only in the child's environment and leaves the payload intact", async () => {
        vi.stubEnv("HISTFILE", "inherited")
        const child = Object.assign(new EventEmitter(), { stdout: new EventEmitter(), stderr: new EventEmitter(), pid: 1234 })
        spawn.mockReturnValue(child)
        const terminal = new StandaloneTerminal({ shellPath: "/bin/bash", environment: { HISTFILE: null, SDK: "test" } })
        const running = new StandaloneTerminalProcess().run(terminal, "work")
        child.emit("close", 0)
        await running
        const [shell, args, options] = spawn.mock.calls[0]
        expect(shell).toBe("/bin/bash")
        expect(args).toEqual(["-l", "-c", "work"])
        expect(options.env.HISTFILE).toBe("/dev/null")
        expect(options.env.SDK).toBe("test")
        expect(process.env.HISTFILE).toBe("inherited")
    })

    it("submits separate lines after a single integration wait on a fallback shell", async () => {
        vi.useFakeTimers()
        const { manager, terminal } = host()
        const sendText = vi.fn()
        createTerminal.mockReturnValue({ ...terminal, shellIntegration: undefined, sendText })
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        const command = manager.runCommand(info, "work")
        await vi.advanceTimersByTimeAsync(manager.getConfiguration().shellIntegrationTimeout + 1)
        expect(sendText.mock.calls).toEqual([
            [expect.stringMatching(/Set-PSReadLineOption/), true],
            ["work", true],
        ])
        await vi.advanceTimersByTimeAsync(3000)
        await command
    })

    it("continues after a failed setup but propagates an actual command error", async () => {
        const { manager, executeCommand } = host()
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        executeCommand.mockImplementationOnce(() => {
            throw new Error("setup failed")
        })
        executeCommand.mockImplementationOnce(() => {
            throw new Error("work failed")
        })
        await expect(manager.runCommand(info, "work")).rejects.toThrow("work failed")
        expect(executeCommand.mock.calls).toEqual([[expect.stringMatching(/Set-PSReadLineOption/)], ["work"]])
    })

    it("never starts cancelled work after a stalled history reader times out", async () => {
        vi.useFakeTimers()
        const { manager, executeCommand } = host()
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        executeCommand.mockReturnValueOnce({
            async *read() {
                yield "waiting"
                await new Promise(() => {})
            },
        })
        const command = manager.runCommand(info, "work")
        await vi.advanceTimersByTimeAsync(100)
        await command.terminate?.()
        await vi.advanceTimersByTimeAsync(3000)
        await command
        expect(executeCommand.mock.calls).toEqual([[expect.stringMatching(/Set-PSReadLineOption/)]])
    })

    it.each([
        {
            name: "output and shell end in the first read",
            chunks: ["start\r\nend\r\n__DLINE_INTERNAL_COMMAND_EXIT__fixture:0\r\n\x1b]633;D;0\x07"],
            output: ["start", "end"],
            exitCode: 0,
        },
        {
            name: "a split leading marker with a nonzero status",
            chunks: ["__", "DLINE_INTERNAL_COMMAND_EXIT__fixture:7\r\n"],
            output: [],
            exitCode: 7,
        },
    ])("preserves $name on a prepared terminal", async ({ chunks, output, exitCode }) => {
        const { manager, executeCommand } = host()
        const launch = { workspaceRoot: cwd, profileId: "default", environmentFingerprint: "fixture" }
        const info = await manager.getOrCreateTerminal(cwd, launch, request)
        executeCommand.mockReturnValueOnce({
            async *read() {
                yield* chunks
            },
        })
        const lines: string[] = []
        const command = manager.runCommand(info, "work", { completionMarkerToken: "fixture" })
        command.on("line", (line) => lines.push(line))
        await command
        expect(command.getCompletionDetails?.().exitCode).toBe(exitCode)
        expect(lines.filter(Boolean)).toEqual(output)
    })

    it("does not repeat preparation on a leased or reused shell", async () => {
        const { manager, submissions } = host()
        const launch = { workspaceRoot: cwd, profileId: "default", environmentFingerprint: "fixture" }
        const first = await manager.getOrCreateTerminal(cwd, launch, request)
        await manager.runCommand(first, "work", { completionMarkerToken: "fixture" })
        const second = await manager.getOrCreateTerminal(cwd, launch, request)
        expect(second.id).toBe(first.id)
        await manager.runCommand(second, "work", { completionMarkerToken: "fixture" })
        expect(submissions).toEqual([expect.stringMatching(/Set-PSReadLineOption/), "work", "work"])
    })
})
