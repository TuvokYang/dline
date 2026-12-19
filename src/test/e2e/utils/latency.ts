import { E2ETestHelper } from "@e2e/utils/helpers"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"

export async function createPanel(page: Page, marker: string): Promise<{ frame: Frame; marker: string; tab: Locator }> {
    const existing = new Set(page.frames())
    await page.getByRole("button", { name: "New Task", exact: true }).click()
    let frame: Frame | undefined
    await expect
        .poll(
            async () => {
                for (const candidate of page.frames()) {
                    if (existing.has(candidate) || candidate.isDetached() || !candidate.url().startsWith("vscode-webview://"))
                        continue
                    if (await candidate.locator("#root").count()) {
                        frame = candidate
                        return true
                    }
                }
                return false
            },
            { timeout: 30_000 },
        )
        .toBe(true)
    if (!frame) throw new Error("The concurrent Task panel was not created")
    await E2ETestHelper.dismissWhatsNewModal(frame)
    const groups = page.locator(".editor-group-container")
    const groupIndex = await groups.evaluateAll((elements) =>
        elements.findIndex((element) => element.classList.contains("active")),
    )
    if (groupIndex < 0) throw new Error("The active editor group was not found")
    const tabs = groups.nth(groupIndex).locator(".tabs-container > .tab")
    const tabIndex = await tabs.evaluateAll((elements) => elements.findIndex((element) => element.classList.contains("active")))
    if (tabIndex < 0) throw new Error("The active Task tab was not found")
    return { frame, marker, tab: tabs.nth(tabIndex) }
}

const TIMING_PATTERN =
    /\[Task (\d+)\] API timing: request=(\d+), localPrepareMs=(\d+), upstreamTtfbMs=(\d+), streamMs=(\d+), totalMs=(\d+), activeTasks=(\d+)/g

export function timings(output: string) {
    return Array.from(output.matchAll(TIMING_PATTERN), (match) => ({
        taskId: match[1],
        request: Number(match[2]),
        localPrepareMs: Number(match[3]),
        streamMs: Number(match[5]),
        totalMs: Number(match[6]),
        activeTasks: Number(match[7]),
    }))
}

interface InputTiming {
    submittedAt: number
    paint: number
    pending: number
    confirmed: number
    hidden: number
    frameMs: number
}

type MeasuredWindow = Window & { latency?: InputTiming }

export async function steer(frame: Frame, marker: string) {
    const input = frame.getByTestId("chat-input")
    await input.fill(marker)
    await input.evaluate((element) => {
        const target = window as MeasuredWindow
        const sample = { submittedAt: -1, paint: -1, pending: -1, confirmed: -1, hidden: Number(document.hidden), frameMs: -1 }
        target.latency = sample
        element.addEventListener(
            "keydown",
            () => {
                const start = performance.now()
                requestAnimationFrame((first) =>
                    requestAnimationFrame((second) => {
                        sample.frameMs = second - first
                        sample.paint = performance.now() - start
                    }),
                )
            },
            { once: true },
        )
        const observe = (event: Event) => {
            if ((event as KeyboardEvent).code !== "KeyS") return
            element.removeEventListener("keydown", observe)
            sample.submittedAt = Date.now()
            const start = performance.now()
            const observer = new MutationObserver(() => {
                const toggle = document.querySelector('[data-testid="input-queue-toggle"]')
                if (!toggle) return
                if (sample.pending < 0) sample.pending = performance.now() - start
                if (!toggle.querySelector('[role="status"]')) {
                    sample.confirmed = performance.now() - start
                    observer.disconnect()
                }
            })
            observer.observe(document.body, { childList: true, subtree: true })
        }
        element.addEventListener("keydown", observe)
    })
    await input.press("x")
    await input.press("Control+Alt+s")
    await frame.waitForFunction(() => {
        const value = (window as MeasuredWindow).latency
        return value && value.paint >= 0 && value.confirmed >= 0
    })
    return frame.evaluate(() => (window as MeasuredWindow).latency!)
}
