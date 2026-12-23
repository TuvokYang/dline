import { expect, test } from "@playwright/test"

test.use({ screenshot: "off", trace: "off" })

test("centers the queue summary between the toolbar text and the composer at editor font sizes", async ({ page }) => {
    await page.goto("/iframe.html?id=chat-input-queue-overlay--collapsed&viewMode=story")
    const queue = page.getByTestId("input-queue-toggle")
    await expect(queue).toBeVisible()
    await expect(page.getByTestId("worktree-indicator")).toBeVisible()
    await page.evaluate(() => document.fonts.ready)

    let previousSize = 0
    for (const size of [12, 13, 18]) {
        const metrics = await queue.evaluate((button, fontSize) => {
            document.documentElement.style.setProperty("--vscode-font-size", `${fontSize}px`)
            const branch = document.querySelector('[data-testid="worktree-indicator"]')!
            const input = document.querySelector('[data-testid="composer-preview"]')!.getBoundingClientRect()
            const labels = Array.from(button.querySelectorAll("span"), (label) => label.getBoundingClientRect())
            const center = (rect: DOMRect) => (rect.top + rect.bottom) / 2
            const middle = (branch.querySelector("span")!.getBoundingClientRect().bottom + input.top) / 2
            const arrow = center(button.querySelector("svg")!.getBoundingClientRect())
            return {
                font: Number.parseFloat(getComputedStyle(button).fontSize),
                heights: labels.map((label) => label.height),
                offsets: labels.map((label) => Math.abs(center(label) - middle)),
                iconOffsets: labels.map((label) => Math.abs(center(label) - arrow)),
            }
        }, size)
        expect(metrics.font).toBeGreaterThan(previousSize)
        previousSize = metrics.font
        expect(metrics.heights).toHaveLength(2)
        expect.soft(Math.max(...metrics.offsets), `vertical imbalance at ${size}px`).toBeLessThanOrEqual(1)
        expect.soft(Math.max(...metrics.iconOffsets), `arrow at ${size}px`).toBeLessThanOrEqual(1)
        expect.soft(metrics.heights[0], `line boxes at ${size}px`).toBeCloseTo(metrics.heights[1], 1)
    }
})
