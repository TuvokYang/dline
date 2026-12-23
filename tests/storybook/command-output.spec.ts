import { expect, type Locator, test } from "@playwright/test"

test.use({ screenshot: "off", trace: "off" })

async function checkHandle(card: Locator, expanded: boolean) {
    const result = card.getByTestId("command-output")
    const handle = result.getByTestId("expand-handle")
    await expect(handle).toHaveAttribute("aria-expanded", String(expanded))
    const layout = await card.evaluate((element) => {
        const output = element.querySelector('[data-testid="command-output"]')!
        const pane = output.querySelector('[data-testid="command-output-scroll"]')!
        const button = output.querySelector('[data-testid="expand-handle"]')!
        const footer =
            output.querySelector('[data-testid="command-log-row"]') ??
            element.querySelector('[data-testid="command-workdirectory"]')!
        const rect = button.getBoundingClientRect()
        const bounds = pane.getBoundingClientRect()
        const style = getComputedStyle(button)
        return {
            center: (rect.left + rect.right - bounds.left - bounds.right) / 2,
            gap: rect.top - (bounds.top + pane.clientTop + pane.clientHeight),
            footerGap: footer.getBoundingClientRect().top - rect.bottom,
            ratio: rect.width / rect.height,
            arc:
                Math.min(Number.parseFloat(style.borderTopLeftRadius), Number.parseFloat(style.borderTopRightRadius)) >=
                rect.height,
            height: pane.clientHeight,
        }
    })
    expect(Math.abs(layout.center)).toBeLessThanOrEqual(1)
    expect(layout.ratio).toBeCloseTo(2)
    expect(layout.arc).toBe(true)
    expect(layout.gap).toBeGreaterThanOrEqual(-0.5)
    if (!expanded) expect(layout.gap).toBeLessThanOrEqual(4)
    expect(Math.abs(layout.footerGap)).toBeLessThanOrEqual(1)
    return layout.height
}

for (const width of [340, 960]) {
    test(`command output keeps its centered toggle clear of text, logs and the directory at ${width}px`, async ({ page }) => {
        await page.setViewportSize({ width, height: 820 })
        await page.goto("/iframe.html?id=views-chat-tool-cards--command-split&viewMode=story")
        const chat = page.getByTestId("chat-cards")
        const finished = chat.locator('[data-testid="command-card"][data-status="success"]')
        await finished.getByRole("button", { name: "npm run test:unit", exact: true }).click()
        await expect(finished.getByTestId("command-log-row")).toHaveCount(0)
        const running = chat.locator('[data-testid="command-card"][data-status="running"]')
        await expect(running.getByTestId("command-log-row")).toBeVisible()
        for (const card of [finished, running]) {
            const pane = card.getByTestId("command-output-scroll")
            const handle = card.getByTestId("command-output").getByTestId("expand-handle")
            const preview = await checkHandle(card, false)
            await handle.click()
            expect(await checkHandle(card, true)).toBeGreaterThan(preview)
            expect(await pane.evaluate((region) => region.scrollHeight - region.clientHeight)).toBeGreaterThan(0)
            await pane.evaluate((region) => {
                region.scrollTop = 0
            })
            await expect.poll(() => pane.evaluate((region) => region.scrollTop)).toBe(0)
            await pane.evaluate((region) => {
                region.scrollTop = region.scrollHeight
            })
            await expect
                .poll(() => pane.evaluate((region) => region.scrollHeight - region.scrollTop - region.clientHeight))
                .toBeLessThanOrEqual(1)
            await handle.press("Enter")
            expect(await checkHandle(card, false)).toBe(preview)
            await expect(card.getByTestId("command-workdirectory")).toBeVisible()
        }
    })
}
