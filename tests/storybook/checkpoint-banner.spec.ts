import { expect, test } from "@playwright/test"

for (const width of [300, 920]) {
    test(`checkpoint failure keeps its last line and actions reachable at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 540 })
        await page.goto("/iframe.html?id=views-components-taskheader--with-checkpoint-error&viewMode=story")
        const alert = page.getByRole("alert").filter({ hasText: "initialization timed out" })
        await expect(alert).toContainText("or disabling checkpoints.")
        const body = alert.getByText(/initialization timed out/)
        const geometry = await body.evaluate((element) => {
            element.scrollTop = element.scrollHeight
            return {
                remaining: element.scrollHeight - element.scrollTop - element.clientHeight,
                overflow: element.scrollWidth - element.clientWidth,
                last: element.textContent?.endsWith("/file.ts"),
            }
        })
        expect(geometry.last).toBe(true)
        expect(geometry.remaining).toBeLessThanOrEqual(1)
        expect(geometry.overflow).toBeLessThanOrEqual(1)
        for (const name of ["Retry Checkpoints", "Checkpoint settings"]) {
            await expect(alert.getByRole("button", { name })).toBeInViewport({ ratio: 1 })
        }
    })
}
