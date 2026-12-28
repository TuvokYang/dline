import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { requestToolNames } from "@e2e/utils/context-window-fixture"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { closeElectronHost } from "@e2e/utils/host-lifecycle"
import { expect, type Frame } from "@playwright/test"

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

async function openCapabilities(sidebar: Frame, name: string) {
    const expand = sidebar.getByRole("button", { name: `Expand ${name}`, exact: true })
    const collapse = sidebar.getByRole("button", { name: `Collapse ${name}`, exact: true })
    if (await expand.isVisible()) await expand.click()
    const card = sidebar.getByTestId("api-profile-card").filter({ has: collapse })
    const disclosure = card.getByRole("button", { name: "Capability Configuration", exact: true })
    if ((await disclosure.getAttribute("aria-expanded")) !== "true") await disclosure.click()
    return card.getByRole("region", { name: "Capability Configuration", exact: true })
}

e2e("image generation from defaults", async ({ dlineDir, helper, openVSCode, server, workspaceDir }) => {
    const directory = path.join(dlineDir, "data", "settings")
    const file = path.join(directory, "api_profiles.json")
    const settingsPath = path.join(directory, "settings.json")
    const catalog = async () => JSON.parse(await readFile(file, "utf8")) as StoredProfile[]
    const globalEnabled = async () => JSON.parse(await readFile(settingsPath, "utf8")).imageGenerationEnabled
    const imageSourceOf = async (name: string) => (await catalog()).find((p) => p.name === name)?.imageSource
    const codex = {
        id: "image-codex",
        name: "Image Codex",
        modelId: astra,
        provider: "openai-codex",
        enabled: true,
        usedFor: [],
        openaiCodex: { apiFormat: "OPENAI_RESPONSES" },
    }
    await writeFile(file, JSON.stringify([...(await catalog()), codex]))
    await writeFile(
        settingsPath,
        JSON.stringify({ ...(JSON.parse(await readFile(settingsPath, "utf8")) as object), imageGenerationEnabled: true }),
        "utf8",
    )
    server.resetOpenAiMock()
    const open = async () => {
        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await E2ETestHelper.dismissWhatsNewModal(sidebar)
            await helper.signin(sidebar)
            await page.getByRole("button", { name: "Settings", exact: true }).click()
            await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
            return { app, sidebar }
        } catch (error) {
            await closeElectronHost(app)
            throw error
        }
    }
    const first = await open()
    try {
        const ai = await openCapabilities(first.sidebar, E2E_PROFILE_NAMES.mockOpenAi)
        const toggle = ai.getByRole("switch", { name: "Enable Image Generation" })
        const source = ai.getByRole("combobox", { name: "Image source" })
        await expect(toggle).toBeVisible()
        await expect(toggle).toBeChecked()
        await expect(source.locator("option:checked")).toHaveText("Independent")
        await toggle.click()
        await expect(toggle).not.toBeChecked()
        await expect(source).toHaveCount(0)
        await expect
            .poll(async () => (await imageSourceOf(E2E_PROFILE_NAMES.mockOpenAi)) ?? "IMAGE_GENERATION_SOURCE_UNSPECIFIED")
            .toBe("IMAGE_GENERATION_SOURCE_UNSPECIFIED")
        await expect.poll(globalEnabled).toBe(true)
        await toggle.click()
        await expect(toggle).toBeChecked()
        await expect.poll(() => imageSourceOf(E2E_PROFILE_NAMES.mockOpenAi)).toBe("IMAGE_GENERATION_SOURCE_GPT_API")
        await expect(source.locator("option:checked")).toHaveText("GPT API")
        await expect.poll(globalEnabled).toBe(true)
        const account = await openCapabilities(first.sidebar, codex.name)
        const accountToggle = account.getByRole("switch", { name: "Enable Image Generation" })
        await expect(accountToggle).not.toBeChecked()
        await accountToggle.click()
        const codexSource = account.getByRole("combobox", { name: "Image source" })
        await expect(codexSource.getByRole("option", { name: "GPT API" })).toHaveCount(0)
        await codexSource.selectOption({ label: "Hosted" })
        await expect.poll(() => imageSourceOf(codex.name)).toBe("IMAGE_GENERATION_SOURCE_HOSTED")
        await expect.poll(globalEnabled).toBe(true)
    } finally {
        await closeElectronHost(first.app)
    }
    helper.clearCachedFrame()
    const second = await open()
    try {
        for (const [name, source] of [
            [codex.name, "Hosted"],
            [E2E_PROFILE_NAMES.mockOpenAi, "GPT API"],
        ]) {
            const region = await openCapabilities(second.sidebar, name)
            await expect(region.getByRole("switch", { name: "Enable Image Generation" })).toBeChecked()
            await expect(region.getByRole("combobox", { name: "Image source" }).locator("option:checked")).toHaveText(source)
        }
        await second.sidebar.getByRole("button", { name: "Done", exact: true }).click()
        server.enqueueOpenAiResponses({ type: "tool", name: "qna_respond", arguments: { response: "IMAGE_TOOL_READY" } })
        const input = second.sidebar.getByTestId("chat-input")
        await input.fill("Check the available tools without generating an image")
        await input.press("Enter")
        await expect(second.sidebar.getByText("IMAGE_TOOL_READY", { exact: true })).toBeVisible()
        const [request] = server.getMockConsumptions("openai-compatible-chat")
        expect(request.contractError).toBeUndefined()
        expect(requestToolNames(request)).toContain("generate_image")
    } finally {
        await closeElectronHost(second.app)
    }
})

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
        await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()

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
        const imageToggle = capabilityRegion.getByRole("switch", { name: "Enable Image Generation", exact: true })
        await expect(imageToggle).not.toBeChecked()
        await expect(imageSource).toHaveCount(0)
        const webTools = capabilityRegion.getByRole("combobox", { name: "Web Tools mode", exact: true })
        await webTools.selectOption({ label: "Local only" })
        await expect(card.getByRole("combobox", { name: "Image model", exact: true })).toHaveCount(0)
        server.setModelList("openai-compatible-chat", [refreshedChat, "gpt-image-2-2026-12-01"])
        await imageToggle.click()
        await expect(imageToggle).toBeChecked()
        await expect(imageSource).toBeVisible()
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
            const imageToggle = region.getByRole("switch", { name: "Enable Image Generation", exact: true })
            await expect(imageToggle).toBeVisible()
            await expect(imageToggle).not.toBeChecked()
        }
    } finally {
        await app.close()
    }
})
