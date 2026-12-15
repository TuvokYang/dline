import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { expect } from "@playwright/test"

interface StoredProfile {
    name: string
    modelId?: string
    imageModelId?: string
    imageSource?: string
    webToolsMode?: string
    openai?: { customModelEnabled?: boolean }
}

const profileName = E2E_PROFILE_NAMES.persistence
const remoteChat = "e2e-chat-with-image-input"
const refreshedChat = "e2e-refreshed-chat"
const astra = "gpt-6.3-astra"
const imageModel = "gpt-image-2"

e2e("OpenAI separates chat and image models", async ({ dlineDir, helper, openVSCode, server, workspaceDir }) => {
    const settingsDir = path.join(dlineDir, "data", "settings")
    const settingsPath = path.join(settingsDir, "settings.json")
    const profilesPath = path.join(settingsDir, "api_profiles.json")
    const settings = JSON.parse(await readFile(settingsPath, "utf8")) as Record<string, unknown>
    await writeFile(settingsPath, JSON.stringify({ ...settings, imageGenerationEnabled: true }), "utf8")
    server.resetOpenAiMock()
    server.setModelList("openai-compatible-chat", [remoteChat, imageModel, "gpt-image-2-2026-12-01", "dall-e-3"])

    const app = await openVSCode(workspaceDir)
    try {
        const page = await app.firstWindow()
        await E2ETestHelper.openClineSidebar(page)
        const sidebar = await helper.getSidebar(page)
        await E2ETestHelper.dismissWhatsNewModal(sidebar)
        await helper.signin(sidebar)
        await page.getByRole("button", { name: "Settings", exact: true }).click()
        await expect(sidebar.getByRole("heading", { name: "API Configuration" })).toBeVisible()

        const expand = sidebar.getByRole("button", { name: `Expand ${profileName}`, exact: true })
        const collapse = sidebar.getByRole("button", { name: `Collapse ${profileName}`, exact: true })
        if (await expand.isVisible()) await expand.click()
        await expect(collapse).toBeVisible()
        const card = sidebar.getByTestId("api-profile-card").filter({ has: collapse })
        const headers = card.getByRole("button", { name: "Custom Headers", exact: true })
        const addHeader = card.getByRole("button", { name: "Add Header", exact: true })
        await expect(headers).toHaveAttribute("aria-expanded", "false")
        await expect(addHeader).toBeHidden()
        await headers.click()
        await expect(addHeader).toBeVisible()
        await headers.click()

        await card.locator("vscode-checkbox").filter({ hasText: "Use custom model ID" }).click()
        const search = card.locator('vscode-text-field[placeholder="Search or select a model..."] input')
        await search.click()
        const models = card.getByRole("listbox")
        await expect(models.getByRole("option", { name: new RegExp(`^${remoteChat} New$`) })).toBeVisible()
        await expect(models.getByRole("option", { name: /^(gpt-image-|dall-e-)/ })).toHaveCount(0)
        const listRequests = () => server.getModelListRequests().filter(({ target }) => target === "openai-compatible-chat")
        expect(listRequests()).toHaveLength(1)

        server.setModelList("openai-compatible-chat", [refreshedChat, imageModel])
        await search.press("Escape")
        await search.click()
        await expect(models.getByRole("option", { name: new RegExp(`^${remoteChat} New$`) })).toBeVisible()
        expect(listRequests()).toHaveLength(1)
        await card.getByRole("button", { name: "Refresh models", exact: true }).click()
        await search.click()
        await expect(models.getByRole("option", { name: new RegExp(`^${refreshedChat} New$`) })).toBeVisible()
        await expect(models.getByRole("option", { name: /^(gpt-image-|dall-e-)/ })).toHaveCount(0)
        expect(listRequests()).toHaveLength(2)

        await models.getByRole("option", { name: astra, exact: true }).click()
        await expect(search).toHaveValue(astra)
        const capabilities = card.getByRole("button", { name: "Capability Configuration", exact: true })
        const webMode = card.getByRole("combobox", { name: "Web Tools mode", exact: true })
        const imageSource = card.getByRole("combobox", { name: "Image source", exact: true })
        await expect(capabilities).toHaveCount(1)
        await expect(webMode).toHaveCount(0)
        await expect(imageSource).toHaveCount(0)
        await capabilities.click()
        const capabilityRegion = card.getByRole("region", { name: "Capability Configuration", exact: true })
        await expect(capabilityRegion.getByRole("combobox", { name: "Image source", exact: true })).toBeVisible()
        const webTools = capabilityRegion.getByRole("combobox", { name: "Web Tools mode", exact: true })
        await webTools.selectOption({ label: "Local only" })
        await expect(card.getByRole("combobox", { name: "Image model", exact: true })).toHaveCount(0)
        server.setModelList("openai-compatible-chat", [refreshedChat, "gpt-image-2-2026-12-01"])
        await imageSource.selectOption({ label: "GPT Subscription" })
        const images = card.getByRole("combobox", { name: "Image model", exact: true })
        const remoteImage = "gpt-image-2-2026-12-01"
        await expect(images.getByRole("option", { name: remoteImage, exact: true })).toBeAttached()
        await images.selectOption(remoteImage)
        await expect(search).toHaveValue(astra)
        await expect
            .poll(async () => {
                const profiles = JSON.parse(await readFile(profilesPath, "utf8")) as StoredProfile[]
                const profile = profiles.find(({ name }) => name === profileName)
                return {
                    modelId: profile?.modelId,
                    imageModelId: profile?.imageModelId,
                    source: profile?.imageSource,
                    webToolsMode: profile?.webToolsMode,
                    isCustom: profile?.openai?.customModelEnabled === true,
                }
            })
            .toEqual({
                modelId: astra,
                imageModelId: remoteImage,
                source: "IMAGE_GENERATION_SOURCE_GPT_SUBSCRIPTION",
                webToolsMode: "WEB_TOOLS_MODE_FORCE_LOCAL",
                isCustom: false,
            })
        await capabilities.click()
        await expect(webMode).toHaveCount(0)
        await capabilities.click()
        await expect(webTools.locator("option:checked")).toHaveText("Local only")
        await expect(images).toHaveValue(remoteImage)

        for (const name of [E2E_PROFILE_NAMES.mockDeepSeek, E2E_PROFILE_NAMES.mockAnthropic, E2E_PROFILE_NAMES.mockClaudeCode]) {
            const expand = sidebar.getByRole("button", { name: `Expand ${name}`, exact: true })
            const collapse = sidebar.getByRole("button", { name: `Collapse ${name}`, exact: true })
            if (await expand.isVisible()) await expand.click()
            const profileCard = sidebar.getByTestId("api-profile-card").filter({ has: collapse })
            const disclosure = profileCard.getByRole("button", { name: "Capability Configuration", exact: true })
            const mode = profileCard.getByRole("combobox", { name: "Web Tools mode", exact: true })
            await expect(disclosure).toHaveCount(1)
            await expect(mode).toHaveCount(0)
            await disclosure.click()
            const region = profileCard.getByRole("region", { name: "Capability Configuration", exact: true })
            await expect(region.getByRole("combobox", { name: "Web Tools mode", exact: true })).toBeVisible()
        }
    } finally {
        await app.close()
    }
})
