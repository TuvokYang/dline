import { appendFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { type ElectronApplication, type Page, test } from "@playwright/test"
import type { BrowserContext } from "playwright"

export const HOST_TIMING_DIR = "functional-host-timing"

export interface HostEvent {
    hostId: string
    workerIndex: number
    at: number
    kind:
        | "launch"
        | "connected"
        | "launch-failed"
        | "first-window"
        | "sidebar-ready"
        | "composer-ready"
        | "close"
        | "exit"
        | "checkout"
    testId?: string
    window?: number
    reused?: boolean
}

interface HostTiming {
    record: (kind: HostEvent["kind"], details?: Pick<HostEvent, "testId" | "window" | "reused">) => void
    windows: WeakMap<Page, WindowTiming>
    windowCount: number
    closing?: boolean
    exited?: boolean
}

interface WindowTiming {
    id: number
    sidebarReady: boolean
    composerReady: boolean
}

const apps = new WeakMap<ElectronApplication, HostTiming>()
const contexts = new WeakMap<BrowserContext, HostTiming>()
let hostCount = 0

export function beginHostTiming(): HostTiming | undefined {
    const { project, workerIndex, testId } = test.info()
    if (project.metadata.functionalTiming !== true) return

    const hostId = `${process.pid}-${++hostCount}`
    const directory = join(project.outputDir, HOST_TIMING_DIR)
    const file = join(directory, `${process.pid}.jsonl`)
    const record: HostTiming["record"] = (kind, details) => {
        const event: HostEvent = { hostId, workerIndex, at: Date.now(), kind, ...details }
        // Worker shutdown can happen after the last test has already been reported.
        // Keep its records outside any one test's output directory.
        try {
            mkdirSync(directory, { recursive: true })
            appendFileSync(file, `${JSON.stringify(event)}\n`)
        } catch (error) {
            console.warn(`[E2E timing] Could not write ${kind}: ${String(error)}`)
        }
    }
    record("launch", { testId })
    return { record, windows: new WeakMap(), windowCount: 0 }
}

export function bindHostTiming(app: ElectronApplication, timing: HostTiming): void {
    const child = app.process()
    apps.set(app, timing)
    contexts.set(app.context(), timing)
    timing.record("connected")
    const recordExit = () => {
        timing.exited = true
        timing.record("exit")
    }
    if (child.exitCode !== null || child.signalCode !== null) recordExit()
    else child.once("exit", recordExit)
}

function getWindowTiming(page: Page): { host: HostTiming; window: WindowTiming } | undefined {
    const host = contexts.get(page.context())
    if (!host) return
    let window = host.windows.get(page)
    if (!window) {
        window = { id: ++host.windowCount, sidebarReady: false, composerReady: false }
        host.windows.set(page, window)
    }
    return { host, window }
}

export function recordFirstWindow(page: Page): void {
    const timing = getWindowTiming(page)
    if (timing) timing.host.record("first-window", { window: timing.window.id })
}

export function recordWindowReady(page: Page, surface: "sidebar" | "composer"): void {
    const timing = getWindowTiming(page)
    if (!timing) return
    const key = surface === "sidebar" ? "sidebarReady" : "composerReady"
    if (timing.window[key]) return
    timing.window[key] = true
    timing.host.record(`${surface}-ready`, { window: timing.window.id })
}

export function recordHostCheckout(app: ElectronApplication, reused: boolean): void {
    apps.get(app)?.record("checkout", { testId: test.info().testId, reused })
}

export function recordHostClose(app: ElectronApplication): void {
    const timing = apps.get(app)
    if (!timing || timing.exited || timing.closing) return
    timing.closing = true
    timing.record("close")
}
