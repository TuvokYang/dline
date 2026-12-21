import { expect, test } from "@playwright/test"

for (const theme of ["dark", "light"]) {
    test(`context settings use ${theme} native steppers independently of OS preference`, async ({ page }, info) => {
        await page.emulateMedia({ colorScheme: theme === "dark" ? "light" : "dark" })
        await page.setViewportSize({ width: 360, height: 780 })
        await page.goto(`/iframe.html?id=views-settings-context-manager--intervals&viewMode=story&globals=theme:vs_${theme}`)
        await expect(page.locator("body")).toHaveAttribute("data-vscode-theme-kind", `vscode-${theme}`)
        const field = page.locator("#focus-progressRounds")
        await field.hover()
        await field.focus()
        await field.screenshot({ path: info.outputPath(`stepper-${theme}.png`) })
        await expect(field).toHaveCSS("color-scheme", theme)
        await field.press("ArrowUp")
        await expect(field).toHaveValue("4")
        await field.press("ArrowDown")
        await expect(field).toHaveValue("3")
    })
}
