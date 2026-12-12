import type { ChildProcess } from "node:child_process"
import { _electron, type ElectronApplication } from "playwright"
import { beginHostTiming, bindHostTiming, recordHostClose } from "./functional-host-timing"
import { FUNCTIONAL_RESPONSE_MS } from "./response-timeout"

const hostProcesses = new WeakMap<ElectronApplication, ChildProcess>()

export async function launchElectronHost(options: Parameters<typeof _electron.launch>[0]): Promise<ElectronApplication> {
    const timing = beginHostTiming()
    const app = await _electron.launch(options).catch((error) => {
        timing?.record("launch-failed")
        throw error
    })
    // Playwright loses its process channel on disconnect; the launcher still owns the process.
    hostProcesses.set(app, app.process())
    if (timing) bindHostTiming(app, timing)
    return app
}

/** Preserve native Playwright close semantics where the caller owns that policy. */
export async function quitElectronHost(app: ElectronApplication | undefined): Promise<void> {
    if (!app) return
    recordHostClose(app)
    await app.close()
}

function waitForHostExit(host: ChildProcess): Promise<boolean> {
    if (host.exitCode !== null || host.signalCode !== null) return Promise.resolve(true)
    return new Promise((resolve) => {
        const finish = (exited: boolean) => {
            clearTimeout(timer)
            host.off("exit", onExit)
            resolve(exited)
        }
        const onExit = () => finish(true)
        const timer = setTimeout(() => finish(false), FUNCTIONAL_RESPONSE_MS)
        host.once("exit", onExit)
    })
}

/** Wait for the process that owns the profile, not for Playwright's close RPC to settle. */
export async function closeElectronHost(
    app: ElectronApplication | undefined,
    options?: { requireGraceful: boolean },
): Promise<void> {
    if (!app) return
    const host = hostProcesses.get(app) ?? app.process()
    const exited = waitForHostExit(host)
    if (host.exitCode === null && host.signalCode === null) {
        // A disconnected Playwright transport can reject (or leave the RPC pending) after a clean exit.
        void quitElectronHost(app).catch(() => undefined)
    }
    const exitedBeforeDeadline = await exited
    if (!exitedBeforeDeadline) {
        const killed = waitForHostExit(host)
        host.kill("SIGKILL")
        if (!(await killed)) throw new Error("VS Code process did not exit after SIGKILL")
    }
    // Let Node drain pending output before releasing pipe handles that outlive the host.
    // Playwright removes the host from worker cleanup on `close`, not on `exit`.
    await new Promise<void>((resolve) => setImmediate(resolve))
    for (const pipe of host.stdio) pipe?.destroy()
    if (options?.requireGraceful) {
        if (!exitedBeforeDeadline) throw new Error(`VS Code did not exit gracefully in ${FUNCTIONAL_RESPONSE_MS}ms`)
        if (host.exitCode !== 0) throw new Error(`VS Code did not exit cleanly: code=${host.exitCode}, signal=${host.signalCode}`)
    }
}
