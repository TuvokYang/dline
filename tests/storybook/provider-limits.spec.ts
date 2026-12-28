import { expect, test } from "@playwright/test"
import { PROVIDER_OPTIONS } from "../../src/shared/providers/providers"

test("each provider exposes two independent token limits in its normal Profile editor", async ({ page }, testInfo) => {
    await page.setViewportSize({ width: 420, height: 780 })
    await page.goto("/iframe.html?id=settings-providers-layouts--all-providers&viewMode=story")
    const picker = page.getByRole("combobox", { name: "Provider", exact: true })
    await expect(picker.locator("option")).toHaveCount(PROVIDER_OPTIONS.length)
    const providers = await picker.locator("option").evaluateAll((items) => items.map((item) => item.getAttribute("value")))
    expect(providers).toEqual(PROVIDER_OPTIONS.map((item) => item.value))
    for (const provider of PROVIDER_OPTIONS) {
        await test.step(provider.value, async () => {
            await picker.selectOption(provider.value)
            const editor = page.locator(`[data-provider="${provider.value}"]`)
            const disclosure = editor.getByRole("button", { name: "能力配置", exact: true })
            await disclosure.click()
            const context = editor.getByRole("textbox", { name: "上下文窗口大小", exact: true })
            const output = editor.getByRole("textbox", { name: "最大输出 Token 数", exact: true })
            await expect(context).toBeEditable()
            await expect(output).toBeEditable()
            if (provider.value === "deepseek") {
                await expect(context).toHaveValue("629000")
                await expect(output).toHaveValue("128000")
            }
            if (provider.value === "ollama" || provider.value === "lmstudio") {
                await expect(context).toHaveValue(provider.value === "ollama" ? "32768" : "")
                await expect(output).toHaveValue("")
                await context.fill("16384")
                await output.fill("4096")
                await disclosure.click()
                await disclosure.click()
                await expect(context).toHaveValue("16384")
                await expect(output).toHaveValue("4096")
                await page.screenshot({ path: testInfo.outputPath(`${provider.value}.png`) })
            }
        })
    }
})
