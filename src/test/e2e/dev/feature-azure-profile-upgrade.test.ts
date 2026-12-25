import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect, type Locator } from "@playwright/test"

const azureName = "Azure legacy deployment"
const gatewayName = "OpenAI gateway with legacy fields"
const gatewayUrl = "https://fixture.example.invalid/v1"

async function openProfile(sidebar: Locator, name: string) {
    const expand = sidebar.getByRole("button", { name: `Expand ${name}`, exact: true })
    const collapse = sidebar.getByRole("button", { name: `Collapse ${name}`, exact: true })
    if (await expand.isVisible()) await expand.click()
    await expect(collapse).toBeVisible()
    return sidebar.getByTestId("api-profile-card").filter({ has: collapse })
}

e2e(
    "upgrades Azure resource profiles but keeps custom gateways on OpenAI",
    async ({ dlineDir, helper, openVSCode, workspaceDir }) => {
        const profilesPath = path.join(dlineDir, "data", "settings", "api_profiles.json")
        const profiles = JSON.parse(await readFile(profilesPath, "utf8")) as { id: string }[]
        const settingsPath = path.join(path.dirname(profilesPath), "settings.json")
        const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>
        await writeFile(settingsPath, JSON.stringify({ ...settings, imageGenerationEnabled: true }))
        const openai = { azureIdentity: true, azureApiVersion: "2025-04-01-preview", customModelEnabled: true }
        const legacy = { provider: "openai", enabled: true, modelId: "sample-deployment", schemaVersion: 5, openai }
        await writeFile(
            profilesPath,
            JSON.stringify([
                ...profiles,
                {
                    ...legacy,
                    id: "legacy-azure",
                    name: azureName,
                    baseUrl: "https://example-resource.openai.azure.com/openai",
                    imageSource: "IMAGE_GENERATION_SOURCE_GPT_API",
                    imageModelId: "gpt-image-2",
                },
                { ...legacy, id: "legacy-gateway", name: gatewayName, baseUrl: gatewayUrl },
            ]),
        )

        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await page.getByRole("button", { name: "Settings", exact: true }).click()
            await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()

            const azure = await openProfile(sidebar, azureName)
            await expect(azure.getByRole("combobox", { name: "Provider", exact: true })).toHaveValue("azure-openai")
            await expect(azure.locator('vscode-text-field[aria-label="Deployment name"] input')).toHaveValue("sample-deployment")
            await expect(azure.getByRole("checkbox", { name: "Use Microsoft Entra ID" })).toBeChecked()
            await expect(azure.locator('vscode-text-field[aria-label="Legacy Azure API version"] input')).toHaveValue(
                "2025-04-01-preview",
            )
            const capabilities = azure.getByRole("button", { name: "Capability Configuration", exact: true })
            await expect(capabilities).toBeVisible()
            await capabilities.click()
            await expect(azure.getByRole("switch", { name: "Enable Image Generation" })).toBeChecked()
            await expect(azure.getByRole("combobox", { name: "Image source", exact: true }).locator("option:checked")).toHaveText(
                "GPT API",
            )
            await expect(azure.getByRole("combobox", { name: "Image model", exact: true })).toHaveValue("gpt-image-2")

            const gateway = await openProfile(sidebar, gatewayName)
            await expect(gateway.getByRole("combobox", { name: "Provider", exact: true })).toHaveValue("openai")
            await expect(gateway.getByRole("checkbox", { name: "Use Microsoft Entra ID" })).toHaveCount(0)
            const stored = async () =>
                (JSON.parse(await readFile(profilesPath, "utf8")) as typeof profiles).filter(({ id }) => id.startsWith("legacy-"))
            await expect.poll(stored).toEqual(
                expect.arrayContaining([
                    expect.objectContaining({
                        id: "legacy-azure",
                        provider: "azure-openai",
                        azureOpenai: expect.objectContaining({ useEntraId: true }),
                    }),
                    expect.objectContaining({ id: "legacy-gateway", provider: "openai", baseUrl: gatewayUrl }),
                ]),
            )
            const gatewayJson = (await stored()).find(({ id }) => id === "legacy-gateway")
            expect(JSON.stringify(gatewayJson)).not.toMatch(/azureIdentity|azureApiVersion/)
        } finally {
            await app.close()
        }
    },
)
