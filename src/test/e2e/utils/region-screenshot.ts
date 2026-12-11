import { writeFile } from "node:fs/promises"
import type { ElectronApplication, Locator, Page } from "@playwright/test"

type CaptureBounds = { x: number; y: number; width: number; height: number }

/** Capture the visible workbench without the Playwright renderer screenshot that can stall after font readiness. */
export async function captureWindow(app: ElectronApplication, page: Page, bounds?: CaptureBounds): Promise<Buffer> {
    const window = await app.browserWindow(page)
    try {
        const png = await window.evaluate(async (browserWindow, rect) => {
            const image = rect ? await browserWindow.capturePage(rect) : await browserWindow.capturePage()
            if (image.isEmpty()) throw new Error("Electron returned an empty window capture")
            return image.toPNG().toString("base64")
        }, bounds)
        return Buffer.from(png, "base64")
    } finally {
        await window.dispose()
    }
}

/** Capture an already asserted Webview region without scrolling or waiting for it to become stable again. */
export async function captureRegion(app: ElectronApplication, target: Locator, path: string): Promise<void> {
    const clip = await target.boundingBox()
    if (!clip) throw new Error(`No visible bounds for screenshot: ${path}`)
    const x = Math.floor(clip.x)
    const y = Math.floor(clip.y)
    const bounds = { x, y, width: Math.ceil(clip.x + clip.width) - x, height: Math.ceil(clip.y + clip.height) - y }
    await writeFile(path, await captureWindow(app, target.page(), bounds))
}
