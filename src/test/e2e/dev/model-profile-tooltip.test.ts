import { readFile, writeFile } from "node:fs/promises"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { profilesPath, type StoredCompactionProfile, settingsPath } from "@e2e/utils/compaction-fixture"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect } from "@playwright/test"

e2e("Model tooltip shows identity and compact context in a bounded layout", async ({ helper, sidebar }, testInfo) => {
    await helper.signin(sidebar)
    const switcher = sidebar.getByRole("button", { name: "Select model" })
    await expect(switcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAi)
    await switcher.hover()
    const tooltip = sidebar.locator('[data-slot="tooltip-content"] > :first-child').last()
    await expect(tooltip).toBeVisible()
    await testInfo.attach("model-tooltip", { body: await tooltip.screenshot(), contentType: "image/png" })
    await expect(tooltip.getByText(/^Model ID$/i)).toBeVisible()
    await expect(tooltip.getByText(/^Provider$/i)).toBeVisible()
    await expect(tooltip.getByText(/^Context(?: window)?$/i)).toBeVisible()
    await expect(tooltip).toContainText(/openai/i)
    await expect(tooltip).toContainText(/131(?:\.\d{1,2})?k/i)
    await expect(tooltip).not.toContainText("131,072")
    const geometry = await tooltip.evaluate((element) => {
        const box = element.getBoundingClientRect()
        return {
            left: box.left,
            right: box.right,
            top: box.top,
            bottom: box.bottom,
            viewportWidth: innerWidth,
            viewportHeight: innerHeight,
            scrollWidth: element.scrollWidth,
            clientWidth: element.clientWidth,
        }
    })
    expect(geometry.left).toBeGreaterThanOrEqual(0)
    expect(geometry.right).toBeLessThanOrEqual(geometry.viewportWidth)
    expect(geometry.top).toBeGreaterThanOrEqual(0)
    expect(geometry.bottom).toBeLessThanOrEqual(geometry.viewportHeight)
    expect(geometry.scrollWidth).toBeLessThanOrEqual(geometry.clientWidth + 1)
    await testInfo.attach("model-tooltip-geometry", {
        body: Buffer.from(JSON.stringify(geometry)),
        contentType: "application/json",
    })
})

for (const language of ["en", "zh-CN"] as const) {
    e2e(
        `Model tooltip wraps a long identity and shows 1.05M in ${language}`,
        async ({ helper, openVSCode, workspaceDir, dlineDir }, testInfo) => {
            const modelId = `e2e-provider/long-model-identity-${"abcdefghij".repeat(16)}`
            const profiles = JSON.parse(await readFile(profilesPath(dlineDir), "utf8")) as StoredCompactionProfile[]
            const profile = profiles.find((candidate) => candidate.name === E2E_PROFILE_NAMES.mockOpenAi)
            if (!profile?.openai?.capabilities) throw new Error("Expected the isolated custom OpenAI profile")
            profile.modelId = modelId
            profile.openai.capabilities.contextWindow = 1_050_000
            await writeFile(profilesPath(dlineDir), JSON.stringify(profiles), "utf8")
            const settings = JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
            await writeFile(settingsPath(dlineDir), JSON.stringify({ ...settings, uiLanguage: language }), "utf8")
            const app = await openVSCode(workspaceDir, {}, { windowSize: { width: 900, height: 800 } })
            try {
                const page = await app.firstWindow()
                await E2ETestHelper.openClineSidebar(page)
                const sidebar = await helper.getSidebar(page)
                const announcement = sidebar.getByRole("heading", { name: /New in v|v[\d.]+ 新功能/ })
                await expect(announcement).toBeVisible({ timeout: 30_000 })
                await sidebar
                    .getByRole("button", { name: language === "en" ? "Close" : "关闭", exact: true })
                    .last()
                    .click()
                await expect(announcement).not.toBeVisible()
                const switcher = sidebar.getByRole("button", { name: language === "en" ? "Select model" : "选择模型" })
                await expect(switcher).toBeVisible({ timeout: 30_000 })
                await switcher.hover()
                const tooltip = sidebar.locator('[data-slot="tooltip-content"] > :first-child').last()
                await expect(tooltip).toBeVisible()
                await expect(tooltip.getByText(language === "en" ? "Model ID" : "模型 ID", { exact: true })).toBeVisible()
                await expect(tooltip.getByText(language === "en" ? "Provider" : "提供商", { exact: true })).toBeVisible()
                await expect(tooltip.getByText(language === "en" ? "Context" : "上下文窗口", { exact: true })).toBeVisible()
                await expect(tooltip.getByText(modelId, { exact: true })).toBeVisible()
                await expect(tooltip).toContainText("1.05M")
                await expect(tooltip).not.toContainText("1,050,000")
                const geometry = await tooltip.evaluate((element) => {
                    const box = element.getBoundingClientRect()
                    const fields = Array.from(element.querySelectorAll("dd"), (field) => ({
                        width: field.clientWidth,
                        scroll: field.scrollWidth,
                        height: field.clientHeight,
                    }))
                    return {
                        left: box.left,
                        right: box.right,
                        top: box.top,
                        bottom: box.bottom,
                        width: innerWidth,
                        height: innerHeight,
                        fields,
                    }
                })
                expect(geometry.left).toBeGreaterThanOrEqual(0)
                expect(geometry.right).toBeLessThanOrEqual(geometry.width)
                expect(geometry.top).toBeGreaterThanOrEqual(0)
                expect(geometry.bottom).toBeLessThanOrEqual(geometry.height)
                expect(geometry.fields).toHaveLength(3)
                expect(geometry.fields.every((field) => field.scroll <= field.width + 1)).toBe(true)
                expect(geometry.fields[0].height).toBeGreaterThan(24)
                await testInfo.attach(`model-tooltip-${language}`, { body: await tooltip.screenshot(), contentType: "image/png" })
                await testInfo.attach(`model-tooltip-geometry-${language}`, {
                    body: Buffer.from(JSON.stringify(geometry)),
                    contentType: "application/json",
                })
            } finally {
                await app.close()
            }
        },
    )
}
