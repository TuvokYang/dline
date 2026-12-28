import { once } from "node:events"
import { readFile, writeFile } from "node:fs/promises"
import { createServer } from "node:http"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { resizePrimarySidebar } from "@e2e/utils/resize-primary-sidebar"
import { expect, type Locator } from "@playwright/test"

const id = "moonshot-usage"
const name = "Moonshot usage fixture"
const key = "moonshot-test-key"

async function configure(root: string, baseUrl: string) {
    const profiles = path.join(root, "data", "settings", "api_profiles.json")
    const settings = path.join(root, "data", "settings", "settings.json")
    const keys = path.join(root, "data", "secrets", "api_keys.json")
    const profile = {
        id,
        name,
        baseUrl,
        enabled: true,
        provider: "moonshot",
        usedFor: ["plan", "act"],
        modelId: "kimi-k3",
        moonshot: { moonshotApiLine: "china", apiFormat: "OPENAI_CHAT" },
    }
    const selection = { mode: "act", planModeProfile: name, planModeProfileId: id, actModeProfile: name, actModeProfileId: id }
    await writeFile(profiles, JSON.stringify([...JSON.parse(await readFile(profiles, "utf8")), profile]))
    await writeFile(settings, JSON.stringify({ ...JSON.parse(await readFile(settings, "utf8")), ...selection }))
    await writeFile(keys, JSON.stringify({ ...JSON.parse(await readFile(keys, "utf8")), [id]: { name, apiKey: key } }))
}

async function expectFits(surface: Locator) {
    await expect(surface).toBeVisible()
    await expect
        .poll(() =>
            surface.evaluate((element) => {
                const rect = element.getBoundingClientRect()
                return rect.left >= -1 && rect.right <= window.innerWidth + 1 && element.scrollWidth <= element.clientWidth + 1
            }),
        )
        .toBe(true)
}

e2e("Moonshot usage across chat and settings", async ({ dlineDir, helper, openVSCode, workspaceDir }, testInfo) => {
    e2e.setTimeout(150_000)
    let balance = 12.5
    let reads = 0
    const server = createServer((req, res) => {
        res.setHeader("Content-Type", "application/json")
        if (req.url === "/v1/models") return res.end(JSON.stringify({ data: [{ id: "kimi-k3" }] }))
        if (req.method !== "GET" || req.url !== "/v1/users/me/balance" || req.headers.authorization !== `Bearer ${key}`) {
            return res.writeHead(404).end()
        }
        reads++
        const data = { available_balance: balance, cash_balance: balance - 2, voucher_balance: 2 }
        res.end(JSON.stringify({ code: 0, status: true, data }))
    })
    server.listen(0, "127.0.0.1")
    try {
        await once(server, "listening")
        const address = server.address()
        if (!address || typeof address === "string") throw new Error("Missing loopback listener")
        const baseUrl = `http://127.0.0.1:${address.port}/v1`
        await configure(dlineDir, baseUrl)
        const app = await openVSCode(workspaceDir, { DLINE_E2E_MOONSHOT_BASE_URL: baseUrl })
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await resizePrimarySidebar(page, 320)
            const trigger = sidebar.getByRole("button", { name: "Provider usage", exact: true })
            await expect(trigger).toHaveText("¥12.50", { timeout: 15_000 })
            await trigger.hover()
            await expect(sidebar.getByRole("tooltip")).toContainText("¥10.50")
            await trigger.click()
            const details = sidebar.getByRole("dialog", { name: "Provider usage details" })
            await expect(details).toContainText("¥2.00")
            await expect(details).toContainText("Today In: 0")
            await expectFits(details)
            await details.screenshot({ path: testInfo.outputPath("chat-usage.png") })
            balance = 7.25
            await details.getByRole("button", { name: "Refresh Provider usage" }).click()
            await expect(trigger).toHaveText("¥7.25")
            await trigger.press("Escape")
            await page.getByRole("button", { name: "Settings", exact: true }).click()
            const card = sidebar.getByTestId("api-profile-card").filter({
                has: sidebar.getByRole("button", { name: new RegExp(`^(Expand|Collapse) ${name}$`) }),
            })
            await expect(card).toBeVisible()
            const before = reads
            const expand = card.getByRole("button", { name: `Expand ${name}` })
            if (await expand.isVisible()) await expand.click()
            const usage = card.getByRole("group", { name: "Provider usage", exact: true })
            await usage.getByRole("button", { name: "Usage ¥7.25", exact: true }).click()
            await expect(usage).toContainText("¥5.25")
            await expectFits(usage)
            expect(reads).toBe(before)
            await usage.screenshot({ path: testInfo.outputPath("settings-usage.png") })
            balance = 4
            await usage.getByRole("button", { name: "Refresh Provider usage" }).click()
            await expect(usage.getByRole("button", { name: "Usage ¥4.00" })).toBeVisible()
            await sidebar.getByRole("button", { name: "Done", exact: true }).click()
            await expect(trigger).toHaveText("¥4.00")
        } finally {
            await closeElectronHost(app)
        }
    } finally {
        server.closeAllConnections()
        server.close()
    }
})
