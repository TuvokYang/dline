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

/**
 * Playwright's Electron close waits for the app to quit, which never settles when
 * window teardown hangs. Bound it and terminate the host, then wait for the exit so a
 * later launch cannot race a process that still owns the profile directory.
 */
export async function closeElectronHost(
    app: ElectronApplication | undefined,
    options?: { requireGraceful: boolean },
): Promise<void> {
    if (!app) return
    const host = hostProcesses.get(app) ?? app.process()
    if (host.exitCode !== null || host.signalCode !== null) return
    let deadline: ReturnType<typeof setTimeout> | undefined
    let closeFailure: unknown
    try {
        await Promise.race([
            quitElectronHost(app),
            new Promise<never>((_, reject) => {
                deadline = setTimeout(
                    () => reject(new Error(`VS Code did not close in ${FUNCTIONAL_RESPONSE_MS}ms`)),
                    FUNCTIONAL_RESPONSE_MS,
                )
            }),
        ])
    } catch (error) {
        closeFailure = error
        host.kill("SIGKILL")
    } finally {
        clearTimeout(deadline)
    }
    if (host.exitCode === null && host.signalCode === null) {
        await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, FUNCTIONAL_RESPONSE_MS)
            host.once("exit", () => {
                clearTimeout(timer)
                resolve()
            })
        })
    }
    // On teardown preserve the failure that ended the test; during a real restart report it.
    if (options?.requireGraceful && closeFailure !== undefined) throw closeFailure
}
