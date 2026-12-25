import { readdir, readFile } from "node:fs/promises"
import path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { quitElectronHost } from "@e2e/utils/host-lifecycle"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"
import type { ElectronApplication } from "playwright"

const profileName = E2E_PROFILE_NAMES.mockOpenAiOfficialResponses
const listingTarget = "openai-official-responses"
const listedBeforeRestart = "e2e-listed-before-restart"
const listedAfterRefresh = "e2e-listed-after-refresh"
const profileApiKey = "dline-e2e-api-key"

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Expands the profile card whose editor owns the model picker. */
async function expandProfile(sidebar: Frame, name: string): Promise<Locator> {
    const card = sidebar.getByTestId("api-profile-card").filter({
        has: sidebar.getByRole("button", { name: new RegExp(`^(Expand|Collapse) ${escapeRegExp(name)}$`) }),
    })
    await expect(card).toHaveCount(1)
    const expand = card.getByRole("button", { name: `Expand ${name}`, exact: true })
    if (await expand.isVisible()) await expand.click()
    await expect(card.getByRole("button", { name: `Collapse ${name}`, exact: true })).toBeVisible()
    return card
}

/** Opens the merged model picker; opening triggers the remote listing probe. */
async function openModelPicker(card: Locator): Promise<Locator> {
    const input = card.locator('vscode-text-field[role="combobox"] input')
    await expect(input).toHaveCount(1)
    await input.click()
    return input
}

function optionName(modelId: string): RegExp {
    return new RegExp(`^${escapeRegExp(modelId)}( New)?$`)
}

async function openApiSettings(page: Page, sidebar: Frame): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
}

e2e(
    "model listing cache - survives a restart until the user refreshes it",
    async ({ dlineDir, helper, openVSCode, server, workspaceDir }) => {
        e2e.setTimeout(180_000)
        server.setModelList(listingTarget, [listedBeforeRestart])
        const listingRequests = () => server.getModelListRequests().filter((request) => request.target === listingTarget)
        const cacheDir = path.join(dlineDir, "cache", "model-listings")
        let app: ElectronApplication | undefined

        try {
            app = await openVSCode(workspaceDir)
            let page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            let sidebar = await helper.getSidebar(page)
            await helper.signin(sidebar)
            await openApiSettings(page, sidebar)

            const firstCard = await expandProfile(sidebar, profileName)
            const requestsBeforeListing = listingRequests().length
            await openModelPicker(firstCard)
            await expect(sidebar.getByRole("option", { name: optionName(listedBeforeRestart) })).toBeVisible()
            expect(listingRequests()).toHaveLength(requestsBeforeListing + 1)

            // The listing lands in DLINE_HOME_DIR/cache/model-listings without the credential.
            const cachedFiles = await readdir(cacheDir)
            expect(cachedFiles).toHaveLength(1)
            expect(cachedFiles[0]).toMatch(/^[a-f0-9]{64}\.json$/)
            const cachedBeforeRestart = await readFile(path.join(cacheDir, cachedFiles[0]), "utf8")
            expect(cachedBeforeRestart).toContain(listedBeforeRestart)
            expect(cachedBeforeRestart).not.toContain(profileApiKey)

            // The vendor now lists a different model; only a manual refresh may observe it.
            server.setModelList(listingTarget, [listedAfterRefresh])
            await quitElectronHost(app)
            app = undefined
            helper.clearCachedFrame()

            app = await openVSCode(workspaceDir)
            page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            sidebar = await helper.getSidebar(page)
            await helper.signin(sidebar)
            await openApiSettings(page, sidebar)

            const reopenedCard = await expandProfile(sidebar, profileName)
            const requestsBeforeReopen = listingRequests().length
            const picker = await openModelPicker(reopenedCard)
            await expect(sidebar.getByRole("option", { name: optionName(listedBeforeRestart) })).toBeVisible()
            await expect(sidebar.getByRole("option", { name: optionName(listedAfterRefresh) })).toHaveCount(0)
            expect(listingRequests()).toHaveLength(requestsBeforeReopen)

            await reopenedCard.getByRole("button", { name: "Refresh models", exact: true }).click()
            await picker.click()
            await expect(sidebar.getByRole("option", { name: optionName(listedAfterRefresh) })).toBeVisible()
            await expect(sidebar.getByRole("option", { name: optionName(listedBeforeRestart) })).toHaveCount(0)
            expect(listingRequests()).toHaveLength(requestsBeforeReopen + 1)
            await expect.poll(async () => readFile(path.join(cacheDir, cachedFiles[0]), "utf8")).toContain(listedAfterRefresh)
            expect(await readFile(path.join(cacheDir, cachedFiles[0]), "utf8")).not.toContain(profileApiKey)
        } finally {
            await quitElectronHost(app)
        }
    },
)
