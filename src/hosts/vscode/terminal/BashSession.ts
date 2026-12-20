import { randomUUID } from "node:crypto"
import { unlink } from "node:fs/promises"
import { posix } from "node:path"
import { setTimeout as delay } from "node:timers/promises"
import { DlineRuntimeFileManager } from "@services/runtime-files"
import pWaitFor from "p-wait-for"
import { type Terminal, type Window, window } from "vscode"

const sessions = new WeakMap<Terminal, { root: string; stream: string; sequence: number }>()

export interface BashSubmission {
    line: string
    proof: string
    frame: string
}

// A private, non-printing OSC identifies the stream, never the exit status.
const OSC = 6973
const setup = [
    "__dline_session=$DLINE_BASH_SESSION; __dline_stream=$DLINE_BASH_STREAM; unset DLINE_BASH_SESSION DLINE_BASH_STREAM;",
    "Dline() { local last=$?;",
    '(set -C; : > "$__dline_session.$1.log");',
    `if [[ $1 != 0 ]]; then builtin printf '\\033]${OSC};%s;%s\\007' "$__dline_stream" "$1"; fi;`,
    'return "$last"; }',
].join(" ")

// VS Code can report just one wrapped row. Confirm the submission separately without
// putting command text, output or a visible delimiter in the acknowledgment.
export function bashSession(shell: string) {
    // Git Bash runs under ConPTY and does not share the Unix shell's prompt boundaries.
    if (posix.basename(shell) !== "bash") return undefined
    const root = DlineRuntimeFileManager.createTempFilePath(`bash-${randomUUID()}`)
    const stream = randomUUID()
    return {
        environment: { DLINE_BASH_SESSION: root.replaceAll("\\", "/"), DLINE_BASH_STREAM: stream },
        setup,
        bind: (terminal: Terminal) => sessions.set(terminal, { root, stream, sequence: 0 }),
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

export function bashSubmission(terminal: Terminal, command: string): BashSubmission | undefined {
    const session = sessions.get(terminal)
    if (!session) return undefined
    const sequence = ++session.sequence
    return {
        line: `Dline ${sequence}; ${command}`,
        proof: `${session.root}.${sequence}.log`,
        frame: `\x1b]${OSC};${session.stream};${sequence}`,
    }
}

/** Ignore prompt bytes and unrelated streams. Keep only enough carry for a split OSC, including its terminator. */
export async function readBashOutput(reader: AsyncIterator<string>, frame: string, active: () => boolean) {
    const endings = [`${frame}\x07`, `${frame}\x1b\\`]
    let carry = ""
    while (active()) {
        const chunk = await reader.next()
        if (chunk.done) return undefined
        const data = carry + chunk.value
        for (const boundary of endings) {
            const offset = data.indexOf(boundary)
            if (offset < 0) continue
            let first = data.slice(offset + boundary.length)
            if (!first) return reader
            const output: AsyncIterator<string> = {
                next() {
                    if (!first) return reader.next()
                    const value = first
                    first = ""
                    return Promise.resolve({ done: false, value })
                },
                return: reader.return?.bind(reader),
            }
            return output
        }
        carry = data.slice(-frame.length - 1)
    }
    return undefined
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
