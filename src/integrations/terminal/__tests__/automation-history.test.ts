import { execFile } from "node:child_process"
import { EventEmitter } from "node:events"
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { promisify } from "node:util"
import { afterEach, describe, expect, it, vi } from "vitest"
import type { TerminalOptions } from "vscode"
import { openTerminalPanel } from "@/hosts/vscode/hostbridge/workspace/openTerminalPanel"
import { VscodeTerminalManager } from "@/hosts/vscode/terminal/VscodeTerminalManager"
import { VscodeTerminalPool } from "@/hosts/vscode/terminal/VscodeTerminalPool"
import { DefaultVscodeTerminalPoolRuntime } from "@/hosts/vscode/terminal/VscodeTerminalPoolRuntime"
import type { TerminalInfo as VscodeTerminalInfo } from "@/hosts/vscode/terminal/VscodeTerminalRegistry"
import type { UiMessage } from "@/shared/ExtensionMessage"
import { convertClineMessageToProto, convertProtoToClineMessage } from "@/shared/proto-conversions/cline-message"
import * as shells from "@/utils/shell"
import { CommandExecutor } from "../CommandExecutor"
import { quotePosix } from "../shell-environment"
import { StandaloneTerminal } from "../standalone/StandaloneTerminal"
import { StandaloneTerminalProcess } from "../standalone/StandaloneTerminalProcess"
import type { CommandExecutorCallbacks, TerminalLaunchConfiguration } from "../types"

const spawn = vi.hoisted(() => vi.fn<(_shell: string, _args: string[], _options: { env: NodeJS.ProcessEnv }) => unknown>())
vi.mock("child_process", async (original) => ({ ...(await original<typeof import("child_process")>()), spawn }))

const capture = vi.hoisted(() => vi.fn(async () => "private scrollback"))
vi.mock("@/hosts/vscode/terminal/get-latest-output", () => ({ getLatestTerminalOutput: capture }))
const createTerminal = vi.hoisted(() => vi.fn<(options: TerminalOptions) => unknown>())
const tabs = vi.hoisted(() => [] as { name: string }[])
const workbenchCommand = vi.hoisted(() => vi.fn())
const clipboardRead = vi.hoisted(() => vi.fn(async () => "private clipboard"))
const shellEvents = new EventEmitter()
function subscribe(event: string, listener: (entry: unknown) => void) {
    shellEvents.on(event, listener)
    return { dispose: () => shellEvents.off(event, listener) }
}
vi.mock("vscode", async () => {
    const api = await import("@/test/vscode-mock")
    return {
        ...api,
        env: { ...api.env, shell: "/bin/bash", clipboard: { readText: clipboardRead } },
        commands: { ...api.commands, executeCommand: workbenchCommand },
        window: {
            ...api.window,
            createTerminal,
            terminals: tabs,
            get activeTerminal() {
                return tabs[0]
            },
            onDidCloseTerminal: (listener: (entry: unknown) => void) => subscribe("close", listener),
            onDidChangeTerminalShellIntegration: (listener: (entry: unknown) => void) => subscribe("integration", listener),
            onDidStartTerminalShellExecution: (listener: (entry: unknown) => void) => subscribe("start", listener),
            onDidEndTerminalShellExecution: (listener: (entry: unknown) => void) => subscribe("end", listener),
        },
    }
})

type ShellExecution = {
    commandLine: { value: string }
    read: () => AsyncIterable<string>
}

type TestTerminal = {
    name: string
    processId: Promise<number>
    exitStatus?: { code: number | undefined }
    shellIntegration?: { executeCommand: (line: string) => ShellExecution }
    sendText: ReturnType<typeof vi.fn<(line: string, addNewLine?: boolean) => void>>
    show: ReturnType<typeof vi.fn<() => void>>
    hide: ReturnType<typeof vi.fn<() => void>>
    dispose: ReturnType<typeof vi.fn<() => void>>
}

const cwd = process.cwd()
const bash = process.platform === "win32" ? process.env.DLINE_TEST_BASH : "/bin/bash"
const request = { taskId: "history", signal: new AbortController().signal }
const pools: VscodeTerminalPool[] = []
const managers: VscodeTerminalManager[] = []
const testTerminals: TestTerminal[] = []
const temporaryDirectories: string[] = []
const launch: TerminalLaunchConfiguration = { workspaceRoot: cwd, profileId: "bash", environmentFingerprint: "fixture" }

function deferred<T = void>() {
    let resolve!: (value: T | PromiseLike<T>) => void
    const promise = new Promise<T>((done) => (resolve = done))
    return { promise, resolve }
}

function execution(chunks: readonly string[] = [], commandLine = "") {
    const stream = (async function* () {
        yield* chunks
    })()
    return { commandLine: { value: commandLine }, read: vi.fn((): AsyncIterable<string> => stream) }
}

function end(terminal: TestTerminal, active: ShellExecution, exitCode: number | undefined) {
    shellEvents.emit("end", { terminal, execution: active, exitCode })
}

// Output and metadata are independent VS Code channels. Neither the command text nor
// anything printed by the shell grants an execution ownership of another command.
function automaticExecution(terminal: TestTerminal, line: string) {
    const userCommand = line === "work"
    const active = execution([userCommand ? "visible\r\n" : "internal\r\n"], line)
    queueMicrotask(() => {
        shellEvents.emit("start", { terminal, execution: active })
        queueMicrotask(() => end(terminal, active, userCommand ? 7 : 0))
    })
    return active
}

afterEach(async () => {
    for (const manager of managers.splice(0)) manager.disposeAll()
    for (const pool of pools.splice(0)) pool.dispose()
    // Retired live shells belong to the fixture, even after automation relinquishes them.
    for (const terminal of testTerminals.splice(0)) {
        if (terminal.exitStatus === undefined) terminal.dispose()
    }
    shellEvents.removeAllListeners()
    createTerminal.mockReset()
    tabs.length = 0
    workbenchCommand.mockClear()
    clipboardRead.mockClear()
    capture.mockClear()
    spawn.mockReset()
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
    vi.useRealTimers()
    await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })))
})

function host(options: { integration?: boolean; shellPath?: string } = {}) {
    vi.spyOn(shells, "getShellForProfile").mockReturnValue(options.shellPath ?? "/bin/bash")
    const submissions: string[] = []
    const terminals: TestTerminal[] = []
    const executeCommand = vi.fn((line: string, terminal: TestTerminal): ShellExecution => automaticExecution(terminal, line))
    const activate = (terminal: TestTerminal) => {
        terminal.shellIntegration = {
            executeCommand(line) {
                submissions.push(line)
                return executeCommand(line, terminal)
            },
        }
        shellEvents.emit("integration", { terminal })
    }
    createTerminal.mockImplementation((configuration) => {
        const terminal: TestTerminal = {
            name: configuration.name ?? "",
            processId: Promise.resolve(1),
            sendText: vi.fn((line: string) => {
                submissions.push(line)
                if (line === "\u0003") return
                const setup = execution([], line)
                queueMicrotask(() => end(terminal, setup, 0))
            }),
            show: vi.fn(),
            hide: vi.fn(),
            dispose: vi.fn(() => {
                terminal.exitStatus = { code: undefined }
                const index = tabs.indexOf(terminal)
                if (index !== -1) tabs.splice(index, 1)
                shellEvents.emit("close", terminal)
            }),
        }
        if (options.integration !== false) activate(terminal)
        terminals.push(terminal)
        testTerminals.push(terminal)
        tabs.push(terminal)
        return terminal
    })
    const runtime = new DefaultVscodeTerminalPoolRuntime()
    const pool = new VscodeTerminalPool(runtime, { targetStandby: 1, maxGlobalTerminals: 1 })
    pools.push(pool)
    const manager = new VscodeTerminalManager(pool)
    managers.push(manager)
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
    return { manager, pool, runtime, warm, submissions, executeCommand, terminals, activate }
}

function executorFor(manager: VscodeTerminalManager) {
    const messages: UiMessage[] = [{ type: "say", ts: 123, say: "command", text: "work", commandStatus: "pending" }]
    const statuses: string[] = []
    const delivered: UiMessage[] = []
    const callbacks: CommandExecutorCallbacks = {
        say: vi.fn(async () => undefined),
        ask: vi.fn(async () => ({ response: "yesButtonClicked" })),
        getClineMessages: () => messages,
        updateClineMessage: vi.fn(async (index, patch) => {
            Object.assign(messages[index], patch)
            delivered.push(convertProtoToClineMessage(convertClineMessageToProto(messages[index])))
        }),
        updateBackgroundCommandState: vi.fn(),
        addToUserMessageContent: vi.fn(),
        updateCommandActivity: vi.fn((_, patch) => {
            if (patch.status) statuses.push(patch.status)
        }),
    }
    const executor = new CommandExecutor(
        {
            cwd,
            workspaceRoots: [],
            taskId: "history",
            ulid: "fixture",
            terminalExecutionMode: "vscodeTerminal",
            terminalManager: manager,
            terminalConfiguration: manager.getConfiguration(),
        },
        callbacks,
    )
    return { executor, callbacks, messages, statuses, delivered }
}

describe("VS Code commands without shell integration", () => {
    it("completes once as not_started at the integration deadline, not after an additional seven-second recovery path", async () => {
        vi.useFakeTimers()
        const h = host({ integration: false })
        const info = await h.manager.getOrCreateTerminal(cwd, undefined, request)
        const command = h.manager.runCommand(info, "work")
        const completed = vi.fn()
        const lines = vi.fn()
        command.on("completed", completed)
        command.on("line", lines)
        const timeout = h.manager.getConfiguration().shellIntegrationTimeout

        await vi.advanceTimersByTimeAsync(timeout - 1)
        expect(completed).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(101)
        await expect(command).resolves.toBeUndefined()
        expect(completed).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ disposition: "not_started" }))
        expect(command.getCompletionDetails?.().exitCode).toBeUndefined()
        expect(lines).not.toHaveBeenCalled()
        expect(h.submissions).toEqual([])
        expect(h.terminals[0].sendText).not.toHaveBeenCalled()
        expect(h.terminals[0].show).not.toHaveBeenCalled()
        expect(h.terminals[0].hide).not.toHaveBeenCalled()
        expect(capture).not.toHaveBeenCalled()
        expect(clipboardRead).not.toHaveBeenCalled()

        expect(h.terminals[0].dispose).toHaveBeenCalledOnce()
        // A late activation must not replay either history setup or the user's command.
        h.activate(h.terminals[0])
        await vi.advanceTimersByTimeAsync(7_000)
        expect(completed).toHaveBeenCalledOnce()
        expect(h.submissions).toEqual([])
        expect(h.executeCommand).not.toHaveBeenCalled()
        expect(createTerminal).toHaveBeenCalledOnce()
        expect(workbenchCommand).not.toHaveBeenCalled()
    })

    it("gives a slow PTY its integration window and submits once without revealing the terminal", async () => {
        vi.useFakeTimers()
        const h = host({ integration: false })
        const info = await h.manager.getOrCreateTerminal(cwd, undefined, request)
        const launch = deferred<number>()
        h.terminals[0].processId = launch.promise
        const command = h.manager.runCommand(info, "work")
        await vi.advanceTimersByTimeAsync(3_500)
        launch.resolve(42)
        await vi.advanceTimersByTimeAsync(1_000)
        expect(h.submissions).toEqual([])
        h.activate(h.terminals[0])
        await vi.advanceTimersByTimeAsync(0)
        await command
        expect(h.submissions).toEqual([expect.stringMatching(/HISTFILE/), "work"])
        expect(command.getCompletionDetails?.().exitCode).toBe(7)
        expect(h.terminals[0].sendText).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HISTFILE/), true)
        expect(h.terminals[0].show).not.toHaveBeenCalled()
        expect(h.terminals[0].hide).not.toHaveBeenCalled()
        expect(capture).not.toHaveBeenCalled()
    })

    it.each([false, true])("reports not_started without a separate warning (silent=%s)", async (silent) => {
        vi.useFakeTimers()
        const h = host({ integration: false })
        const { executor, callbacks, messages, statuses, delivered } = executorFor(h.manager)
        try {
            const result = executor.execute("work", 30, { commandTs: 123, synchronous: true, suppressUserInteraction: silent })
            await vi.advanceTimersByTimeAsync(h.manager.getConfiguration().shellIntegrationTimeout + 100)
            const outcome = await result

            expect(outcome.exitCode).toBeUndefined()
            expect(outcome.disposition).toBe("not_started")
            expect(outcome.result).toMatch(/not (?:started|executed)|was not sent/i)
            expect(outcome.result).not.toMatch(/private (?:clipboard|scrollback)|successfully|exit code[ :]+0/i)
            expect(statuses).toEqual(["not_started"])
            if (!silent) {
                expect(messages[0].commandStatus).toBe("not_started")
                expect(delivered.at(-1)?.commandStatus).toBe("not_started")
            }
            const kinds = vi.mocked(callbacks.say).mock.calls.map(([kind]) => kind)
            expect(kinds.filter((kind) => kind.startsWith("shell_integration_warning"))).toEqual([])
            expect(callbacks.ask).not.toHaveBeenCalled()
            expect(h.submissions).toEqual([])
            expect(h.terminals[0].sendText).not.toHaveBeenCalled()
            expect(h.terminals[0].show).not.toHaveBeenCalled()
            expect(h.terminals[0].hide).not.toHaveBeenCalled()
            expect(capture).not.toHaveBeenCalled()
            expect(clipboardRead).not.toHaveBeenCalled()
            await vi.advanceTimersByTimeAsync(7_000)
            expect(createTerminal).toHaveBeenCalledOnce()
        } finally {
            await executor.dispose()
        }
    })

    it.each([
        { status: "completed", exitCode: 0 },
        { status: "failed", exitCode: 7 },
        { status: "unverified", exitCode: undefined },
        { status: "interrupted", exitCode: undefined },
    ] as const)("preserves $status and exit code presence in the activity, row and wire", async ({ status, exitCode }) => {
        const h = host()
        const { executor, messages, statuses, delivered } = executorFor(h.manager)
        const submitted = deferred<TestTerminal>()
        const active = execution(["visible\r\n"])
        h.executeCommand.mockImplementation((line, terminal) => {
            if (line !== "work") return automaticExecution(terminal, line)
            submitted.resolve(terminal)
            return active
        })
        try {
            const result = executor.execute("work", 30, { commandTs: 123, synchronous: true })
            const terminal = await submitted.promise
            if (status === "interrupted") terminal.dispose()
            else end(terminal, active, exitCode)
            const outcome = await result
            expect(outcome.exitCode).toBe(exitCode)
            expect(statuses.at(-1)).toBe(status)
            expect(messages[0].commandStatus).toBe(status)
            expect(delivered.at(-1)?.commandStatus).toBe(status)
            expect(delivered.at(-1)?.exitCode).toBe(exitCode)
            expect(capture).not.toHaveBeenCalled()
            expect(clipboardRead).not.toHaveBeenCalled()
        } finally {
            await executor.dispose()
        }
    })

    it("cancels during the integration wait without dispatching history setup or the command later", async () => {
        vi.useFakeTimers()
        const h = host({ integration: false })
        const { executor, statuses, callbacks } = executorFor(h.manager)
        try {
            const result = executor.execute("work", 30, { functionId: "cancel-me", commandTs: 123 })
            await vi.advanceTimersByTimeAsync(100)
            const cancellation = executor.cancelCommandByFunctionId("cancel-me")
            await vi.advanceTimersByTimeAsync(7_000)
            expect((await cancellation).cancelled).toBe(true)
            expect((await result).userRejected).toBe(true)
            expect(statuses.at(-1)).toBe("cancelled")
            expect(h.submissions).toEqual([])
            expect(h.terminals[0].sendText).not.toHaveBeenCalled()
            expect(capture).not.toHaveBeenCalled()
            expect(clipboardRead).not.toHaveBeenCalled()
            expect(vi.mocked(callbacks.say).mock.calls.some(([kind]) => kind.startsWith("shell_integration_warning"))).toBe(false)
        } finally {
            await executor.dispose()
        }
    })

    it("does not reveal a warming terminal or send startup scripts while waiting for integration", async () => {
        vi.useFakeTimers()
        const h = host({ integration: false })
        const info = await h.manager.getOrCreateTerminal(cwd, undefined, request)
        const preparing = h.runtime.prepareTerminal(
            info as unknown as VscodeTerminalInfo,
            {
                cwd,
                workspaceRoot: cwd,
                profileId: "bash",
                shellPath: "/bin/bash",
                environmentFingerprint: "fixture",
                createLaunchConfiguration: () => ({ initializationCommand: "startup" }),
            },
            { initializationCommand: "startup" },
        )
        const failed = expect(preparing).rejects.toThrow()
        await vi.advanceTimersByTimeAsync(7_000)
        expect(h.terminals[0].show).not.toHaveBeenCalled()
        expect(h.terminals[0].hide).not.toHaveBeenCalled()
        expect(h.terminals[0].sendText).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(63_000)
        await failed
        expect(h.submissions).toEqual([])
        expect(createTerminal).toHaveBeenCalledOnce()
    })
})

describe("automation terminal history", () => {
    it.each([
        "powershell",
        shells.WINDOWS_POWERSHELL_7_PATH,
        shells.WINDOWS_POWERSHELL_LEGACY_PATH,
    ])("prepares %s before project startup without overriding the shell arguments", async (shellPath) => {
        const { warm, submissions } = host()
        const options = await warm(shellPath, { TOOLCHAIN: "local" })
        expect(options.shellArgs).toBeUndefined()
        expect(options.shellPath).toBe(shellPath)
        expect(options.env).toMatchObject({ DLINE_ACTIVE: "true", TOOLCHAIN: "local" })
        expect(submissions).toEqual([expect.stringMatching(/Set-PSReadLineOption/), "startup"])
    })

    it.runIf(process.platform === "win32")("keeps PowerShell history private across editor versions", async () => {
        const { warm, submissions } = host()
        await warm("powershell")
        const [setup] = submissions
        // A test editor never imports PSReadLine or accesses a real user's history.
        const script = `
Import-Module Microsoft.PowerShell.Management
$PSModuleAutoLoadingPreference = 'None'
$ErrorActionPreference = 'Stop'
function Set-PSReadLineOption {
    [CmdletBinding()] param([string]$HistorySaveStyle, [scriptblock]$AddToHistoryHandler)
    if ($HistorySaveStyle) { "save:$HistorySaveStyle" }
    if ($AddToHistoryHandler) { "keep:$(& $AddToHistoryHandler 'fixture')" }
}
$env:DLINE_STATUS_ROOT = 'unused-test-status'
${setup}
function Set-PSReadLineOption {
    [CmdletBinding()] param([string]$HistorySaveStyle)
    "legacy:$HistorySaveStyle"
}
$env:DLINE_STATUS_ROOT = 'unused-test-status'
${setup}
function Get-Command { return $null }
$env:DLINE_STATUS_ROOT = 'unused-test-status'
${setup}
'finished'`
        const encoded = Buffer.from(script, "utf16le").toString("base64")
        const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", encoded]
        const result = await promisify(execFile)(shells.WINDOWS_POWERSHELL_LEGACY_PATH, args, { timeout: 5_000 })
        expect(result.stderr).toBe("")
        // Disable persistence without disabling recall of this session's own commands.
        expect(result.stdout.trim().split(/\r?\n/)).toEqual(["save:SaveNothing", "legacy:SaveNothing", "finished"])
    })

    it("isolates a cold shell without a workspace and keeps only the command's output and event status", async () => {
        const { manager, submissions } = host()
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        const command = manager.runCommand(info, "work")
        const lines: string[] = []
        command.on("line", (line) => lines.push(line))
        await command
        expect(submissions).toEqual([expect.stringMatching(/HISTFILE/), "work"])
        expect(command.getCompletionDetails?.().exitCode).toBe(7)
        expect(lines.filter(Boolean)).toEqual(["visible"])
    })

    it.each([
        ["/bin/bash", /HISTFILE/],
        ["C:\\Program Files\\Git\\bin\\bash.exe", /HISTFILE/],
        ["/bin/zsh", /unset HISTFILE; SAVEHIST=0/],
    ] as const)("isolates %s before and after the interactive profile", async (shellPath, setup) => {
        vi.stubEnv("HISTFILE", "inherited")
        const { warm, submissions } = host()
        const environment = Object.freeze({ HISTFILE: "project", TOOLCHAIN: "configured" })
        const options = await warm(shellPath, environment)
        expect(options.env).toMatchObject({ HISTFILE: "/dev/null", TOOLCHAIN: "configured" })
        expect(submissions).toEqual([expect.stringMatching(setup), "startup"])
        expect(environment.HISTFILE).toBe("project")
        expect(process.env.HISTFILE).toBe("inherited")
    })

    it.runIf(process.platform === "win32")("finishes PowerShell setup only after its exact native execution ends", async () => {
        const h = host({ shellPath: shells.WINDOWS_POWERSHELL_LEGACY_PATH })
        const profileId = "powershell-legacy"
        h.manager.configure({ ...h.manager.getConfiguration(), defaultTerminalProfile: profileId })
        const info = await h.manager.getOrCreateTerminal(cwd, undefined, request)
        const terminal = h.terminals[0]
        const submitted = deferred<string>()
        terminal.sendText.mockImplementation((line) => submitted.resolve(line))
        let acquired = false
        const pending = h.manager.runCommand(info, "work")
        void pending.started?.then(() => {
            acquired = true
        })
        const setup = execution([], await submitted.promise)
        end({ ...terminal }, setup, 0)
        end(terminal, execution([], "another command"), 0)
        await Promise.resolve()
        expect(acquired).toBe(false)
        expect(h.executeCommand).not.toHaveBeenCalled()
        end(terminal, setup, 0)
        await pending
        expect(createTerminal).toHaveBeenCalledOnce()
        expect(terminal.sendText).toHaveBeenCalledOnce()
        expect(h.executeCommand).toHaveBeenCalledOnce()
    })

    it.runIf(process.platform === "win32")("preserves the exact PowerShell native exit code", async () => {
        const h = host({ shellPath: shells.WINDOWS_POWERSHELL_LEGACY_PATH })
        const profileId = "powershell-legacy"
        h.manager.configure({ ...h.manager.getConfiguration(), defaultTerminalProfile: profileId })
        const info = await h.manager.getOrCreateTerminal(cwd, { ...launch, profileId }, request)
        const terminal = h.terminals[0]
        const root = createTerminal.mock.calls[0][0].env?.DLINE_STATUS_ROOT
        expect(root).toBeTruthy()
        const statusPath = `${root}.1.log`
        const active = execution(["visible\r\n"])
        h.executeCommand.mockReturnValueOnce(active)
        try {
            await writeFile(statusPath, "7", { flag: "wx" })
            const command = h.manager.runCommand(info, "work")
            const lines: string[] = []
            command.on("line", (line) => lines.push(line))
            await command.started
            end(terminal, execution([], h.submissions.at(-1)), 0)
            end(terminal, active, 1)
            await command
            expect(command.getCompletionDetails?.().exitCode).toBe(7)
            expect(lines.filter(Boolean)).toEqual(["visible"])
            expect(terminal.sendText.mock.calls).toEqual([[expect.stringMatching(/Set-PSReadLineOption/), true]])
            expect(h.executeCommand).toHaveBeenCalledWith(expect.stringContaining("work"), terminal)
            await expect(readFile(statusPath)).rejects.toMatchObject({ code: "ENOENT" })
        } finally {
            await rm(statusPath, { force: true })
        }
    })

    it.runIf(bash)("retains Bash session history for integration while never writing the personal history file", async () => {
        const directory = await mkdtemp(path.join(os.tmpdir(), "dline-history-"))
        temporaryDirectories.push(directory)
        const historyPath = path.join(directory, "personal-history").replaceAll("\\", "/")
        await writeFile(historyPath, "personal history must remain unchanged\n", "utf8")
        const { warm, submissions } = host()
        const options = await warm("/bin/bash")
        const child = promisify(execFile)(bash!, ["--noprofile", "--norc", "--noediting", "-i"], {
            cwd: directory,
            env: { ...process.env, ...options.env, HOME: directory, INPUTRC: "/dev/null", PS1: "" },
            timeout: 5_000,
        })
        const first = "printf 'visible-first\\n'"
        const second = "printf 'visible-last\\n'; (exit 7)"
        // Bash 5.2 drops a `history -s` entry when `history -c` shares its input line,
        // so seed the session history with separate submissions.
        const lines = [
            `HISTFILE=${quotePosix(historyPath)}`,
            "builtin history -c",
            "builtin history -s session-before-setup; set +o history",
            submissions[0],
            first,
            second,
            "printf 'history-file:%s\\n' \"$HISTFILE\"",
            "builtin history",
            "exit 7",
            "",
        ]
        child.child.stdin?.end(lines.join("\n"))
        const outcome = await child.catch((error: { code: number; stdout: string; stderr: string }) => error)
        expect("code" in outcome && outcome.code).toBe(7)
        expect(outcome.stdout).toContain("visible-first\nvisible-last\n")
        expect(outcome.stdout).toContain("history-file:/dev/null")
        const retained = outcome.stdout.split(/\r?\n/).filter((line) => /^\s*\d+\s/.test(line))
        const history = retained.map((line) => line.replace(/^\s*\d+\s+/, ""))
        expect(history).toEqual(expect.arrayContaining(["session-before-setup", first, second]))
        expect(await readFile(historyPath, "utf8")).toBe("personal history must remain unchanged\n")
    })

    it("passes the null device into WSL without assuming the distro shell or dropping other mappings", async () => {
        const { warm, submissions } = host()
        const options = await warm("C:\\Windows\\System32\\wsl.exe", { WSLENV: "SDK/p:HISTFILE/p:FLAGS/u" })
        expect(options.env).toMatchObject({ HISTFILE: "/dev/null", WSLENV: "SDK/p:FLAGS/u:HISTFILE/u" })
        expect(submissions).toEqual(["startup"])
    })

    it.each(["cmd.exe", "/opt/custom-bash", "pwsh-wrapper"])("does not send foreign syntax to %s", async (shellPath) => {
        const { warm, submissions } = host()
        const options = await warm(shellPath)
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

    it("does not dispatch the user command or retry after history setup cannot be verified", async () => {
        vi.useFakeTimers()
        const { manager, terminals, executeCommand } = host()
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        terminals[0].sendText.mockImplementationOnce(() => {})
        const command = manager.runCommand(info, "work")
        const rejected = expect(command).rejects.toThrow("Shell initialization timed out")
        await vi.advanceTimersByTimeAsync(2_000)
        await rejected
        expect(terminals[0].sendText).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HISTFILE/), true)
        expect(executeCommand).not.toHaveBeenCalled()
    })

    it("never starts cancelled work while history setup is stalled", async () => {
        vi.useFakeTimers()
        const { manager, terminals, executeCommand } = host()
        const info = await manager.getOrCreateTerminal(cwd, undefined, request)
        terminals[0].sendText.mockImplementationOnce(() => {})
        const command = manager.runCommand(info, "work")
        await vi.advanceTimersByTimeAsync(100)
        await command.terminate?.()
        await vi.advanceTimersByTimeAsync(3_000)
        await command
        expect(terminals[0].sendText.mock.calls).toEqual([
            [expect.stringMatching(/HISTFILE/), true],
            ["\u0003", false],
        ])
        expect(executeCommand).not.toHaveBeenCalled()
    })
})

describe("native Bash execution ownership and completion", () => {
    it.runIf(bash)("retains both ends and the exit code after seven seconds of Bash execution", { timeout: 15_000 }, async () => {
        const h = host()
        const info = await h.manager.getOrCreateTerminal(cwd, launch, request)
        const text = "printf 'first\\n'; sleep 7; printf 'last\\n'; (exit 7)"
        let outcome: Promise<{ stdout: string; stderr: string; code?: number | string }>
        h.executeCommand.mockImplementationOnce((line, terminal) => {
            expect(line).toBe(text)
            const child = promisify(execFile)(bash!, ["--noprofile", "--norc", "-c", line], { timeout: 12_000 })
            outcome = child.catch((error: { stdout: string; stderr: string; code: number | string }) => error)
            const active: ShellExecution = {
                commandLine: { value: "only the last wrapped screen row" },
                async *read() {
                    for await (const chunk of child.child.stdout!) yield chunk.toString("utf8")
                },
            }
            void outcome.then((result) => end(terminal, active, typeof result.code === "number" ? result.code : undefined))
            queueMicrotask(() => {
                shellEvents.emit("start", { terminal, execution: active })
                const unrelated = execution(["unrelated\r\n"], line)
                shellEvents.emit("start", { terminal, execution: unrelated })
                end(terminal, unrelated, 0)
            })
            return active
        })
        const lines: string[] = []
        const startedAt = Date.now()
        const command = h.manager.runCommand(info, text)
        command.on("line", (line) => lines.push(line))
        await command
        expect((await outcome!).code).toBe(7)
        expect(Date.now() - startedAt).toBeGreaterThanOrEqual(6_500)
        expect(lines.filter(Boolean)).toEqual(["first", "last"])
        expect(command.getCompletionDetails?.().exitCode).toBe(7)
        expect(command.getCompletionDetails?.().disposition).toBeUndefined()
        expect(command.getCompletionDetails?.().outputIncomplete).not.toBe(true)
        expect(h.submissions.filter((line) => line === text)).toHaveLength(1)
        expect(h.terminals[0].sendText).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HISTFILE/), true)
        expect(capture).not.toHaveBeenCalled()
    })

    it("reports a user dispatch exception as unverified without resubmitting a possibly sent command", async () => {
        const h = host()
        const info = await h.manager.getOrCreateTerminal(cwd, launch, request)
        h.executeCommand.mockImplementationOnce(() => {
            throw new Error("dispatch failed after send")
        })
        const command = h.manager.runCommand(info, "work")
        await command
        expect(command.getCompletionDetails?.()).toMatchObject({ disposition: "unverified", outputIncomplete: true })
        expect(command.getCompletionDetails?.().exitCode).toBeUndefined()
        expect(h.submissions.filter((line) => line === "work")).toHaveLength(1)
        expect(capture).not.toHaveBeenCalled()
    })

    it.each([
        { chunks: ["first\r\nlast\r\n"], output: ["first", "last"], exitCode: 0 },
        { chunks: [], output: [], exitCode: 0 },
        { chunks: [], output: [], exitCode: 7 },
        { chunks: ["first\r", "\nla", "st"], output: ["first", "last"], exitCode: 7 },
    ])("preserves fast output $output and exit $exitCode", async ({ chunks, output, exitCode }) => {
        const h = host()
        const info = await h.manager.getOrCreateTerminal(cwd, launch, request)
        const terminal = h.terminals[0]
        const active: ShellExecution = {
            commandLine: { value: "" },
            read: vi.fn(async function* () {
                shellEvents.emit("start", { terminal, execution: active })
                end(terminal, active, exitCode)
                yield* chunks
            }),
        }
        h.executeCommand.mockReturnValueOnce(active)
        const lines: string[] = []
        const command = h.manager.runCommand(info, "work")
        const completed = vi.fn()
        command.on("line", (line) => lines.push(line))
        command.on("completed", completed)
        await command
        expect(lines.filter(Boolean)).toEqual(output)
        expect(command.getCompletionDetails?.().exitCode).toBe(exitCode)
        expect(command.getCompletionDetails?.().disposition).toBeUndefined()
        expect(command.getCompletionDetails?.().outputIncomplete).not.toBe(true)
        expect(completed).toHaveBeenCalledOnce()
        expect(h.submissions.at(-1)).toBe("work")
        expect(vi.mocked(active.read)).toHaveBeenCalledOnce()
        expect(terminal.sendText).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HISTFILE/), true)
        expect(capture).not.toHaveBeenCalled()
    })

    it.each(["empty", "missing-first-column", "wrapped-tail"])("uses object identity for %s text", async (hostText) => {
        const h = host()
        const info = await h.manager.getOrCreateTerminal(cwd, launch, request)
        const terminal = h.terminals[0]
        const text = `printf '%s\\n' '${"123456789".repeat(24)}'; (exit 7)`
        const reported = hostText === "empty" ? "" : hostText === "missing-first-column" ? text.slice(1) : text.slice(-60)
        const active = execution(["123456789".repeat(24) + "\r\n"], reported)
        const wrong = execution(["unrelated\r\n"], text)
        h.executeCommand.mockReturnValueOnce(active)
        const lines: string[] = []
        const command = h.manager.runCommand(info, text)
        command.on("line", (line) => lines.push(line))
        await command.started
        shellEvents.emit("start", { terminal, execution: wrong })
        end(terminal, wrong, 0)
        end({ ...terminal }, active, 0)
        shellEvents.emit("start", { terminal, execution: active })
        end(terminal, active, 7)
        await command
        expect(lines.filter(Boolean)).toEqual(["123456789".repeat(24)])
        expect(command.getCompletionDetails?.().exitCode).toBe(7)
        expect(wrong.read).not.toHaveBeenCalled()
        expect(active.read).toHaveBeenCalledOnce()
        expect(h.submissions.at(-1)).toBe(text)
        expect(createTerminal.mock.calls[0][0].env).toEqual({ DLINE_ACTIVE: "true", HISTFILE: "/dev/null" })
        expect(terminal.sendText).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HISTFILE/), true)
        expect(capture).not.toHaveBeenCalled()
    })

    it("does not adopt a different start/end execution when executeCommand returns an orphaned object", async () => {
        vi.useFakeTimers()
        const h = host()
        const acquiring = h.manager.getOrCreateTerminal(cwd, launch, request)
        await vi.advanceTimersByTimeAsync(0)
        const info = await acquiring
        const orphaned = execution([], "work")
        const reported = execution(["unrelated output\r\n"], "work")
        h.executeCommand.mockImplementationOnce((_line, terminal) => {
            // A host may publish an event before executeCommand returns. Even identical
            // command text cannot make that different object authoritative for this call.
            shellEvents.emit("start", { terminal, execution: reported })
            end(terminal, reported, 0)
            return orphaned
        })
        const command = h.manager.runCommand(info, "work")
        const lines: string[] = []
        command.on("line", (line) => lines.push(line))
        await vi.advanceTimersByTimeAsync(3_000)
        await command
        expect(command.getCompletionDetails?.()).toMatchObject({ disposition: "unverified" })
        expect(command.getCompletionDetails?.().exitCode).toBeUndefined()
        expect(lines.filter(Boolean)).toEqual([])
        expect(orphaned.read).toHaveBeenCalledOnce()
        expect(h.submissions.filter((line) => line === "work")).toHaveLength(1)
        expect(h.terminals[0].sendText).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/HISTFILE/), true)
        expect(capture).not.toHaveBeenCalled()
        expect(clipboardRead).not.toHaveBeenCalled()
    })

    it.each(["end-before-tail", "tail-before-end"])("drains an unterminated tail once (%s)", async (order) => {
        const h = host()
        const info = await h.manager.getOrCreateTerminal(cwd, launch, request)
        const terminal = h.terminals[0]
        const firstRead = deferred()
        const releaseTail = deferred()
        const drained = deferred()
        const active: ShellExecution = {
            commandLine: { value: "" },
            async *read() {
                yield "first\r\n"
                firstRead.resolve()
                await releaseTail.promise
                yield "last"
                drained.resolve()
            },
        }
        h.executeCommand.mockReturnValueOnce(active)
        const lines: string[] = []
        const completed = vi.fn()
        const command = h.manager.runCommand(info, "work")
        command.on("line", (line) => lines.push(line))
        command.on("completed", completed)
        await firstRead.promise
        if (order === "end-before-tail") end(terminal, active, 7)
        expect(completed).not.toHaveBeenCalled()
        releaseTail.resolve()
        await drained.promise
        if (order === "tail-before-end") end(terminal, active, 7)
        await command
        expect(lines.filter(Boolean)).toEqual(["first", "last"])
        expect(completed).toHaveBeenCalledOnce()
        expect(command.getCompletionDetails?.()).toMatchObject({ exitCode: 7 })
        expect(command.getCompletionDetails?.().outputIncomplete).not.toBe(true)
        expect(capture).not.toHaveBeenCalled()
    })

    it.each(["missing-event", "unknown-exit-code"])("reports %s as unverified", async (reason) => {
        vi.useFakeTimers()
        const h = host()
        const acquiring = h.manager.getOrCreateTerminal(cwd, launch, request)
        await vi.advanceTimersByTimeAsync(0)
        const info = await acquiring
        const terminal = h.terminals[0]
        const active = execution(["visible\r\n"])
        h.executeCommand.mockReturnValueOnce(active)
        const command = h.manager.runCommand(info, "work")
        const completed = vi.fn()
        command.on("completed", completed)
        await command.started
        if (reason === "unknown-exit-code") end(terminal, active, undefined)
        await vi.advanceTimersByTimeAsync(3_000)
        await command
        expect(command.getCompletionDetails?.()).toMatchObject({ disposition: "unverified" })
        expect(command.getCompletionDetails?.().exitCode).toBeUndefined()
        expect(completed).toHaveBeenCalledOnce()
        expect(capture).not.toHaveBeenCalled()
        expect(clipboardRead).not.toHaveBeenCalled()
        const replacement = await h.manager.getOrCreateTerminal(cwd, launch, request)
        expect(replacement.id).not.toBe(info.id)
        await h.manager.releaseUnused(replacement)
    })

    it("retains the real exit code but marks incomplete output when the reader never closes after the end event", async () => {
        vi.useFakeTimers()
        const h = host()
        const acquiring = h.manager.getOrCreateTerminal(cwd, launch, request)
        await vi.advanceTimersByTimeAsync(0)
        const info = await acquiring
        const terminal = h.terminals[0]
        const blocked = deferred()
        const reading = deferred()
        const active: ShellExecution = {
            commandLine: { value: "" },
            async *read() {
                yield "visible\r\n"
                reading.resolve()
                await blocked.promise
            },
        }
        h.executeCommand.mockReturnValueOnce(active)
        const command = h.manager.runCommand(info, "work")
        const lines: string[] = []
        command.on("line", (line) => lines.push(line))
        await reading.promise
        end(terminal, active, 7)
        await vi.advanceTimersByTimeAsync(3_000)
        await command
        blocked.resolve()
        expect(lines.filter(Boolean)).toEqual(["visible"])
        expect(command.getCompletionDetails?.()).toMatchObject({ exitCode: 7, outputIncomplete: true })
        expect(capture).not.toHaveBeenCalled()
        expect(clipboardRead).not.toHaveBeenCalled()
    })

    it("reports a closed terminal as interrupted, preserving partial output without inventing an exit code", async () => {
        const h = host()
        const info = await h.manager.getOrCreateTerminal(cwd, launch, request)
        const terminal = h.terminals[0]
        const blocked = deferred()
        const reading = deferred()
        const active: ShellExecution = {
            commandLine: { value: "" },
            async *read() {
                yield "partial\r\n"
                reading.resolve()
                await blocked.promise
            },
        }
        h.executeCommand.mockReturnValueOnce(active)
        const command = h.manager.runCommand(info, "work")
        const lines: string[] = []
        command.on("line", (line) => lines.push(line))
        await reading.promise
        terminal.dispose()
        await command
        blocked.resolve()
        expect(lines.filter(Boolean)).toEqual(["partial"])
        expect(command.getCompletionDetails?.()).toMatchObject({ disposition: "interrupted", outputIncomplete: true })
        expect(command.getCompletionDetails?.().exitCode).toBeUndefined()
        expect(capture).not.toHaveBeenCalled()
    })

    it("ignores the previous execution's late events after the same task reuses its terminal", async () => {
        const h = host()
        const first = await h.manager.getOrCreateTerminal(cwd, launch, request)
        await h.manager.runCommand(first, "work")
        const previous = h.executeCommand.mock.results.at(-1)!.value!
        const second = await h.manager.getOrCreateTerminal(cwd, launch, request)
        expect(second.id).toBe(first.id)
        const terminal = h.terminals[0]
        const active = execution(["second\r\n"], "work")
        h.executeCommand.mockReturnValueOnce(active)
        const command = h.manager.runCommand(second, "work")
        const completed = vi.fn()
        const lines: string[] = []
        command.on("completed", completed)
        command.on("line", (line) => lines.push(line))
        await command.started
        shellEvents.emit("start", { terminal, execution: previous })
        end(terminal, previous, 0)
        expect(completed).not.toHaveBeenCalled()
        end(terminal, active, 3)
        await command
        expect(command.getCompletionDetails?.().exitCode).toBe(3)
        expect(lines.filter(Boolean)).toEqual(["second"])
        expect(completed).toHaveBeenCalledOnce()
        expect(createTerminal).toHaveBeenCalledOnce()
    })
})

describe("task ownership and protocol acceptance", () => {
    it.each(["not_started", "interrupted", "unverified"] as const)("round-trips %s", (commandStatus) => {
        const message: UiMessage = { type: "say", ts: 123, say: "command", text: "work", commandStatus }
        const restored = convertProtoToClineMessage(convertClineMessageToProto(message))
        expect(restored.commandStatus).toBe(commandStatus)
        expect(restored.exitCode).toBeUndefined()
    })

    it("isolates task shells, command lists and output even with identical launch settings", async () => {
        const { manager, pool, terminals } = host()
        const other = new VscodeTerminalManager(pool)
        managers.push(other)
        const first = await manager.getOrCreateTerminal(cwd, launch, request)
        await manager.runCommand(first, "work")
        expect(manager.getTerminals(false)).toEqual([{ id: first.id, lastCommand: "work" }])
        const second = await other.getOrCreateTerminal(cwd, launch, { ...request, taskId: "other" })
        expect(second.id).not.toBe(first.id)
        expect(second.terminal).not.toBe(first.terminal)
        expect(first.terminal.name).toBe("Dline history")
        expect(second.terminal.name).toBe("Dline other")
        expect(other.getUnretrievedOutput(first.id)).toBe("")
        expect(manager.getTerminals(true)).toEqual([])
        await other.runCommand(second, "work")
        expect(manager.getTerminals(false)).toEqual([])
        expect(other.getTerminals(false)).toEqual([{ id: second.id, lastCommand: "work" }])
        expect(manager.getUnretrievedOutput(second.id)).toBe("")
        expect(workbenchCommand).not.toHaveBeenCalled()
        for (const terminal of terminals) {
            expect(terminal.show).not.toHaveBeenCalled()
            expect(terminal.hide).not.toHaveBeenCalled()
        }
    })

    it("keeps a nonzero exit visible by original identity until manual close, without touching the user's shell", async () => {
        const { manager, pool, terminals } = host()
        const first = await manager.getOrCreateTerminal(cwd, launch, request)
        expect(createTerminal.mock.calls[0][0].name).toBe("Dline history")
        expect(createTerminal.mock.calls[0][0].hideFromUser).not.toBe(true)
        const failed = manager.runCommand(first, "work")
        await failed
        expect(failed.getCompletionDetails?.().exitCode).toBe(7)
        const user = { name: "user shell" }
        tabs.unshift(user)
        const other = new VscodeTerminalManager(pool)
        managers.push(other)
        const next = await other.getOrCreateTerminal(cwd, launch, { ...request, taskId: "next" })
        expect(next.id).not.toBe(first.id)
        expect(next.terminal.name).toBe("Dline next")
        expect(tabs).toEqual([user, first.terminal, next.terminal])
        expect(user.name).toBe("user shell")
        expect(terminals[0].show).not.toHaveBeenCalled()
        const target = { taskId: request.taskId, terminalId: first.id }
        expect(await openTerminalPanel({ ...target, taskId: "next" })).toEqual({ shown: false })
        expect(await openTerminalPanel(target)).toEqual({ shown: true })
        expect(terminals[0].show).toHaveBeenCalledWith(true)
        terminals[0].dispose()
        expect(await openTerminalPanel(target)).toEqual({ shown: false })
        expect(terminals[1].show).not.toHaveBeenCalled()
        expect(tabs).toEqual([user, next.terminal])
        expect(workbenchCommand).not.toHaveBeenCalled()
        await other.releaseUnused(next)
    })

    it("does not repeat preparation on a leased or reused shell", async () => {
        const { manager, submissions } = host()
        const first = await manager.getOrCreateTerminal(cwd, launch, request)
        await manager.runCommand(first, "work")
        const second = await manager.getOrCreateTerminal(cwd, launch, request)
        expect(second.id).toBe(first.id)
        await manager.runCommand(second, "work")
        expect(submissions).toEqual([expect.stringMatching(/HISTFILE/), "work", "work"])
    })
})
