import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { existsSync, rmSync, writeFileSync } from "node:fs"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TerminalOptions } from "vscode"
import { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import { VscodeTerminalPool } from "@/hosts/vscode/terminal/VscodeTerminalPool"
import { DefaultVscodeTerminalPoolRuntime } from "@/hosts/vscode/terminal/VscodeTerminalPoolRuntime"
import { convertClineMessageToProto, convertProtoToClineMessage } from "@/shared/proto-conversions/cline-message"
import * as shells from "@/utils/shell"
import { CommandExecutor } from "../CommandExecutor"
import { StandaloneTerminal } from "../standalone/StandaloneTerminal"
import { StandaloneTerminalProcess } from "../standalone/StandaloneTerminalProcess"

const spawn = vi.hoisted(() => vi.fn<(_shell: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => unknown>())
vi.mock("child_process", async (original) => ({ ...(await original<typeof import("child_process")>()), spawn }))

const capture = vi.hoisted(() => vi.fn(async () => ""))
vi.mock("@/hosts/vscode/terminal/get-latest-output", () => ({ getLatestTerminalOutput: capture }))
const createTerminal = vi.hoisted(() => vi.fn<(options: TerminalOptions) => unknown>())
const tabs = vi.hoisted(() => [] as { name: string }[])
const workbenchCommand = vi.hoisted(() => vi.fn())
const shellEvents = new EventEmitter()
function subscribe(event: string, listener: (entry: unknown) => void) {
    shellEvents.on(event, listener)
    return { dispose: () => shellEvents.off(event, listener) }
}
vi.mock("vscode", async () => {
    const api = await import("@/test/vscode-mock")
    return {
        ...api,
        env: { ...api.env, shell: "/bin/pwsh" },
        commands: { ...api.commands, executeCommand: workbenchCommand },
        window: {
            ...api.window,
            createTerminal,
            terminals: tabs,
            get activeTerminal() {
                return tabs[0]
            },
            onDidCloseTerminal: () => ({ dispose() {} }),
            onDidStartTerminalShellExecution: (listener: (entry: unknown) => void) => subscribe("start", listener),
            onDidEndTerminalShellExecution: (listener: (entry: unknown) => void) => subscribe("end", listener),
        },
    }
})

const cwd = process.cwd()
const request = { taskId: "history", signal: new AbortController().signal }
const pools: VscodeTerminalPool[] = []

afterEach(() => {
    for (const pool of pools.splice(0)) pool.dispose()
    createTerminal.mockReset()
    tabs.length = 0
    workbenchCommand.mockClear()
    capture.mockReset()
    spawn.mockReset()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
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
    const terminal = { name: "", processId: Promise.resolve(1), shellIntegration: { executeCommand }, dispose() {} }
    createTerminal.mockImplementation(({ name }) => {
        const tab = { ...terminal, name: name ?? "" }
        tabs.push(tab)
        return tab
    })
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
    return { manager, pool, warm, submissions, executeCommand, terminal }
}

describe("VS Code command recovery without shell integration", () => {
    function fallback() {
        vi.useFakeTimers()
        const { manager, terminal } = host()
        const commands: string[] = []
        const warnings: string[] = []
        const delivered: string[] = []
        const statuses: string[] = []
        createTerminal.mockImplementation(() => ({
            ...terminal,
            shellIntegration: undefined,
            show() {},
            sendText(text: string) {
                if (text.includes("__DLINE_INTERNAL_COMMAND_EXIT__")) commands.push(text)
            },
        }))
        const executor = new CommandExecutor(
            {
                cwd,
                workspaceRoots: [],
                taskId: "fallback",
                ulid: "fixture",
                terminalExecutionMode: "vscodeTerminal",
                terminalManager: manager,
                terminalConfiguration: {
                    ...manager.getConfiguration(),
                    defaultTerminalProfile: process.platform === "win32" ? "powershell-legacy" : "default",
                },
            },
            {
                async say(say, text) {
                    if (say === "shell_integration_warning" || say === "shell_integration_warning_with_suggestion") {
                        warnings.push(say)
                        const wire = convertClineMessageToProto({ type: "say", ts: Date.now(), say, text })
                        delivered.push(convertProtoToClineMessage(wire).say ?? "")
                    }
                    return undefined
                },
                ask: vi.fn(),
                getClineMessages: () => [],
                updateClineMessage: vi.fn(),
                updateBackgroundCommandState: vi.fn(),
                addToUserMessageContent: vi.fn(),
                updateCommandActivity: (_, patch) => {
                    if (patch.status) statuses.push(patch.status)
                },
            },
        )
        const run = async (exitCode?: number, suppressUserInteraction = false) => {
            capture.mockImplementationOnce(async () => {
                const echo = commands.at(-1) ?? ""
                const marker = echo.match(/__DLINE_INTERNAL_COMMAND_EXIT__[\w-]+:/)?.[0]
                const last = exitCode === undefined ? "__DLINE_INTERNAL_COMMAND_EXIT__other:0" : `${marker}${exitCode}`
                return `earlier scrollback\r\nPS> ${echo}\r\nvisible\r\n${last}\r\nPS>`
            })
            const result = executor.execute("work", 30, { synchronous: true, suppressUserInteraction })
            await vi.advanceTimersByTimeAsync(10_000)
            return result
        }
        return { run, commands, statuses, warnings, delivered, executor }
    }

    it.each([0, 7])("recovers only this submission's output and exit code %i without an extra warning", async (code) => {
        const { run, commands, statuses, warnings, executor } = fallback()
        try {
            const result = await run(code)
            expect(commands).toHaveLength(1)
            expect(result.exitCode).toBe(code)
            expect(statuses).toEqual([code === 0 ? "completed" : "failed"])
            expect(result.result).toContain("visible")
            expect(result.result).not.toMatch(/earlier scrollback|PS>|__DLINE_INTERNAL_COMMAND_EXIT__/)
            expect(warnings).toEqual([])
        } finally {
            await executor.dispose()
        }
    })

    it("keeps the verified status but never returns unrelated output without the wrapper echo", async () => {
        const { commands, warnings, executor } = fallback()
        try {
            capture.mockImplementationOnce(async () => {
                const marker = commands[0].match(/__DLINE_INTERNAL_COMMAND_EXIT__[\w-]+:/)?.[0]
                return `earlier scrollback\r\n${marker}7`
            })
            const result = executor.execute("work", 30)
            await vi.advanceTimersByTimeAsync(10_000)
            const outcome = await result
            expect(outcome.exitCode).toBe(7)
            expect(outcome.result).not.toContain("earlier scrollback")
            expect(warnings).toEqual(["shell_integration_warning"])
        } finally {
            await executor.dispose()
        }
    })

    it("does not capture the terminal or report a warning after cancellation", async () => {
        const { commands, statuses, warnings, executor } = fallback()
        try {
            const result = executor.execute("work", 30, { functionId: "cancel-me" })
            await vi.advanceTimersByTimeAsync(4500)
            expect(commands).toHaveLength(1)
            const cancellation = executor.cancelCommandByFunctionId("cancel-me")
            await vi.advanceTimersByTimeAsync(5000)
            expect((await cancellation).cancelled).toBe(true)
            expect((await result).userRejected).toBe(true)
            expect(statuses.at(-1)).toBe("cancelled")
            expect(capture).not.toHaveBeenCalled()
            expect(warnings).toEqual([])
        } finally {
            await executor.dispose()
        }
    })

    it("counts only visible capture failures and preserves the hourly suggestion through message delivery", async () => {
        const { run, statuses, warnings, delivered, executor } = fallback()
        const warning = "shell_integration_warning"
        const suggestion = "shell_integration_warning_with_suggestion"
        try {
            await run(0)
            await run(undefined, true)
            const unverified = await run()
            expect(unverified.exitCode).toBeUndefined()
            expect(statuses.at(-1)).toBe("failed")
            expect(unverified.result).not.toContain("earlier scrollback")
            expect(warnings).toEqual([warning])
            await run()
            await run()
            await run()
            expect(warnings).toEqual([warning, warning, suggestion, warning])
            expect(delivered).toEqual(warnings)
            await vi.advanceTimersByTimeAsync(3_600_000)
            await run()
            await run()
            await run()
            expect(delivered.slice(-3)).toEqual([warning, warning, suggestion])
        } finally {
            await executor.dispose()
        }
    })
})

describe("automation terminal history", () => {
    it.each([
        "powershell",
        shells.WINDOWS_POWERSHELL_7_PATH,
        shells.WINDOWS_POWERSHELL_LEGACY_PATH,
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
        const result = await promisify(execFile)(shells.WINDOWS_POWERSHELL_LEGACY_PATH, args, {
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

    it.runIf(process.platform === "win32")("accepts a wrapped PowerShell setup only after the owning terminal ends", async () => {
        const { manager, terminal } = host()
        const profileId = "powershell-legacy"
        const launch = { workspaceRoot: cwd, profileId, environmentFingerprint: "wrapped-setup" }
        manager.configure({ ...manager.getConfiguration(), defaultTerminalProfile: profileId })
        let root = ""
        const tab = {
            ...terminal,
            sendText(line: string) {
                root = createTerminal.mock.calls[0][0].env!.DLINE_STATUS_ROOT!
                writeFileSync(root, "", { flag: "wx" })
                shellEvents.emit("end", { terminal, execution: { commandLine: { value: line } }, exitCode: 0 })
            },
        }
        createTerminal.mockReturnValue(tab)
        const acquired = manager.getOrCreateTerminal(cwd, launch, request)
        try {
            await vi.waitFor(() => expect(root).toBeTruthy())
            expect(existsSync(root)).toBe(true)
            shellEvents.emit("end", { terminal: tab, execution: { commandLine: { value: "" } }, exitCode: 0 })
            await acquired
            expect(existsSync(root)).toBe(false)
            expect(createTerminal).toHaveBeenCalledOnce()
        } finally {
            if (root) rmSync(root, { force: true })
        }
    })

    it("captures only the matching Bash execution when the host omits the first input column", async () => {
        const { manager, terminal, submissions } = host()
        manager.configure({
            ...manager.getConfiguration(),
            defaultTerminalProfile: process.platform === "win32" ? "git-bash" : "bash",
        })
        const sent: string[] = []
        const tab = { ...terminal, sendText: (line: string) => sent.push(line) }
        createTerminal.mockReturnValue(tab)
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        const command = "printf visible; (exit 7)"
        const running = manager.runCommand(info, command)
        const lines: string[] = []
        running.on("line", (line) => lines.push(line))
        await running.started
        expect(sent).toHaveLength(1)
        const previous = {
            commandLine: { value: command.slice(1) },
            async *read() {
                yield "wrong\r\n"
            },
        }
        shellEvents.emit("start", { terminal: tab, execution: previous })
        const execution = {
            commandLine: { value: sent[0].slice(1) },
            async *read() {
                yield "visible\r\n"
                shellEvents.emit("end", { terminal: tab, execution, exitCode: 7 })
            },
        }
        shellEvents.emit("start", { terminal: tab, execution })
        shellEvents.emit("end", { terminal: tab, execution: previous, exitCode: 0 })
        await running
        expect(lines.filter(Boolean)).toEqual(["visible"])
        expect(running.getCompletionDetails?.().exitCode).toBe(7)
        expect(submissions).not.toContain(command)
    })

    it("delivers short Bash output when the command line is finalized only at execution end", async () => {
        const { manager, terminal } = host()
        manager.configure({
            ...manager.getConfiguration(),
            defaultTerminalProfile: process.platform === "win32" ? "git-bash" : "bash",
        })
        const tab = { ...terminal, sendText: vi.fn() }
        createTerminal.mockReturnValue(tab)
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        const command = `node -e "console.log('first'); console.log('last')"`
        const result = manager.runCommand(info, command)
        const lines: string[] = []
        result.on("line", (line) => lines.push(line))
        await result.started
        let ended = false
        const execution = {
            commandLine: { value: "" },
            read() {
                const available = !ended
                return (async function* () {
                    if (available) yield "first\r\nlast\r\n"
                })()
            },
        }
        shellEvents.emit("start", { terminal: tab, execution })
        expect(lines).toEqual([])
        ended = true
        execution.commandLine.value = command
        shellEvents.emit("end", { terminal: tab, execution, exitCode: 0 })
        await expect(result).resolves.toBeUndefined()
        expect(lines.filter(Boolean)).toEqual(["first", "last"])
        expect(result.getCompletionDetails?.().exitCode).toBe(0)
        expect(tab.sendText).toHaveBeenCalledOnce()
    })

    const bash = process.platform === "win32" ? process.env.DLINE_TEST_BASH : "/bin/bash"
    it.runIf(bash)("binds wrapped Bash lines by session and submission even when the exit precedes output delivery", async () => {
        const { manager, terminal } = host()
        const profileId = "bash"
        vi.spyOn(shells, "getShellForProfile").mockReturnValue("/bin/bash")
        manager.configure({ ...manager.getConfiguration(), defaultTerminalProfile: profileId })
        const sent: string[] = []
        const runBash = (text: string) => {
            const { env } = createTerminal.mock.calls[0][0]
            const run = promisify(execFile)(bash!, ["--noprofile", "--norc"], {
                cwd: process.env.DLINE_DIR,
                env: { ...process.env, ...env, HOME: process.env.DLINE_DIR },
                timeout: 5_000,
            })
            run.child.stdin?.end(`${text}\n`)
            return run
        }
        let setup = ""
        const tab = {
            ...terminal,
            sendText(line: string) {
                if (setup) {
                    sent.push(line)
                    return
                }
                setup = line.slice(0, line.lastIndexOf(";"))
                void runBash(line).then(() => shellEvents.emit("end", { terminal: tab, exitCode: 0 }))
            },
        }
        createTerminal.mockReturnValue(tab)
        const launch = { workspaceRoot: cwd, profileId, environmentFingerprint: "wrapped" }
        const command = `printf '%s\\n' '${"123456789".repeat(12)}'; (exit 7)`
        let previous: unknown
        for (const width of [60, 86, 0]) {
            const info = await manager.getOrCreateTerminal(cwd, launch, request)
            const result = manager.runCommand(info, command)
            const lines: string[] = []
            result.on("line", (line) => lines.push(line))
            await result.started
            const line = sent.at(-1)!
            const output = runBash(`${setup}\n${line}`).catch((error: { code: number; stdout: string }) => {
                expect(error.code).toBe(7)
                return { stdout: error.stdout }
            })
            const root = createTerminal.mock.calls[0][0].env?.DLINE_BASH_SESSION
            expect(root).toBeTruthy()
            const unrelated = {
                commandLine: { value: width === 60 ? line : "exit 7" },
                async *read() {
                    yield "unrelated\r\n"
                },
            }
            shellEvents.emit("start", { terminal: tab, execution: unrelated })
            shellEvents.emit("end", { terminal: tab, execution: unrelated, exitCode: 0 })
            const proof = `${root}.${sent.length}.log`
            if (width === 60) {
                await output
                await vi.waitFor(() => expect(existsSync(proof)).toBe(false))
            }
            if (previous) {
                shellEvents.emit("start", { terminal: tab, execution: previous })
                shellEvents.emit("end", { terminal: tab, execution: previous, exitCode: 0 })
            }
            const execution = {
                commandLine: { value: width === 60 ? line.slice(-width) : line.trim().slice(0, width) },
                async *read() {
                    const { stdout } = await output
                    const data = width ? stdout : stdout.replace("\x07", "\x1b\\")
                    yield `stale prompt\r\n${data.slice(0, 8)}`
                    yield data.slice(8, -20)
                    yield data.slice(-20)
                },
            }
            shellEvents.emit("start", { terminal: tab, execution })
            shellEvents.emit("end", { terminal: tab, execution, exitCode: 7 })
            await Promise.all([result, output])
            previous = execution
            expect(existsSync(proof)).toBe(false)
            expect(lines.filter(Boolean)).toEqual(["123456789".repeat(12)])
            expect(result.getCompletionDetails?.().exitCode).toBe(7)
        }
        expect(sent).toHaveLength(3)
        expect(createTerminal).toHaveBeenCalledOnce()
    })

    it.runIf(bash)("reports each full Bash command to shell integration but retains none at the prompt", async () => {
        const { warm, submissions } = host()
        const options = await warm("/bin/bash")
        const child = promisify(execFile)(bash!, ["--noprofile", "--norc", "--noediting", "-i"], {
            cwd: process.env.DLINE_DIR,
            env: { ...process.env, ...options.env, HOME: process.env.DLINE_DIR, INPUTRC: "/dev/null", PS1: "" },
            timeout: 5_000,
        })
        // The host arms its DEBUG hook in PROMPT_COMMAND and samples history only at the next command's start.
        const first = `report '${"0123456789".repeat(14)}'; (exit 7)`
        const second = "report; (exit 0)"
        child.child.stdin?.end(
            [
                "HISTCONTROL=ignoreboth; __vsc_history_verify=0; exec 3>&1",
                `report() { if [[ $__vsc_history_verify == 1 ]]; then echo "$captured"; else echo partial; fi; }`,
                `prompt() { echo status:$?; armed=1; }`,
                `capture() { if [[ $armed == 1 ]]; then armed=0; captured=$(builtin history 1); fi; }`,
                `trap capture DEBUG; PROMPT_COMMAND=prompt; PS1='$(echo prompt:$HISTFILE:$(builtin history 1) >&3)'`,
                submissions[0],
                first,
                second,
                "exit",
                "",
            ].join("\n"),
        )
        const { stdout } = await child
        expect(
            stdout
                .trim()
                .split(/\r?\n/)
                .slice(-6)
                .map((line) => line.replace(/^\s*\d+\s+/, "")),
        ).toEqual([first, "status:7", "prompt:/dev/null:", second, "status:0", "prompt:/dev/null:"])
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

    it("isolates task shells, command lists and output even with identical launch settings", async () => {
        const { manager, pool } = host()
        const other = new VscodeTerminalManager(pool)
        const launch = { workspaceRoot: cwd, profileId: "default", environmentFingerprint: "fixture" }
        const first = await manager.getOrCreateTerminal(cwd, launch, request)
        await manager.runCommand(first, "work", { completionMarkerToken: "fixture" })
        expect(manager.getTerminals(false)).toEqual([{ id: first.id, lastCommand: "work" }])
        const second = await other.getOrCreateTerminal(cwd, launch, { ...request, taskId: "other" })
        expect(second.id).not.toBe(first.id)
        expect(second.terminal).not.toBe(first.terminal)
        expect(first.terminal.name).toBe("Dline history")
        expect(second.terminal.name).toBe("Dline other")
        expect(other.getUnretrievedOutput(first.id)).toBe("")
        expect(workbenchCommand).not.toHaveBeenCalled()
        expect(manager.getTerminals(true)).toEqual([])
        await other.runCommand(second, "work", { completionMarkerToken: "fixture" })
        expect(manager.getTerminals(false)).toEqual([])
        expect(other.getTerminals(false)).toEqual([{ id: second.id, lastCommand: "work" }])
        expect(manager.getUnretrievedOutput(second.id)).toBe("")
    })

    it("replaces only the idle automation shell when a user terminal is active", async () => {
        const { manager, pool } = host()
        const launch = { workspaceRoot: cwd, profileId: "default", environmentFingerprint: "fixture" }
        const first = await manager.getOrCreateTerminal(cwd, launch, request)
        expect(createTerminal.mock.calls[0][0].name).toBe("Dline history")
        await manager.runCommand(first, "work", { completionMarkerToken: "fixture" })
        const user = { name: "user shell" }
        tabs.unshift(user)
        const other = new VscodeTerminalManager(pool)
        const next = await other.getOrCreateTerminal(cwd, launch, { ...request, taskId: "next" })
        expect(next.id).not.toBe(first.id)
        expect(next.terminal.name).toBe("Dline next")
        expect(user.name).toBe("user shell")
        expect(workbenchCommand).not.toHaveBeenCalled()
        await other.releaseUnused(next)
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
