import { expect, type Locator, test } from "@playwright/test"

async function buttonStyle(button: Locator) {
    return button.evaluate(async (element) => {
        await Promise.all(element.getAnimations().map((animation) => animation.finished))
        const style = getComputedStyle(element)
        return {
            background: style.backgroundColor,
            border: style.borderWidth,
            radius: style.borderRadius,
            outline: style.outline,
            offset: style.outlineOffset,
        }
    })
}

for (const theme of ["dark", "light"]) {
    test(`usage matches the adjacent toolbar action (${theme})`, async ({ page }) => {
        await page.goto(`/iframe.html?id=views-chat--composer-toolbar&viewMode=story&globals=theme:vs_${theme}`)
        await page.getByTestId("chat-input").waitFor()
        await page.addStyleTag({ path: "webview-ui/src/main.css" })
        const usage = page.locator('[data-chat-input-slot="provider-usage"]')
        const tier = page.locator('[data-chat-input-slot="service-tier"]').getByRole("button")
        const idle = await buttonStyle(tier)
        expect(idle.background).toBe("rgba(0, 0, 0, 0)")
        expect(await buttonStyle(usage)).toEqual(idle)

        await tier.hover()
        const hover = await buttonStyle(tier)
        expect(hover.background).not.toBe(idle.background)
        expect(hover.outline).toContain("dashed")
        await usage.hover()
        expect(await buttonStyle(usage)).toEqual(hover)
        await usage.click()
        await expect(page.locator('[data-usage-surface="details"]')).toBeVisible()
        await page.mouse.move(1, 1)
        expect(await buttonStyle(usage)).toEqual({ ...hover, background: idle.background })
        await page.keyboard.press("Escape")
        await tier.focus()
        await page.keyboard.press("Tab")
        await expect(usage).toBeFocused()
        expect(await buttonStyle(usage)).toEqual(hover)
    })

    test(`composer controls stay separate and usable on resize (${theme})`, async ({ page }, testInfo) => {
        await page.goto(`/iframe.html?id=views-chat--composer-toolbar&viewMode=story&globals=theme:vs_${theme}`)
        await page.getByTestId("chat-input").waitFor()
        const profile = page.locator('[data-chat-input-slot="profile"]').getByRole("button")
        const usage = page.locator('[data-chat-input-slot="provider-usage"]')
        const modes = page.getByTestId("mode-switch").getByRole("switch")
        await expect(modes).toHaveCount(2)
        await expect(profile).toContainText("codex:workspace-primary-model:2")
        await expect(usage).toBeVisible()
        await expect(page.locator('[data-chat-input-slot="thinking"]')).toBeVisible()
        await expect(page.locator('[data-chat-input-slot="model"]')).toBeVisible()
        await page.evaluate(() => document.fonts.ready)

        for (const width of [494, 360, 280, 960]) {
            await page.setViewportSize({ width, height: 680 })
            const rects = await page.locator('[data-chat-input-slot], [data-testid="mode-switch"]').evaluateAll((items) =>
                items.map((item) => {
                    const { left, right, top, bottom } = item.getBoundingClientRect()
                    return { name: item.getAttribute("data-chat-input-slot") ?? "mode", left, right, top, bottom }
                }),
            )
            for (const [index, rect] of rects.entries()) {
                expect(rect.right - rect.left, rect.name).toBeGreaterThanOrEqual(18)
                expect(rect.right, rect.name).toBeLessThanOrEqual(width)
                for (const other of rects.slice(index + 1)) {
                    if (rect.top < other.bottom && other.top < rect.bottom) {
                        expect(rect.right, `${width}px: ${rect.name} and ${other.name}`).toBeLessThanOrEqual(other.left)
                    }
                }
            }
            await page.locator(".chat-composer").screenshot({ path: testInfo.outputPath(`toolbar-${width}.png`) })
            for (const half of await modes.all()) await half.click({ trial: true })
            await usage.click()
            await expect(page.locator('[data-usage-surface="details"]')).toBeVisible()
            await page.keyboard.press("Escape")
            await profile.click()
            await expect(page.getByTestId("profile-menu")).toBeVisible()
            await page.keyboard.press("Escape")
            await expect(page.getByTestId("profile-menu")).toBeHidden()
        }
    })
}
