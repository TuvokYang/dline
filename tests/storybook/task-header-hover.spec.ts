import { expect, test } from "@playwright/test"

for (const width of [360, 1280]) {
    test(`task title image owns its hover inside the chat column at ${width}px`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 640 })
        await page.goto("/iframe.html?id=chat-attachment-preview--task-title&viewMode=story")
        const column = page.getByTestId("chat-column")
        const image = column.locator("[data-resource-chip] img")
        const preview = page.locator('[data-slot="tooltip-content"]').filter({ has: page.locator("img") })
        const details = page.locator('[data-slot="hover-card-content"][role="tooltip"]')
        await image.waitFor()
        await page.clock.install()
        await image.hover()
        // Advance past both the image delay and the longer task-details delay.
        await page.clock.runFor(1400)
        await expect(preview).toBeVisible()
        expect.soft(await details.isVisible()).toBe(false)
        const bounds = await column.boundingBox()
        const box = await preview.boundingBox()
        if (!bounds || !box) throw new Error("Missing image preview geometry")
        expect(box.x).toBeGreaterThanOrEqual(bounds.x)
        expect(box.x + box.width).toBeLessThanOrEqual(bounds.x + bounds.width)
        await page.screenshot({ path: testInfo.outputPath("task-image.png") })

        const text = column.getByText("这里的丝印间距不一致", { exact: false })
        await text.hover()
        await page.clock.runFor(1400)
        await expect(details).toBeVisible()
        await expect(preview).toBeHidden()
        await image.hover()
        await page.clock.runFor(1400)
        await expect(preview).toBeVisible()
        await expect(details).toBeHidden()
    })

    for (const story of ["collapsed", "long-task-text"]) {
        test(`task header ${story} shows complete details at ${width}px`, async ({ page }, testInfo) => {
            await page.setViewportSize({ width, height: 640 })
            await page.goto(`/iframe.html?id=views-components-taskheader--${story}&viewMode=story`)
            const trigger = page.getByLabel("Task details", { exact: true })
            await expect(trigger).toBeVisible()
            await page.evaluate(() => document.fonts.ready)
            await trigger.hover()
            const preview = page.getByRole("tooltip")
            await expect(preview).toBeVisible()
            await expect(preview.locator("dd").first()).toHaveText("storybook-task-123")
            if (story === "collapsed") {
                await expect(preview.locator("dd").last()).toHaveText(
                    "Create a responsive navigation component for a React application",
                )
            } else {
                await expect(preview.locator("dd").last()).toContainText("10. Analytics integration")
            }

            const box = await preview.boundingBox()
            if (!box) throw new Error("Task preview geometry is unavailable")
            expect(box.x).toBeGreaterThanOrEqual(7)
            expect(box.x + box.width).toBeLessThanOrEqual(width - 7)
            expect(box.y).toBeGreaterThanOrEqual(7)
            expect(box.y + box.height).toBeLessThanOrEqual(633)
            const layout = await preview.evaluate((element) => ({
                horizontalOverflow: element.scrollWidth > element.clientWidth + 1,
                scrollable: element.scrollHeight > element.clientHeight + 1,
            }))
            expect(layout.horizontalOverflow).toBe(false)
            await preview.hover()
            await expect(preview).toBeVisible()
            if (width === 360 && story === "long-task-text") {
                expect(layout.scrollable).toBe(true)
                await page.mouse.wheel(0, 2_000)
                await expect
                    .poll(() => preview.evaluate((element) => element.scrollHeight - element.clientHeight - element.scrollTop))
                    .toBeLessThanOrEqual(2)
            }
            await page.screenshot({ path: testInfo.outputPath("task-details-hover.png") })
            await page.keyboard.press("Escape")
            await expect(preview).toBeHidden()
            await trigger.focus()
            await expect(preview).toBeVisible()
        })
    }
}
