import { randomUUID } from "node:crypto"
import { open, unlink } from "node:fs/promises"
import { win32 } from "node:path"
import { DlineRuntimeFileManager } from "@services/runtime-files"
import pWaitFor from "p-wait-for"
import type { Terminal } from "vscode"
import * as vscode from "vscode"
import { Logger } from "@/shared/services/Logger"

// PowerShell integration can reduce any native failure to 1. Keep the exact
// status out of scrollback. Each submission owns a different numeric-only file.
const setup = [
    "$global:DlineStatusRoot = $env:DLINE_STATUS_ROOT; Remove-Item Env:DLINE_STATUS_ROOT;",
    "function global:Invoke-Dline([int]$sequence, [scriptblock]$action) {",
    "$global:LASTEXITCODE = 0; & $action; $ok = $?; $code = [int]$LASTEXITCODE;",
    "if (!$ok -and !$code) { $code = 1 };",
    "if ($code) {",
    "$stream = [IO.File]::Open(\"$global:DlineStatusRoot.$sequence.log\", 'CreateNew', 'Write');",
    "try { $bytes = [Text.Encoding]::ASCII.GetBytes([string]$code); $stream.Write($bytes, 0, $bytes.Length) }",
    'finally { $stream.Dispose() }; & $env:ComSpec /d /c "exit $code"',
    "} }; [IO.File]::Open($global:DlineStatusRoot, 'CreateNew', 'Write').Dispose()",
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

export function preparePowerShell(terminal: Terminal, command: string, timeout: number): Promise<void> | undefined {
    const session = sessions.get(terminal)
    if (!session || !terminal.sendText) return undefined
    return initialize(terminal, command, session.root, timeout)
}

export function matchesLine(execution: unknown, line: string): boolean {
    if (!execution || typeof execution !== "object" || !("commandLine" in execution)) return false
    const command = execution.commandLine
    if (!command || typeof command !== "object" || !("value" in command)) return false
    return typeof command.value === "string" && command.value.trim() === line
}

async function initialize(terminal: Terminal, command: string, root: string, timeout: number): Promise<void> {
    // The file confirms the function was installed, but the host may still be processing its command.
    let ended = false
    const subscription = (vscode.window as vscode.Window).onDidEndTerminalShellExecution?.((event) => {
        if (event.terminal === terminal && matchesLine(event.execution, command)) ended = true
    })
    try {
        terminal.sendText(command, true)
        await pWaitFor(
            async () => {
                if (terminal.exitStatus) throw new Error("PowerShell closed during initialization")
                if (subscription && !ended) return false
                try {
                    await unlink(root)
                    return true
                } catch (error) {
                    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
                    return false
                }
            },
            { interval: 25, timeout },
        )
    } finally {
        subscription?.dispose()
    }
}

export function statusFor(terminal: Terminal, command: string) {
    const session = sessions.get(terminal)
    if (!session) return undefined
    const sequence = ++session.sequence
    const path = `${session.root}.${sequence}.log`
    return {
        command: `Invoke-Dline ${sequence} { ${command} }`,
        firstLine:
            sequence === 1 && !/[\r\n]/.test(command) && !!(vscode.window as vscode.Window).onDidStartTerminalShellExecution,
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
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") Logger.warn("[Terminal] Cannot read PowerShell status")
    }
    return undefined
}
