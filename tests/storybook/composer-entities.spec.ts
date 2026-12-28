import { expect, test } from "@playwright/test"

for (const theme of ["dark", "light"]) {
    test(`recognized commands, skills and mentions keep their text (${theme})`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width: 410, height: 640 })
        await page.goto(`/iframe.html?id=views-chat--composer-toolbar&viewMode=story&globals=theme:vs_${theme}`)
        const input = page.getByTestId("chat-input")
        await input.waitFor()
        // The Webview entry also loads main.css; the Storybook decorator only loads index.css.
        await page.addStyleTag({ path: "webview-ui/src/main.css" })
        const foreground = await input.evaluate((element) => getComputedStyle(element).color)
        expect(foreground).not.toBe("rgba(0, 0, 0, 0)")
        await input.click()
        for (const [typed, selected] of [
            ["/newtask", "/cmd:newtask"],
            ["/skills:check-layout", "/skills:check-layout"],
            ["@problems", ""],
        ]) {
            await page.keyboard.type(typed)
            const token = input.locator("[data-composer-text]").filter({ hasText: typed })
            await expect(token).toHaveText(typed)
            await expect(token).not.toHaveCSS("background-color", "rgba(0, 0, 0, 0)")
            await expect(token).toHaveCSS("color", foreground)
            await page.screenshot({ path: testInfo.outputPath(`${typed.slice(1).replace(":", "-")}.png`) })
            await page.keyboard.press("Backspace")
            await expect(input).toHaveText(typed.slice(0, -1))
            await page.keyboard.type(typed.slice(-1))
            await expect(token).toHaveCSS("color", foreground)
            if (selected) {
                await expect(page.getByTestId("slash-commands-menu").getByRole("option", { selected: true })).toBeVisible()
                await page.keyboard.press("Tab")
                const label = input.getByRole("group").getByText(selected, { exact: true })
                await expect(label).toBeVisible()
                await expect(label).toHaveCSS("color", foreground)
            }
            await page.keyboard.press("Escape")
            await page.keyboard.press("ControlOrMeta+a")
            await page.keyboard.press("Backspace")
            await expect(input).toHaveText("")
        }
    })
}
