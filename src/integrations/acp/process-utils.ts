import { type ChildProcess, spawn } from "node:child_process"
import path from "node:path"

/** Report whether an OS process with the given PID currently exists. */
export function isProcessAlive(pid: number): boolean {
    if (!Number.isInteger(pid) || pid <= 0) {
        return false
    }
    try {
        process.kill(pid, 0)
        return true
    } catch (error) {
        return (error as NodeJS.ErrnoException)?.code === "EPERM"
    }
}

function readCommandStdout(command: string, args: readonly string[], timeoutMs = 3000): Promise<string | undefined> {
    return new Promise<string | undefined>((resolve) => {
        let stdout = ""
        let settled = false
        const finish = (value: string | undefined) => {
            if (settled) return
            settled = true
            clearTimeout(timer)
            resolve(value)
        }

        let probe: ChildProcess
        try {
            probe = spawn(command, [...args], {
                shell: false,
                windowsHide: true,
                stdio: ["ignore", "pipe", "ignore"],
            })
        } catch {
            finish(undefined)
            return
        }

        const timer = setTimeout(() => {
            try {
                probe.kill()
            } catch {
                // Ignore already exited probe.
            }
            finish(undefined)
        }, timeoutMs)
        timer.unref?.()

        probe.stdout?.on("data", (chunk: Buffer) => {
            if (stdout.length < 8192) {
                stdout += chunk.toString("utf8")
            }
        })
        probe.on("error", () => finish(undefined))
        probe.on("close", (code) => finish(code === 0 ? stdout : undefined))
    })
}

/**
 * Verify that a live persisted PID still corresponds to the expected binary
 * (and optional CLI subcommand hint) before terminating it, guarding against
 * OS PID reuse after long idle intervals.
 */
export async function matchesExpectedProcess(pid: number, binaryPath: string, commandHint?: string): Promise<boolean> {
    if (!isProcessAlive(pid)) {
        return false
    }

    if (process.platform === "win32") {
        const output = await readCommandStdout("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"])
        if (!output) {
            return false
        }
        const firstLine = output
            .split(/\r?\n/)
            .map((line) => line.trim())
            .find((line) => line.startsWith('"'))
        if (!firstLine) {
            return false
        }
        const imageMatch = /^"([^"]+)"/.exec(firstLine)
        if (!imageMatch) {
            return false
        }
        const actualImage = imageMatch[1].toLowerCase()
        const lowerBinary = binaryPath.toLowerCase()
        if (lowerBinary.endsWith(".mjs")) {
            return actualImage === path.basename(process.execPath).toLowerCase()
        }
        if (/\.(cmd|bat)$/i.test(lowerBinary)) {
            return actualImage === "cmd.exe"
        }
        const expectedBase = path.basename(lowerBinary)
        return actualImage === expectedBase || actualImage === `${expectedBase}.exe`
    }

    const output = await readCommandStdout("ps", ["-p", String(pid), "-o", "args="])
    if (!output) {
        return false
    }
    const normalizedCmd = output.trim().toLowerCase()
    const expectedBase = path.basename(binaryPath).toLowerCase()
    if (!normalizedCmd.includes(expectedBase)) {
        return false
    }
    const trimmedHint = commandHint?.trim().toLowerCase()
    return !trimmedHint || normalizedCmd.includes(trimmedHint)
}

/** Terminate an OS process tree by PID without holding the original `ChildProcess` handle. */
export async function terminateProcessTreeByPid(pid: number): Promise<void> {
    if (!isProcessAlive(pid)) {
        return
    }

    if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
            let settled = false
            const done = () => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                resolve()
            }
            const timer = setTimeout(done, 5000)
            timer.unref?.()
            try {
                const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
                    windowsHide: true,
                    stdio: "ignore",
                })
                killer.on("error", done)
                killer.on("close", done)
            } catch {
                try {
                    process.kill(pid)
                } catch {
                    // Already terminated.
                }
                done()
            }
        })
        return
    }

    try {
        process.kill(pid, "SIGTERM")
    } catch {
        return
    }

    const deadline = Date.now() + 500
    while (Date.now() < deadline) {
        if (!isProcessAlive(pid)) {
            return
        }
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 50)
            timer.unref?.()
        })
    }

    if (isProcessAlive(pid)) {
        try {
            process.kill(pid, "SIGKILL")
        } catch {
            // Ignore already exited process.
        }
    }
}

/** Terminate a spawned ACP child process and any descendant processes without external dependencies. */
export async function terminateProcessTree(child: ChildProcess | undefined): Promise<void> {
    if (!child || child.exitCode !== null || child.killed) {
        return
    }
    const pid = child.pid
    if (!pid) {
        return
    }

    if (process.platform === "win32") {
        await new Promise<void>((resolve) => {
            try {
                const killer = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
                    windowsHide: true,
                    stdio: "ignore",
                })
                killer.on("error", () => resolve())
                killer.on("close", () => resolve())
            } catch {
                try {
                    child.kill()
                } catch {
                    // Already terminated.
                }
                resolve()
            }
        })
        return
    }

    try {
        child.kill("SIGTERM")
    } catch {
        return
    }

    await new Promise<void>((resolve) => {
        if (child.exitCode !== null) {
            resolve()
            return
        }
        const onExit = () => {
            clearTimeout(forceTimer)
            resolve()
        }
        const forceTimer = setTimeout(() => {
            child.off("exit", onExit)
            if (child.exitCode === null) {
                try {
                    child.kill("SIGKILL")
                } catch {
                    // Ignore already exited process.
                }
            }
            resolve()
        }, 500)
        forceTimer.unref?.()
        child.once("exit", onExit)
    })
}
