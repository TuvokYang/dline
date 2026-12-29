import { randomUUID } from "node:crypto"
import { open, unlink } from "node:fs/promises"
import { win32 } from "node:path"
import { DlineRuntimeFileManager } from "@services/runtime-files"
import { type Terminal, window } from "vscode"
import { Logger } from "@/shared/services/Logger"

// PowerShell integration can reduce any native failure to 1. Keep the exact
// status out of scrollback. Each submission owns a different numeric-only file.
const setup = [
    "$global:DlineStatusRoot = $env:DLINE_STATUS_ROOT; $env:DLINE_STATUS_ROOT = $null;",
    "function global:Invoke-Dline([int]$sequence, [scriptblock]$action) {",
    "$global:LASTEXITCODE = 0; & $action; $ok = $?; $code = [int]$LASTEXITCODE;",
    "if (!$ok -and !$code) { $code = 1 };",
    "if ($code) {",
    "$stream = [IO.File]::Open(\"$global:DlineStatusRoot.$sequence.log\", 'CreateNew', 'Write');",
    "try { $bytes = [Text.Encoding]::ASCII.GetBytes([string]$code); $stream.Write($bytes, 0, $bytes.Length) }",
    'finally { $stream.Dispose() }; & $env:ComSpec /d /c "exit $code"',
    "} }",
].join(" ")

const sessions = new WeakMap<Terminal, { root: string; sequence: number }>()

export function powerShellStatus(shell: string) {
    if (process.platform !== "win32" || !/^(powershell|pwsh)(\.exe)?$/i.test(win32.basename(shell))) return undefined
    const root = DlineRuntimeFileManager.createTempFilePath(`status-${randomUUID()}`)
    return {
        environment: { DLINE_STATUS_ROOT: root },
        setup,
        bind: (terminal: Terminal) => sessions.set(terminal, { root, sequence: 0 }),
    }
}

/** ConPTY may publish shell integration before executeCommand accepts its first line.
 * Only the fixed, non-user initialization is written directly. Its native end event
 * must identify this terminal and the setup; never retry a submitted line. */
export function preparePowerShell(terminal: Terminal, command: string, timeoutMs: number, signal?: AbortSignal) {
    if (!sessions.has(terminal)) return undefined
    signal?.throwIfAborted()
    return new Promise<boolean>((resolve, reject) => {
        const finish = (error?: Error) => {
            clearTimeout(timer)
            signal?.removeEventListener("abort", abort)
            closed.dispose()
            ended.dispose()
            if (error) reject(error)
            else resolve(true)
        }
        const abort = () => finish(new Error("PowerShell setup cancelled"))
        const closed = window.onDidCloseTerminal((entry) => {
            if (entry === terminal) finish(new Error("PowerShell closed during setup"))
        })
        const ended = window.onDidEndTerminalShellExecution((event) => {
            if (event.terminal !== terminal) return
            const reported = event.execution.commandLine.value.trim()
            Logger.debug(
                `[TerminalExecution] PowerShell setup length=${command.length} reported=${reported.length} code=${event.exitCode}`,
            )
            if (reported !== command) return
            finish(event.exitCode === 0 ? undefined : new Error("PowerShell initialization failed"))
        })
        const timer = setTimeout(() => finish(new Error("PowerShell setup was not acknowledged")), timeoutMs)
        signal?.addEventListener("abort", abort, { once: true })
        try {
            terminal.sendText(command, true)
        } catch (error) {
            finish(error instanceof Error ? error : new Error("PowerShell setup could not be sent"))
        }
    })
}

export function statusFor(terminal: Terminal, command: string) {
    const session = sessions.get(terminal)
    if (!session) return undefined
    const sequence = ++session.sequence
    const path = `${session.root}.${sequence}.log`
    return {
        command: /[\r\n#]/.test(command)
            ? `Invoke-Dline ${sequence} {\n${command}\n}`
            : `Invoke-Dline ${sequence} { ${command} }`,
        read: () => consumeStatus(path),
    }
}

async function consumeStatus(path: string): Promise<number | undefined> {
    try {
        const file = await open(path, "r")
        try {
            const buffer = Buffer.alloc(12)
            const { bytesRead } = await file.read(buffer)
            const value = buffer.toString("utf8", 0, bytesRead)
            if (/^-?\d{1,10}$/.test(value)) return Number(value)
        } finally {
            await file.close()
            await unlink(path)
        }
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") Logger.debug("[Terminal] Cannot read PowerShell status")
    }
    return undefined
}
