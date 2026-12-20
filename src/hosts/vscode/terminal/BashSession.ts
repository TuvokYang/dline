import { randomUUID } from "node:crypto"
import { unlink } from "node:fs/promises"
import { posix } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { DlineRuntimeFileManager } from "@services/runtime-files"
import pWaitFor from "p-wait-for"
import { type Terminal, type Window, window } from "vscode"

const sessions = new WeakMap<Terminal, { root: string; sequence: number }>()
const claimed = new WeakSet<object>()

// VS Code can report just one wrapped row. Confirm the submission separately without
// putting command text, output or a visible delimiter in the acknowledgment.
export function bashSession(shell: string) {
    // Git Bash runs under ConPTY and does not share the Unix shell's prompt boundaries.
    if (posix.basename(shell) !== "bash") return undefined
    const root = DlineRuntimeFileManager.createTempFilePath(`bash-${randomUUID()}`)
    return {
        environment: { DLINE_BASH_SESSION: root.replaceAll("\\", "/") },
        setup: `__dline_session=$DLINE_BASH_SESSION; unset DLINE_BASH_SESSION; Dline() { local last=$?; (set -C; : > "$__dline_session.$1.log"); return "$last"; }`,
        bind: (terminal: Terminal) => sessions.set(terminal, { root, sequence: 0 }),
    }
}

export function prepareBash(terminal: Terminal, command: string, timeout: number): Promise<void> | undefined {
    const session = sessions.get(terminal)
    if (!session) return undefined
    return initialize(terminal, command, `${session.root}.0.log`, timeout)
}

async function initialize(terminal: Terminal, command: string, path: string, timeout: number): Promise<void> {
    let ended = false
    const subscription = (window as Window).onDidEndTerminalShellExecution?.((event) => {
        if (event.terminal === terminal) ended = true
    })
    try {
        terminal.sendText(`${command}; Dline 0`, true)
        await pWaitFor(
            () => {
                if (terminal.exitStatus) throw new Error("Bash closed during initialization")
                return (!subscription || ended) && consume(path)
            },
            { interval: 25, timeout },
        )
    } finally {
        subscription?.dispose()
    }
}

export function bashSubmission(terminal: Terminal, command: string) {
    const session = sessions.get(terminal)
    if (!session) return undefined
    const sequence = ++session.sequence
    return { line: `Dline ${sequence}; ${command}`, proof: `${session.root}.${sequence}.log` }
}

/** A wrapped prefix must carry this invocation; a tail must end exactly at the submitted boundary. */
export function claimBash(execution: object, line: string, reported: string | undefined): boolean {
    if (!reported || claimed.has(execution)) return false
    const invocation = line.slice(0, line.indexOf(";"))
    if (!(reported.startsWith(invocation) && line.startsWith(reported)) && !line.endsWith(reported)) return false
    claimed.add(execution)
    return true
}

/** Only the current submission may consume its acknowledgment; the owner bounds the wait. */
export async function confirmBash(path: string, active: () => boolean): Promise<void> {
    while (active()) {
        if (await consume(path)) return
        await delay(25)
    }
}

async function consume(path: string): Promise<boolean> {
    try {
        await unlink(path)
        return true
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
        return false
    }
}
