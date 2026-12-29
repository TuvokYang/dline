import { mkdir, readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import { type FolderHost, folderE2e } from "@e2e/utils/folder-host"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { quitElectronHost } from "@e2e/utils/host-lifecycle"
import { resizePrimarySidebar } from "@e2e/utils/resize-primary-sidebar"
import { expect } from "@playwright/test"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { PROVIDER_OPTIONS } from "@shared/providers/providers"
import type { ElectronApplication, Frame, Locator } from "playwright"

interface StoredProfile {
    id: string
    name: string
    provider: string
    modelId?: string
    baseUrl?: string
    deepseek?: { apiFormat?: string }
    openaiCodex?: {
        apiFormat?: string
        websocketEnabled?: boolean
        capabilities?: { contextWindow?: number; maxTokens?: number }
    }
    bedrock?: Record<string, unknown>
    sapaicore?: Record<string, unknown>
}

interface StoredProviderSecret {
    name: string
    provider: string
    secrets: Record<string, string>
}

interface ProviderModel {
    id?: string
    name?: string
    [key: string]: unknown
}

interface ProviderCatalog {
    defaultModelId?: string
    models: Record<string, ProviderModel>
}

async function readJson<T>(filePath: string): Promise<T> {
    return JSON.parse(await readFile(filePath, "utf8")) as T
}

const API_KEY_LABELS: Partial<Record<string, string>> = {
    aihubmix: "AIHubMix API Key",
    anthropic: "Anthropic API Key",
    asksage: "AskSage API Key",
    baseten: "Baseten API Key",
    cerebras: "Cerebras API Key",
    deepseek: "DeepSeek API Key",
    dify: "Dify API Key",
    doubao: "Doubao API Key",
    fireworks: "Fireworks API Key",
    gemini: "Gemini API Key",
    groq: "Groq API Key",
    hicap: "Hicap API Key",
    "huawei-cloud-maas": "Huawei Cloud MaaS API Key",
    huggingface: "Hugging Face API Key",
    litellm: "API Key",
    minimax: "MiniMax API Key",
    mistral: "Mistral API Key",
    moonshot: "Moonshot API Key",
    nebius: "Nebius API Key",
    nousResearch: "Nous Research API Key",
    ollama: "Ollama API Key",
    openai: "OpenAI API Key",
    openrouter: "OpenRouter API Key",
    qwen: "Qwen API Key",
    requesty: "Requesty API Key",
    sambanova: "Sambanova API Key",
    sapaicore: "SAP AI Core API Key",
    together: "Together API Key",
    "vercel-ai-gateway": "Vercel AI Gateway API Key",
    wandb: "W&B API Key",
    xai: "xAI API Key",
    zai: "Z AI API Key",
}

/**
 * Matches on the expand/collapse toggle, whose accessible name always carries
 * the profile name. Plain `hasText` would also match a card whose expanded
 * body happens to contain the name, such as a provider dropdown option.
 */
function getProfileCard(sidebar: Frame, profileName: string): Locator {
    return sidebar.getByTestId("api-profile-card").filter({
        has: sidebar.getByRole("button", { name: new RegExp(`^(Expand|Collapse) ${escapeForRegExp(profileName)}$`) }),
    })
}

function escapeForRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

/** Expanding is idempotent: the toggle is only clicked while it still offers to expand. */
async function expandProfileCard(card: Locator): Promise<void> {
    const expandToggle = card.getByRole("button", { name: /^Expand / })
    if (await expandToggle.isVisible()) {
        await expandToggle.click()
    }
    await expect(card.getByRole("button", { name: /^Collapse / })).toBeVisible()
}

async function addProfile(sidebar: Frame, profilesPath: string) {
    const existingIds = new Set((await readJson<StoredProfile[]>(profilesPath)).map((profile) => profile.id))
    await sidebar.getByRole("button", { name: "Add profile" }).click()
    const id = await E2ETestHelper.waitForValue(async () => {
        const profiles = await readJson<StoredProfile[]>(profilesPath)
        return profiles.find((profile) => !existingIds.has(profile.id))?.id
    })
    return { id, card: sidebar.getByTestId("api-profile-card").last() }
}

const BEDROCK_FIELDS = [
    ["AWS Access Key", "E2E_BEDROCK_ACCESS", "awsAccessKey"],
    ["AWS Secret Key", "E2E_BEDROCK_SECRET", "awsSecretKey"],
    ["AWS Session Token", "E2E_BEDROCK_SESSION", "awsSessionToken"],
] as const

e2e(
    "Settings API Config - restores API keys and structured credentials after one VS Code restart",
    async ({ dlineDir, helper, openVSCode, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        const profilesPath = path.join(dlineDir, "data", "settings", "api_profiles.json")
        const apiKeysPath = path.join(dlineDir, "data", "secrets", "api_keys.json")
        const providerSecretsPath = path.join(dlineDir, "data", "secrets", "provider_secrets.json")
        const anthropicKey = "e2e-profile-preserved-key"
        const anthropicName = "Anthropic key persistence"
        const sapClientId = "E2E_SAP_CLIENT_ID"
        const sapTokenUrl = "https://auth.example.test/oauth/token"
        const sapSecret = "E2E_SAP_CLIENT_SECRET"
        let firstApp: ElectronApplication | undefined
        let reopenedApp: ElectronApplication | undefined

        const readProfile = async (id: string) =>
            (await readJson<StoredProfile[]>(profilesPath)).find((profile) => profile.id === id)
        const readApiKey = async (id: string) => (await readJson<Record<string, { apiKey?: string }>>(apiKeysPath))[id]?.apiKey
        const readProviderSecret = async (id: string, field: string) => {
            try {
                const secrets = await readJson<Record<string, StoredProviderSecret>>(providerSecretsPath)
                return secrets[id]?.secrets[field]
            } catch (error) {
                // The first structured credential creates the file asynchronously.
                if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined
                throw error
            }
        }

        try {
            firstApp = await openVSCode(workspaceDir)
            const firstPage = await firstApp.firstWindow()
            await E2ETestHelper.openClineSidebar(firstPage)
            const firstSidebar = await helper.getSidebar(firstPage)
            await helper.signin(firstSidebar)
            await firstPage.getByRole("button", { name: "Settings", exact: true }).click()
            await expect(firstSidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()

            const selectProvider = async (provider: string) => {
                const { card, id } = await addProfile(firstSidebar, profilesPath)
                await card.getByRole("combobox", { name: "Provider", exact: true }).selectOption(provider)
                const stored = await E2ETestHelper.waitForValue(async () => {
                    const profile = await readProfile(id)
                    return profile?.provider === provider ? profile : undefined
                })
                return { card, id, name: stored.name }
            }

            const anthropicId = await e2e.step("Save an Anthropic API key and rename its Profile", async () => {
                const { card, id } = await selectProvider("anthropic")
                const key = card.getByRole("textbox", { name: "Anthropic API Key", exact: true })
                await key.fill(anthropicKey)
                await key.press("Tab")
                await E2ETestHelper.waitUntil(async () => (await readApiKey(id)) === anthropicKey)
                const name = card.locator('input[aria-label="Profile name"]')
                await name.fill(anthropicName)
                await name.blur()
                await E2ETestHelper.waitUntil(async () => (await readProfile(id))?.name === anthropicName)
                expect((await readApiKey(id)) === anthropicKey, "API key survives the Profile rename").toBe(true)
                return id
            })

            const bedrock = await e2e.step("Save the three Bedrock credentials", async () => {
                const { card, id, name } = await selectProvider("bedrock")
                for (const [label, value, field] of BEDROCK_FIELDS) {
                    const input = card.getByRole("textbox", { name: label, exact: true })
                    await expect(input).toBeVisible()
                    await input.fill(value)
                    await input.press("Tab")
                    await E2ETestHelper.waitUntil(async () => (await readProviderSecret(id, field)) === value)
                }
                return { id, name }
            })

            const sap = await e2e.step("Save SAP configuration and its separate client secret", async () => {
                const { card, id, name } = await selectProvider("sapaicore")
                for (const [label, field, value] of [
                    ["Client ID", "clientId", sapClientId],
                    ["Token URL", "tokenUrl", sapTokenUrl],
                    ["Client Secret", "clientSecret", sapSecret],
                ] as const) {
                    const input = card.getByRole("textbox", { name: label, exact: true })
                    await input.fill(value)
                    await input.press("Tab")
                    await expect
                        .poll(
                            async () =>
                                (field === "clientSecret"
                                    ? await readProviderSecret(id, field)
                                    : (await readProfile(id))?.sapaicore?.[field]) === value,
                            { message: `SAP ${label} was not saved` },
                        )
                        .toBe(true)
                }
                await E2ETestHelper.waitUntil(async () => {
                    const profile = await readProfile(id)
                    return profile?.sapaicore?.clientId === sapClientId && profile.sapaicore.tokenUrl === sapTokenUrl
                })
                return { id, name }
            })

            const profilesOnDisk = await readFile(profilesPath, "utf8")
            expect(profilesOnDisk.includes(anthropicKey), "API key excluded from the Profile catalog").toBe(false)
            for (const [label, value] of BEDROCK_FIELDS) {
                expect(profilesOnDisk.includes(value), `${label} excluded from the Profile catalog`).toBe(false)
            }
            expect(profilesOnDisk.includes(sapSecret), "SAP Client Secret excluded from the Profile catalog").toBe(false)

            await quitElectronHost(firstApp)
            firstApp = undefined
            helper.clearCachedFrame()
            reopenedApp = await openVSCode(workspaceDir)
            const reopenedPage = await reopenedApp.firstWindow()
            await E2ETestHelper.openClineSidebar(reopenedPage, { restoring: true })
            const reopenedSidebar = await helper.getSidebar(reopenedPage)
            await helper.signin(reopenedSidebar)
            await reopenedPage.getByRole("button", { name: "Settings", exact: true }).click()
            await expect(reopenedSidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()

            const anthropicCard = getProfileCard(reopenedSidebar, anthropicName)
            await expect(anthropicCard).toHaveCount(1)
            await expandProfileCard(anthropicCard)
            await expect(anthropicCard.getByRole("combobox", { name: "Provider", exact: true })).toHaveValue("anthropic")
            await expect(anthropicCard.getByRole("textbox", { name: "Anthropic API Key", exact: true })).toHaveValue(anthropicKey)
            expect((await readApiKey(anthropicId)) === anthropicKey, "API key retained by Profile ID").toBe(true)

            const bedrockCard = getProfileCard(reopenedSidebar, bedrock.name)
            await expect(bedrockCard).toHaveCount(1)
            await expandProfileCard(bedrockCard)
            for (const [label, value, field] of BEDROCK_FIELDS) {
                await expect(bedrockCard.getByRole("textbox", { name: label, exact: true })).toHaveValue(value)
                expect((await readProviderSecret(bedrock.id, field)) === value, `Bedrock Profile retained ${label}`).toBe(true)
            }

            const sapCard = getProfileCard(reopenedSidebar, sap.name)
            await expect(sapCard).toHaveCount(1)
            await expandProfileCard(sapCard)
            await expect(sapCard.getByRole("textbox", { name: "Client ID", exact: true })).toHaveValue(sapClientId)
            await expect(sapCard.getByRole("textbox", { name: "Client Secret", exact: true })).toHaveValue(sapSecret)
            await expect(sapCard.getByRole("textbox", { name: "Token URL", exact: true })).toHaveValue(sapTokenUrl)
            expect((await readProviderSecret(sap.id, "clientSecret")) === sapSecret, "SAP Profile retained its secret").toBe(true)
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await quitElectronHost(reopenedApp)
            await quitElectronHost(firstApp)
        }
    },
)

e2e(
    "Settings API Config - upgrades and hot reloads the DeepSeek catalog in one VS Code session",
    async ({ dlineDir, dlineHomeDir, helper, openVSCode, userDataDir, workspaceDir }) => {
        e2e.setTimeout(150_000)
        const providerPath = path.join(dlineHomeDir, "providers", "deepseek.json")
        const builtInModelId = "deepseek-v4-pro"
        const catalog = {
            provider: "deepseek",
            providerName: "DeepSeek",
            billingMode: "token",
            defaultModelId: builtInModelId,
            models: {
                [builtInModelId]: {
                    id: builtInModelId,
                    name: "Legacy DeepSeek V4 Pro",
                },
                "deepseek-user-model": {
                    id: "deepseek-user-model",
                    name: "DeepSeek User Model",
                    userDefined: true,
                    apiFormats: [ApiFormat.OPENAI_CHAT],
                },
            },
        }
        await mkdir(path.dirname(providerPath), { recursive: true })
        await writeFile(providerPath, `${JSON.stringify(catalog, null, 2)}\n`, "utf8")

        const app = await openVSCode(workspaceDir)
        try {
            const page = await app.firstWindow()
            await E2ETestHelper.openClineSidebar(page)
            const sidebar = await helper.getSidebar(page)
            await helper.signin(sidebar)
            await page.getByRole("button", { name: "Settings", exact: true }).click()
            await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()

            const profilesPath = path.join(dlineDir, "data", "settings", "api_profiles.json")
            const { card: profileCard, id: profileId } = await addProfile(sidebar, profilesPath)
            await expect(profileCard.locator('input[aria-label="Profile name"]')).toHaveValue("New Model")
            await profileCard.getByRole("combobox", { name: "Provider", exact: true }).selectOption("deepseek")
            const readProfile = async () =>
                (await readJson<StoredProfile[]>(profilesPath)).find((profile) => profile.id === profileId)
            await E2ETestHelper.waitUntil(async () => (await readProfile())?.modelId === builtInModelId)
            const apiFormatSelector = profileCard.getByRole("combobox", { name: "API Format" })
            await expect(apiFormatSelector).toBeVisible()
            await expect(apiFormatSelector.getByRole("option", { name: "OpenAI Responses" })).toHaveCount(1)
            await expect(apiFormatSelector.getByRole("option", { name: "Anthropic Messages" })).toHaveCount(1)

            const updatedCatalog = await readJson<ProviderCatalog>(providerPath)
            expect(updatedCatalog.models[builtInModelId].apiFormats).toEqual([
                ApiFormat.OPENAI_CHAT,
                ApiFormat.OPENAI_RESPONSES,
                ApiFormat.ANTHROPIC_CHAT,
            ])
            expect(updatedCatalog.models["deepseek-user-model"]).toMatchObject({
                name: "DeepSeek User Model",
                userDefined: true,
            })

            await e2e.step("Persist the API format change", async () => {
                await expect(apiFormatSelector).toHaveValue(String(ApiFormat.OPENAI_CHAT))
                await apiFormatSelector.selectOption(String(ApiFormat.OPENAI_RESPONSES))
                await E2ETestHelper.waitUntil(async () => (await readProfile())?.deepseek?.apiFormat === "OPENAI_RESPONSES")
                await apiFormatSelector.selectOption(String(ApiFormat.OPENAI_CHAT))
                await E2ETestHelper.waitUntil(async () => (await readProfile())?.deepseek?.apiFormat === "OPENAI_CHAT")
            })

            await e2e.step("Add and select a model in the running host", async () => {
                const modelId = "deepseek-e2e-hot-reload"
                updatedCatalog.models[modelId] = {
                    ...updatedCatalog.models[builtInModelId],
                    id: modelId,
                    name: modelId,
                    userDefined: true,
                }
                await writeFile(providerPath, `${JSON.stringify(updatedCatalog, null, 2)}\n`, "utf8")

                const modelSearch = profileCard.locator(
                    'vscode-text-field[placeholder="Search, select, or enter a model ID..."] input',
                )
                await modelSearch.click()
                await modelSearch.fill(modelId)
                await sidebar.getByRole("option", { name: new RegExp(`^${modelId}( (New|Custom))?$`) }).click()
                await expect(modelSearch).toHaveValue(modelId)
                await E2ETestHelper.waitUntil(async () => (await readProfile())?.modelId === modelId)
            })
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await quitElectronHost(app)
        }
    },
)

async function addTestProfile({ dlineDir, page, sidebar }: FolderHost) {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
    const profilesPath = path.join(dlineDir, "data", "settings", "api_profiles.json")
    const existingIds = new Set((await readJson<StoredProfile[]>(profilesPath)).map((profile) => profile.id))
    await sidebar.getByRole("button", { name: "Add profile" }).click()
    const profileId = await E2ETestHelper.waitForValue(async () => {
        const profiles = await readJson<StoredProfile[]>(profilesPath)
        return profiles.find((profile) => !existingIds.has(profile.id))?.id
    })
    const profileCard = sidebar.getByTestId("api-profile-card").filter({
        has: sidebar.locator(`[id="profile-provider-${profileId}"]`),
    })
    return { profilesPath, profileId, profileCard }
}

async function removeTestProfile(sidebar: Frame, profilesPath: string, profileId: string): Promise<void> {
    const findProfile = async () => (await readJson<StoredProfile[]>(profilesPath)).find((profile) => profile.id === profileId)
    const profile = await findProfile()
    if (!profile) throw new Error(`Test Profile is missing: ${profileId}`)
    await sidebar.getByRole("button", { name: "Manage profiles", exact: true }).click()
    await sidebar.getByRole("checkbox", { name: `Select ${profile.name}`, exact: true }).check()
    await sidebar.getByRole("button", { name: "Delete selected (1)", exact: true }).click()
    await sidebar.getByRole("button", { name: "Confirm delete (1)", exact: true }).click()
    await expect.poll(findProfile).toBeUndefined()
    await sidebar.getByRole("button", { name: "Done managing profiles", exact: true }).click()
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByTestId("chat-input")).toBeEnabled()
}

folderE2e(
    "Settings API Config - selects every registered provider and stores exposed API keys only in secrets",
    async function checkProviderKeys({ folderHost }) {
        folderE2e.setTimeout(600_000)
        const { dlineDir, sidebar } = folderHost
        const { profilesPath, profileId, profileCard } = await addTestProfile(folderHost)
        const apiKeysPath = path.join(dlineDir, "data", "secrets", "api_keys.json")
        const providerSelector = profileCard.getByRole("combobox", { name: "Provider", exact: true })
        const profileName = profileCard.getByRole("textbox", { name: "Profile name", exact: true })

        for (const { value: provider } of PROVIDER_OPTIONS) {
            await providerSelector.selectOption(provider)
            // A provider change and its default model may be published in separate updates.
            // Compare the displayed name with the current persisted value, not the first intermediate write.
            const storedProfile = await E2ETestHelper.waitForValue(async () => {
                const profile = (await readJson<StoredProfile[]>(profilesPath)).find((candidate) => candidate.id === profileId)
                // Storage omits a blank name, so compare the effective name with the field the editor shows.
                return profile?.provider === provider && (profile.name ?? "") === (await profileName.inputValue())
                    ? profile
                    : undefined
            })
            if (storedProfile.modelId) {
                const defaultName = `${provider}:${storedProfile.modelId}`
                const escapedDefaultName = defaultName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
                expect(storedProfile.name).toMatch(new RegExp(`^${escapedDefaultName}(?::\\d+)?$`))
            } else {
                // A provider with no catalog default waits for the user's model choice before naming the Profile.
                expect(storedProfile.name ?? "").toBe("")
            }

            const apiKeyLabel = API_KEY_LABELS[provider]
            if (!apiKeyLabel) continue

            if (provider === "ollama") {
                const customBaseUrl = profileCard.locator("vscode-checkbox").filter({ hasText: "Use custom base URL" })
                await customBaseUrl.click()
                await profileCard.locator('input[placeholder="Default: http://localhost:11434"]').fill("http://127.0.0.1:11434")
                await E2ETestHelper.waitUntil(async () => {
                    const profile = (await readJson<StoredProfile[]>(profilesPath)).find(
                        (candidate) => candidate.id === profileId,
                    )
                    return profile?.baseUrl === "http://127.0.0.1:11434"
                })
            }

            const apiKey = `e2e-secret-${provider}`
            const apiKeyInput = profileCard.getByRole("textbox", { name: apiKeyLabel, exact: true })
            await expect(apiKeyInput).toBeVisible()
            await apiKeyInput.fill(apiKey)
            await apiKeyInput.press("Tab")
            await E2ETestHelper.waitUntil(async () => {
                const apiKeys = await readJson<Record<string, { apiKey?: string }>>(apiKeysPath)
                return apiKeys[profileId]?.apiKey === apiKey
            })
            expect(await readFile(profilesPath, "utf8")).not.toContain(apiKey)
        }
        await removeTestProfile(sidebar, profilesPath, profileId)
        await E2ETestHelper.waitUntil(async () => {
            const keys = await readJson<Record<string, { apiKey?: string }>>(apiKeysPath)
            return !Object.hasOwn(keys, profileId)
        })
        await folderHost.expectNoNewDlineErrors()
    },
)

folderE2e(
    "Settings API Config - exposes and persists OpenAI Codex model controls",
    async function checkCodexControls({ folderHost }, testInfo) {
        const { page, sidebar } = folderHost
        const { profilesPath, profileId, profileCard } = await addTestProfile(folderHost)
        await profileCard.getByRole("combobox", { name: "Provider", exact: true }).selectOption("openai-codex")
        await E2ETestHelper.waitUntil(async () => {
            const profiles = await readJson<StoredProfile[]>(profilesPath)
            return profiles.find((profile) => profile.id === profileId)?.provider === "openai-codex"
        })

        // Pin a catalog entry so adding or reordering models does not change which limits this test checks.
        const modelId = "gpt-6.2-astra"
        const modelSearch = profileCard.locator('vscode-text-field[placeholder="Search, select, or enter a model ID..."] input')
        await modelSearch.click()
        await modelSearch.fill(modelId)
        await sidebar.getByRole("option", { name: /^gpt-6\.2-astra(?: New)?$/ }).click()
        await expect(modelSearch).toHaveValue(modelId)
        await E2ETestHelper.waitUntil(async () => {
            const profiles = await readJson<StoredProfile[]>(profilesPath)
            return profiles.find((profile) => profile.id === profileId)?.modelId === modelId
        })

        const apiFormat = profileCard.getByRole("combobox", { name: "API Format" })
        await expect(apiFormat).toBeVisible()
        await expect(apiFormat).toHaveValue(String(ApiFormat.OPENAI_RESPONSES))
        await expect(apiFormat).toBeDisabled()
        const websocket = profileCard.locator("vscode-checkbox").filter({ hasText: "Use WebSocket transport" })
        await expect(websocket).toHaveCount(1)
        await expect.poll(() => websocket.evaluate((element) => Boolean((element as HTMLInputElement).checked))).toBe(false)
        await websocket.click()
        await expect.poll(() => websocket.evaluate((element) => Boolean((element as HTMLInputElement).checked))).toBe(true)
        await E2ETestHelper.waitUntil(async () => {
            const profiles = await readJson<StoredProfile[]>(profilesPath)
            const config = profiles.find((profile) => profile.id === profileId)?.openaiCodex
            return config?.apiFormat === "OPENAI_RESPONSES" && config.websocketEnabled === true
        })

        const contextWindow = profileCard.getByRole("textbox", { name: "Context Window Size" })
        if (!(await contextWindow.isVisible())) {
            await profileCard.getByRole("button", { name: "Capability Configuration" }).click()
        }
        const maxTokens = profileCard.getByRole("textbox", { name: "Max Output Tokens" })
        await expect(contextWindow).toHaveValue("272000")
        await expect(maxTokens).toHaveValue("128000")
        await contextWindow.fill("400000")
        await contextWindow.press("Tab")
        await maxTokens.fill("64000")
        await maxTokens.press("Tab")
        await E2ETestHelper.waitUntil(async () => {
            const profiles = await readJson<StoredProfile[]>(profilesPath)
            const capabilities = profiles.find((profile) => profile.id === profileId)?.openaiCodex?.capabilities
            return capabilities?.contextWindow === 400_000 && capabilities.maxTokens === 64_000
        })

        // The OAuth control is presented in the product UI language.
        await expect(profileCard.getByRole("button", { name: "Sign in", exact: true })).toBeVisible()
        await expect(profileCard.getByText("ChatGPT: Not signed in")).toBeVisible()
        await expect(profileCard.getByText("Invalid credential", { exact: true })).toHaveCount(0)
        await expect(profileCard.getByRole("textbox", { name: /API Key|Access Token|Refresh Token|OAuth JSON/i })).toHaveCount(0)

        const originalViewport = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }))
        const originalSidebar = await page.locator('[id="workbench.parts.sidebar"]').boundingBox()
        if (!originalSidebar) throw new Error("VS Code primary sidebar is missing before the Codex layout check")
        let previousCardWidth = 0
        for (const sidebarWidth of [320, 480, 700]) {
            await resizePrimarySidebar(page, sidebarWidth)
            const cardBox = await profileCard.boundingBox()
            const containerBox = await profileCard.locator("..").boundingBox()
            expect(cardBox, "Codex Profile card should have a bounding box").not.toBeNull()
            expect(containerBox, "Codex Profile card container should have a bounding box").not.toBeNull()
            expect(cardBox?.width ?? 0, "Codex Profile card should fill its available content width").toBeGreaterThanOrEqual(
                (containerBox?.width ?? 0) - 1,
            )
            expect(cardBox?.width ?? 0, `Codex Profile card should grow with the ${sidebarWidth}px sidebar`).toBeGreaterThan(
                previousCardWidth,
            )
            previousCardWidth = cardBox?.width ?? 0
            const layout = await sidebar.evaluate(() => ({
                clientWidth: document.documentElement.clientWidth,
                scrollWidth: document.documentElement.scrollWidth,
            }))
            expect(layout.scrollWidth, `Codex Provider should not overflow at ${sidebarWidth}px`).toBeLessThanOrEqual(
                layout.clientWidth + 1,
            )
            await profileCard.screenshot({
                path: testInfo.outputPath(`codex-provider-not-signed-in-${sidebarWidth}px.png`),
            })
        }
        await resizePrimarySidebar(page, Math.round(originalSidebar.width), originalViewport)
        await removeTestProfile(sidebar, profilesPath, profileId)
    },
)
