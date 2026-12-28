import { readFile, writeFile } from "node:fs/promises"
import * as path from "node:path"
import type { ClineApiServerMock } from "@e2e/fixtures/server"
import { E2E_PROFILE_NAMES } from "@e2e/utils/api-profile"
import { expectComposerText } from "@e2e/utils/composer"
import { E2ETestHelper, e2e } from "@e2e/utils/helpers"
import { quitElectronHost } from "@e2e/utils/host-lifecycle"
import { startSettingControlStabilityObserver, stopSettingControlStabilityObserver } from "@e2e/utils/ui-stability"
import { expect, type Frame, type Locator, type Page } from "@playwright/test"
import { ApiFormat, type ModelPricing, type PriceSet } from "@shared/proto/dline/models/metadata"
import { createStorageContext } from "@shared/storage/storage-context"
import type { ElectronApplication } from "playwright"
import { URI } from "vscode-uri"
import { expectRemovedTiers, removeModelTiers, seedModelTiers } from "./model-tier-scenario"

type StoredPricing = Pick<ModelPricing, "currency" | "strategy">

interface StoredProfile {
    id: string
    name: string
    provider: string
    modelId: string
    baseUrl?: string
    webToolsMode?: string
    openai?: {
        apiFormat?: string
        customModelEnabled?: boolean
        serviceTier?: string
        serviceTierEnabled?: boolean
        streamIncludeUsage?: boolean
        openAiHeaders?: Record<string, string>
        reasoning?: {
            enableThinking?: boolean
            effort?: string
            thinkingBudget?: number
        }
        capabilities?: {
            contextWindow?: number
            maxTokens?: number
            supportsPromptCache?: boolean
            supportsTools?: boolean
            contextWindowTiers?: Array<{ id: string; contextWindow: number; label?: string }>
        }
        pricing?: StoredPricing
    }
    anthropic?: {
        enableLongContext?: boolean
        pricingTiersEnabled?: boolean
        reasoning?: {
            enableThinking?: boolean
            effort?: string
            thinkingBudget?: number
        }
        capabilities?: {
            contextWindow?: number
            contextWindowTiers?: Array<{ id: string; contextWindow: number; label?: string; apiModelSuffix?: string }>
        }
        pricing?: StoredPricing
    }
}

interface StoredApiKey {
    apiKey: string
    name: string
}

const profilesPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "api_profiles.json")
const settingsPath = (dlineDir: string) => path.join(dlineDir, "data", "settings", "settings.json")
const apiKeysPath = (dlineDir: string) => path.join(dlineDir, "data", "secrets", "api_keys.json")

async function readProfiles(dlineDir: string): Promise<StoredProfile[]> {
    return JSON.parse(await readFile(profilesPath(dlineDir), "utf8")) as StoredProfile[]
}

async function readSettings(dlineDir: string): Promise<Record<string, unknown>> {
    return JSON.parse(await readFile(settingsPath(dlineDir), "utf8")) as Record<string, unknown>
}

/** Workspace-scoped start-screen defaults live in the storage document bound to the opened folder. */
async function readWorkspaceSettings(dlineDir: string, workspaceDir: string): Promise<Record<string, unknown>> {
    // Match the extension's workspaceFolders[0].uri.fsPath before hashing, including Windows drive casing.
    const storage = createStorageContext({ clineDir: dlineDir, workspacePath: URI.file(workspaceDir).fsPath })
    try {
        return JSON.parse(await readFile(storage.workspaceSettingsFilePath, "utf8")) as Record<string, unknown>
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return {}
        throw error
    }
}

async function waitForProfile(
    dlineDir: string,
    name: string,
    predicate: (profile: StoredProfile) => boolean,
): Promise<StoredProfile> {
    return E2ETestHelper.waitForValue(async () => {
        const profile = (await readProfiles(dlineDir)).find((candidate) => candidate.name === name)
        return profile && predicate(profile) ? profile : undefined
    }, 15_000)
}

async function waitForApiKey(dlineDir: string, profileId: string, apiKey: string): Promise<StoredApiKey> {
    return E2ETestHelper.waitForValue(async () => {
        const apiKeys = JSON.parse(await readFile(apiKeysPath(dlineDir), "utf8")) as Record<string, StoredApiKey>
        return apiKeys[profileId]?.apiKey === apiKey ? apiKeys[profileId] : undefined
    }, 15_000)
}

async function openApiSettings(page: Page, sidebar: Frame): Promise<void> {
    await page.getByRole("button", { name: "Settings", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toBeVisible()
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

async function openProfileEditor(sidebar: Frame, profileName: string): Promise<Locator> {
    const card = getProfileCard(sidebar, profileName)
    await expect(card).toHaveCount(1)
    await expandProfileCard(card)
    const providerSelector = card.getByRole("combobox", { name: "Provider" })
    await expect(providerSelector).toBeVisible()
    return card
}

/** A model-id change can remount the configuration disclosures. */
async function ensureDisclosureExpanded(card: Locator, name: string): Promise<void> {
    const disclosure = card.getByRole("button", { name, exact: true })
    await expect(disclosure).toBeVisible()
    if ((await disclosure.getAttribute("aria-expanded")) !== "true") {
        await disclosure.click()
    }
    await expect(disclosure).toHaveAttribute("aria-expanded", "true")
}

async function ensureModelConfigurationExpanded(card: Locator): Promise<void> {
    await ensureDisclosureExpanded(card, "Capability Configuration")
    await expect(card.getByRole("textbox", { name: "Context Window Size" })).toBeVisible()
}

async function openModelConfiguration(sidebar: Frame, profileName: string): Promise<Locator> {
    const card = getProfileCard(sidebar, profileName)
    await expect(card).toHaveCount(1)
    await expandProfileCard(card)
    await ensureModelConfigurationExpanded(card)
    return card
}

async function setCapability(card: Locator, label: string, value: boolean): Promise<void> {
    const checkbox = card.locator("vscode-checkbox").filter({ hasText: label })
    await expect(checkbox).toHaveCount(1)
    await expect(checkbox).toBeVisible()
    const current = await checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))
    if (current !== value) {
        await checkbox.click()
    }
    await expect.poll(() => checkbox.evaluate((element) => Boolean((element as HTMLInputElement).checked))).toBe(value)
}

async function setTextField(card: Locator, name: string, value: string): Promise<void> {
    const field = card.getByRole("textbox", { name })
    await field.fill(value)
    await field.press("Tab")
    await expect(field).toHaveValue(value)
}

async function setPlaceholderField(card: Locator, placeholder: string, value: string): Promise<void> {
    const field = card.locator(`vscode-text-field[placeholder=${JSON.stringify(placeholder)}] input`)
    await expect(field).toHaveCount(1)
    await field.fill(value)
    await field.press("Tab")
    await expect(field).toHaveValue(value)
}

async function selectLabeledOption(card: Locator, sidebar: Frame, label: string, option: string): Promise<void> {
    const container = card.getByText(label, { exact: true }).locator("..")
    const trigger = container.getByRole("combobox")
    await expect(trigger).toHaveCount(1)
    await trigger.click()
    await sidebar.getByRole("option", { name: option, exact: true }).click()
}

/** Capability rows are always visible; they are no longer behind a disclosure. */
async function expectAdvancedValue(card: Locator, label: string, value: string): Promise<void> {
    const row = card.getByText(label, { exact: true }).locator("..")
    await expect(row).toBeVisible()
    await expect(row).toContainText(value)
}

async function expectModelInfoValue(card: Locator, slot: "inputPrice" | "outputPrice", value: string): Promise<void> {
    const price = card.locator(`[data-price-slot="${slot}"]`)
    await expect(price).toHaveCount(1)
    await expect(price).toBeVisible()
    await expect(price).toHaveText(value)
}

async function checkEnteredCredentials(sidebar: Frame, dlineDir: string, server: ClineApiServerMock): Promise<void> {
    const profileName = E2E_PROFILE_NAMES.persistence
    const modelDiscoveryBaseUrl = `${server.baseUrl}/mock/openai-compatible/chat`
    const modelDiscoveryApiKey = "dline-e2e-entered-model-discovery-key"
    const card = await openModelConfiguration(sidebar, profileName)
    const profile = (await readProfiles(dlineDir)).find((candidate) => candidate.name === profileName)
    if (!profile) throw new Error("OpenAI persistence profile is missing")

    await setPlaceholderField(card, "Enter base URL...", modelDiscoveryBaseUrl)
    await waitForProfile(dlineDir, profileName, (candidate) => candidate.baseUrl === modelDiscoveryBaseUrl)
    await setPlaceholderField(card, "Enter API Key...", modelDiscoveryApiKey)
    await waitForApiKey(dlineDir, profile.id, modelDiscoveryApiKey)

    await openModelPicker(card)
    const before = server.getModelListRequests().length
    await card.getByRole("button", { name: "Refresh models", exact: true }).click()
    const requests = () => server.getModelListRequests().slice(before)
    await expect.poll(requests).toContainEqual(
        expect.objectContaining({
            path: "/mock/openai-compatible/chat/v1/models",
            authorization: `Bearer ${modelDiscoveryApiKey}`,
        }),
    )
    await openModelPicker(card)
    await expect(sidebar.getByRole("option", { name: modelOptionName("dline-e2e-discovered-model") })).toBeVisible()
    expect(requests().filter((request) => request.path === "/mock/openai-compatible/chat/v1/models")).toHaveLength(1)
}

e2e(
    "Model configuration - updates Model Info immediately and preserves removed tiers after reopening VS Code",
    async ({ dlineDir, helper, openVSCode, server, userDataDir, workspaceDir }) => {
        e2e.setTimeout(180_000)
        const profileName = E2E_PROFILE_NAMES.persistence
        const modelDiscoveryBaseUrl = `${server.baseUrl}/mock/openai-compatible/chat`
        let firstApp: ElectronApplication | undefined
        let reopenedApp: ElectronApplication | undefined
        const profiles = await readProfiles(dlineDir)
        const persistenceProfile = profiles.find((profile) => profile.name === profileName)
        if (!persistenceProfile?.openai?.capabilities) throw new Error("OpenAI persistence profile is missing")
        delete persistenceProfile.openai.capabilities.supportsTools
        const tierProfile = profiles.find((profile) => profile.name === E2E_PROFILE_NAMES.mockAnthropic)
        if (!tierProfile) throw new Error("Anthropic tier removal profile is missing")
        seedModelTiers(tierProfile)
        await writeFile(profilesPath(dlineDir), `${JSON.stringify(profiles, null, 2)}\n`, "utf8")
        const readTierOverrides = async () => (await readProfiles(dlineDir)).find(({ id }) => id === tierProfile.id)?.anthropic

        try {
            firstApp = await openVSCode(workspaceDir)
            const firstPage = await firstApp.firstWindow()
            await E2ETestHelper.openClineSidebar(firstPage)
            const firstSidebar = await helper.getSidebar(firstPage)
            await helper.signin(firstSidebar)
            await openApiSettings(firstPage, firstSidebar)

            const target = "openai-official-responses"
            const requests = () => server.getModelListRequests().filter((request) => request.target === target).length
            server.setModelList(target, ["gpt-5.4-mini", "cached-before-restart"])
            const before = requests()
            const officialCard = await openModelConfiguration(firstSidebar, E2E_PROFILE_NAMES.mockOpenAiOfficialResponses)
            await expect(modelPickerInput(officialCard)).toHaveValue("gpt-5.4-mini")
            await officialCard.getByRole("button", { name: "Refresh models", exact: true }).click()
            await openModelPicker(officialCard)
            await expect(officialCard.getByRole("option", { name: modelOptionName("cached-before-restart") })).toBeVisible()
            await modelPickerInput(officialCard).press("Escape")
            expect(requests()).toBe(before + 1)
            const officialApiFormat = officialCard.getByRole("combobox", { name: "API Format" })
            await expect(officialApiFormat).toHaveValue(String(ApiFormat.OPENAI_RESPONSES))
            expect(await officialApiFormat.evaluate((element) => (element as HTMLElement).style.backgroundColor)).toBe(
                "var(--vscode-dropdown-background)",
            )
            await officialApiFormat.selectOption(String(ApiFormat.OPENAI_CHAT))
            await waitForProfile(
                dlineDir,
                E2E_PROFILE_NAMES.mockOpenAiOfficialResponses,
                (profile) => profile.openai?.apiFormat === "OPENAI_CHAT",
            )
            await officialApiFormat.selectOption(String(ApiFormat.OPENAI_RESPONSES))
            await waitForProfile(
                dlineDir,
                E2E_PROFILE_NAMES.mockOpenAiOfficialResponses,
                (profile) => profile.openai?.apiFormat === "OPENAI_RESPONSES",
            )

            const card = await openModelConfiguration(firstSidebar, profileName)
            await setPlaceholderField(card, "Enter base URL...", modelDiscoveryBaseUrl)
            await waitForProfile(dlineDir, profileName, (profile) => profile.baseUrl === modelDiscoveryBaseUrl)
            await expect(card.locator("vscode-checkbox").filter({ hasText: "Use custom model ID" })).toHaveCount(1)
            await setPlaceholderField(card, "Enter Model ID...", "dline-e2e-discovered-model")
            await waitForProfile(
                dlineDir,
                profileName,
                (profile) => profile.modelId === "dline-e2e-discovered-model" && profile.openai?.customModelEnabled === true,
            )
            const apiFormatSelector = card.getByRole("combobox", { name: "API Format" })
            await expect(apiFormatSelector).toHaveValue(String(ApiFormat.OPENAI_CHAT))
            await apiFormatSelector.selectOption(String(ApiFormat.OPENAI_RESPONSES))
            await expect(apiFormatSelector).toHaveValue(String(ApiFormat.OPENAI_RESPONSES))
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.apiFormat === "OPENAI_RESPONSES")
            await ensureModelConfigurationExpanded(card)

            await startSettingControlStabilityObserver(firstSidebar, { scope: card, label: "Supports Prompt Cache" }, "checked")
            await setCapability(card, "Supports Prompt Cache", false)
            await expectAdvancedValue(card, "Prompt Caching", "No")
            const promptCacheSamples = await stopSettingControlStabilityObserver(firstSidebar)
            expect(promptCacheSamples[0]).toBe("true")
            const firstUncheckedSample = promptCacheSamples.indexOf("false")
            expect(firstUncheckedSample).toBeGreaterThan(0)
            expect(promptCacheSamples.slice(firstUncheckedSample)).not.toContain("true")
            expect(promptCacheSamples.at(-1)).toBe("false")
            await setCapability(card, "Supports Prompt Cache", true)
            await expectAdvancedValue(card, "Prompt Caching", "Yes")
            const nativeTools = card.locator("vscode-checkbox").filter({ hasText: "Supports Native Tool Calls" })
            await expect.poll(() => nativeTools.evaluate((element) => Boolean((element as HTMLInputElement).checked))).toBe(true)
            await setCapability(card, "Supports Native Tool Calls", false)
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.capabilities?.supportsTools === false)
            await setCapability(card, "Supports Native Tool Calls", true)
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.capabilities?.supportsTools === true)

            await setTextField(card, "Context Window Size", "234567")
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.capabilities?.contextWindow === 234_567)
            await setTextField(card, "Max Output Tokens", "32768")
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.capabilities?.maxTokens === 32_768)
            // Current writers store currency and strategy directly on pricing;
            // the deprecated metered envelope is read compatibility only.
            await ensureDisclosureExpanded(card, "Pricing Configuration")
            const flatPrices = (profile: StoredProfile) => profile.openai?.pricing?.strategy?.flat?.prices
            await setTextField(card, "Input Price ($/1M tokens)", "1.25")
            await waitForProfile(dlineDir, profileName, (profile) => flatPrices(profile)?.inputPrice === 1.25)
            await setTextField(card, "Output Price ($/1M tokens)", "2.5")
            await waitForProfile(dlineDir, profileName, (profile) => flatPrices(profile)?.outputPrice === 2.5)
            await setTextField(card, "Cache Writes ($/1M tokens)", "0.75")
            await waitForProfile(dlineDir, profileName, (profile) => flatPrices(profile)?.cacheWritePrice === 0.75)
            await setTextField(card, "Cache Reads ($/1M tokens)", "0.25")
            await waitForProfile(dlineDir, profileName, (profile) => flatPrices(profile)?.cacheReadPrice === 0.25)
            await expect(card.getByText("235K", { exact: true })).toBeVisible()
            await expectModelInfoValue(card, "inputPrice", "$1.25")
            await expectModelInfoValue(card, "outputPrice", "$2.5")

            const storedBeforeReasoning = await waitForProfile(
                dlineDir,
                profileName,
                (profile) =>
                    profile.baseUrl === modelDiscoveryBaseUrl &&
                    profile.modelId === "dline-e2e-discovered-model" &&
                    profile.openai?.customModelEnabled === true &&
                    profile.openai?.capabilities?.contextWindow === 234_567 &&
                    profile.openai.capabilities.maxTokens === 32_768 &&
                    profile.openai.capabilities.supportsPromptCache === true &&
                    profile.openai.capabilities.supportsTools === true &&
                    flatPrices(profile)?.inputPrice === 1.25 &&
                    flatPrices(profile)?.outputPrice === 2.5 &&
                    flatPrices(profile)?.cacheWritePrice === 0.75 &&
                    flatPrices(profile)?.cacheReadPrice === 0.25,
            )
            expect(storedBeforeReasoning.openai?.capabilities?.contextWindow).toBe(234_567)
            expect(storedBeforeReasoning.openai?.pricing?.strategy?.flat?.prices).toMatchObject({
                inputPrice: 1.25,
                outputPrice: 2.5,
                cacheWritePrice: 0.75,
                cacheReadPrice: 0.25,
            })

            await setCapability(card, "Enable Thinking", false)
            await expect(card.getByText("Reasoning Effort", { exact: true }).last()).not.toBeVisible()
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.reasoning?.enableThinking === false)
            await setCapability(card, "Enable Thinking", true)
            await expect(card.getByText("Reasoning Effort", { exact: true }).last()).toBeVisible()
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.reasoning?.enableThinking === true)
            // The model declares effort mode, so the card offers only its declared effort levels.
            await selectLabeledOption(card, firstSidebar, "Reasoning Effort", "Medium")
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.reasoning?.effort === "medium")
            await setCapability(card, "Enable Service Tier", false)
            await expect(card.getByText("Service Tier", { exact: true }).last()).not.toBeVisible()
            // The stored profile omits a disabled flag rather than writing false, so
            // "off" covers both an absent and an explicitly false value.
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.serviceTierEnabled !== true)
            await setCapability(card, "Enable Service Tier", true)
            await expect(card.getByText("Service Tier", { exact: true }).last()).toBeVisible()
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.serviceTierEnabled === true)
            await selectLabeledOption(card, firstSidebar, "Service Tier", "Priority")
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.serviceTier === "priority")

            await card.getByRole("button", { name: "Custom Headers", exact: true }).click()
            await card.getByRole("button", { name: "Add Header", exact: true }).click()
            await setPlaceholderField(card, "Header name", "X-Dline-E2E")
            await waitForProfile(dlineDir, profileName, (profile) => profile.openai?.openAiHeaders?.["X-Dline-E2E"] === "")
            await setPlaceholderField(card, "Header value", "header-value")
            await waitForProfile(
                dlineDir,
                profileName,
                (profile) => profile.openai?.openAiHeaders?.["X-Dline-E2E"] === "header-value",
            )
            await expect(card.getByText("Legacy Azure API version", { exact: true })).toHaveCount(0)
            await expect(card.getByRole("checkbox", { name: "Use Microsoft Entra ID" })).toHaveCount(0)
            // Stream usage and prompt caching are automatic, so the card offers no
            // switch that could persist an opt-out the runtime would then honour.
            await expect(card.getByText("Include usage stats in stream responses", { exact: true })).toHaveCount(0)
            await expect(card.getByText("Use explicit prompt cache controls", { exact: true })).toHaveCount(0)

            await e2e.step("Remove Anthropic context tiers and reset pricing", async () => {
                const tierCard = await openModelConfiguration(firstSidebar, tierProfile.name)
                await ensureDisclosureExpanded(tierCard, "Pricing Configuration")
                await removeModelTiers(tierCard, readTierOverrides)
            })

            await quitElectronHost(firstApp)
            firstApp = undefined
            helper.clearCachedFrame()

            server.setModelList(target, ["fresh-only-after-manual-refresh"])
            reopenedApp = await openVSCode(workspaceDir)
            const reopenedPage = await reopenedApp.firstWindow()
            await E2ETestHelper.openClineSidebar(reopenedPage, { restoring: true })
            const reopenedSidebar = await helper.getSidebar(reopenedPage)
            await helper.signin(reopenedSidebar)
            await openApiSettings(reopenedPage, reopenedSidebar)

            const restored = await openProfileEditor(reopenedSidebar, E2E_PROFILE_NAMES.mockOpenAiOfficialResponses)
            const picker = await openModelPicker(restored)
            await expect(restored.getByRole("option", { name: modelOptionName("cached-before-restart") })).toBeVisible()
            await picker.fill("cached-before")
            await picker.press("Escape")
            await picker.click()
            await expect(restored.getByRole("option", { name: modelOptionName("gpt-5.4-mini") })).toBeVisible()
            expect(requests()).toBe(before + 1)
            await restored.getByRole("button", { name: "Refresh models", exact: true }).click()
            await expect(restored.getByRole("option", { name: /fresh-only-after-manual-refresh/ })).toBeVisible()
            await expect(restored.getByRole("option", { name: /cached-before-restart/ })).toHaveCount(0)
            expect(requests()).toBe(before + 2)
            await picker.press("Escape")
            const reopenedCard = await openModelConfiguration(reopenedSidebar, profileName)
            await expect(reopenedCard.locator('vscode-text-field[placeholder="Enter base URL..."] input')).toHaveValue(
                modelDiscoveryBaseUrl,
            )
            await expect(reopenedCard.locator('vscode-text-field[placeholder="Enter Model ID..."] input')).toHaveValue(
                "dline-e2e-discovered-model",
            )
            await expect(reopenedCard.getByRole("combobox", { name: "API Format" })).toHaveValue(
                String(ApiFormat.OPENAI_RESPONSES),
            )
            await expect(reopenedCard.getByRole("textbox", { name: "Context Window Size" })).toHaveValue("234567")
            await expect(reopenedCard.getByRole("textbox", { name: "Max Output Tokens" })).toHaveValue("32768")
            await ensureDisclosureExpanded(reopenedCard, "Pricing Configuration")
            await expect(reopenedCard.getByRole("textbox", { name: "Input Price ($/1M tokens)" })).toHaveValue("1.25")
            await expect(reopenedCard.getByRole("textbox", { name: "Output Price ($/1M tokens)" })).toHaveValue("2.5")
            await expect(reopenedCard.getByRole("textbox", { name: "Cache Writes ($/1M tokens)" })).toHaveValue("0.75")
            await expect(reopenedCard.getByRole("textbox", { name: "Cache Reads ($/1M tokens)" })).toHaveValue("0.25")
            await setCapability(reopenedCard, "Supports Prompt Cache", true)
            await setCapability(reopenedCard, "Supports Native Tool Calls", true)
            await setCapability(reopenedCard, "Enable Thinking", true)
            await expectAdvancedValue(reopenedCard, "Prompt Caching", "Yes")
            await expect(reopenedCard.getByText("Reasoning Effort", { exact: true }).last()).toBeVisible()
            await expect(reopenedCard.getByText("Medium", { exact: true }).last()).toBeVisible()
            await expect(reopenedCard.getByText("Priority", { exact: true }).last()).toBeVisible()
            await reopenedCard.getByRole("button", { name: "Custom Headers", exact: true }).click()
            await expect(reopenedCard.locator('vscode-text-field[placeholder="Header name"] input')).toHaveValue("X-Dline-E2E")
            await expect(reopenedCard.locator('vscode-text-field[placeholder="Header value"] input')).toHaveValue("header-value")
            await expect(reopenedCard.getByText("Legacy Azure API version", { exact: true })).toHaveCount(0)
            await expect(reopenedCard.getByRole("checkbox", { name: "Use Microsoft Entra ID" })).toHaveCount(0)
            // Reopening a persisted profile must not resurrect either removed
            // switch, which would let an old profile write an opt-out back.
            await expect(reopenedCard.getByText("Include usage stats in stream responses", { exact: true })).toHaveCount(0)
            await expect(reopenedCard.getByText("Use explicit prompt cache controls", { exact: true })).toHaveCount(0)
            await expect(reopenedCard.getByText("235K", { exact: true })).toBeVisible()
            await expectModelInfoValue(reopenedCard, "inputPrice", "$1.25")
            await expectModelInfoValue(reopenedCard, "outputPrice", "$2.5")
            await e2e.step("Verify Anthropic tiers stay removed after restart", async () => {
                const tierCard = await openModelConfiguration(reopenedSidebar, tierProfile.name)
                await ensureDisclosureExpanded(tierCard, "Pricing Configuration")
                await expectRemovedTiers(tierCard, await readTierOverrides())
            })
            expect(server.getMockConsumptions()).toHaveLength(0)
            await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
        } finally {
            await quitElectronHost(reopenedApp)
            await quitElectronHost(firstApp)
        }
    },
)

e2e(
    "OpenAI task profiles - selection, rename, and task-local switch route subsequent turns",
    async ({ dlineDir, helper, page, server, sidebar, userDataDir }) => {
        e2e.setTimeout(180_000)
        await helper.signin(sidebar)
        const requests = () => server.getModelListRequests().filter((entry) => entry.target === "openai-compatible-chat")
        await expect.poll(requests).toHaveLength(1)
        const verifyOpenAi = async () => {
            const trigger = sidebar.getByRole("combobox", { name: "Task model", exact: true })
            await trigger.click()
            const menu = sidebar.getByRole("dialog", { name: "Switch model temporarily" })
            await expect(menu.getByRole("option")).toHaveText([
                "dline-e2e-model (Follow Profile)",
                "dline-e2e-discovered-model",
                "dline-e2e-model",
            ])
            await menu.getByRole("combobox", { name: "Model ID" }).press("Escape")
            await expect(menu).toBeHidden()
        }
        await verifyOpenAi()
        expect(requests()).toHaveLength(1)
        await openApiSettings(page, sidebar)

        const mockCard = await openModelConfiguration(sidebar, E2E_PROFILE_NAMES.mockOpenAi)
        await setTextField(mockCard, "Context Window Size", "131072")
        // The tier list only renders once the profile opts in.
        await setCapability(mockCard, "Enable Service Tier", true)
        await selectLabeledOption(mockCard, sidebar, "Service Tier", "Priority")
        await waitForProfile(
            dlineDir,
            E2E_PROFILE_NAMES.mockOpenAi,
            (profile) =>
                profile.openai?.apiFormat === "OPENAI_CHAT" &&
                profile.openai.capabilities?.contextWindow === 131_072 &&
                profile.openai.serviceTier === "priority",
        )

        const responsesCard = await openModelConfiguration(sidebar, E2E_PROFILE_NAMES.mockOpenAiResponses)
        await setTextField(responsesCard, "Context Window Size", "262144")
        await setCapability(responsesCard, "Enable Thinking", true)
        await selectLabeledOption(responsesCard, sidebar, "Reasoning Effort", "Medium")
        // The tier list only renders once the profile opts in.
        await setCapability(responsesCard, "Enable Service Tier", true)
        await selectLabeledOption(responsesCard, sidebar, "Service Tier", "Flex")
        await waitForProfile(
            dlineDir,
            E2E_PROFILE_NAMES.mockOpenAiResponses,
            (profile) =>
                profile.openai?.apiFormat === "OPENAI_RESPONSES" &&
                profile.openai.capabilities?.contextWindow === 262_144 &&
                profile.openai.reasoning?.effort === "medium" &&
                profile.openai.serviceTier === "flex",
        )

        await sidebar.getByRole("button", { name: "Done" }).click()
        const modelSwitcher = sidebar.getByRole("button", { name: "Select model" })
        await modelSwitcher.click()
        await sidebar.getByRole("option").filter({ hasText: E2E_PROFILE_NAMES.mockOpenAiResponses }).click()
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAiResponses)
        await modelSwitcher.click()
        await sidebar.getByRole("option").filter({ hasText: E2E_PROFILE_NAMES.mockOpenAi }).click()
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAi)

        server.resetOpenAiMock()
        server.enqueueResponses("openai-compatible-chat", {
            type: "tool",
            id: "call_openai_chat_profile_completion",
            name: "attempt_completion",
            arguments: { result: "E2E_OPENAI_CHAT_PROFILE_OK" },
            expectedRequestIncludes: ["E2E_OPENAI_CHAT_PROFILE_TURN"],
        })
        server.enqueueResponses("openai-compatible-responses", {
            type: "tool",
            id: "call_openai_responses_profile_completion",
            name: "attempt_completion",
            arguments: { result: "E2E_OPENAI_RESPONSES_PROFILE_OK" },
            expectedRequestIncludes: ["E2E_OPENAI_RESPONSES_PROFILE_TURN"],
        })

        const input = sidebar.getByTestId("chat-input")
        await input.fill("E2E_OPENAI_CHAT_PROFILE_TURN")
        await sidebar.getByTestId("send-button").click()
        await expect(sidebar.getByText("E2E_OPENAI_CHAT_PROFILE_OK", { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(1)
        await verifyOpenAi()
        expect(requests()).toHaveLength(0)
        const chatRequest = server.getMockConsumptions("openai-compatible-chat")[0]
        expect(chatRequest).toMatchObject({
            protocol: "openai-chat",
            thinking: { mode: "effort", effort: "high" },
        })
        expect(chatRequest.requestBody).toMatchObject({
            model: "dline-e2e-model",
            service_tier: "priority",
            reasoning_effort: "high",
        })

        const expandTaskHeader = sidebar.getByLabel("Expand task header")
        if (await expandTaskHeader.isVisible()) {
            await expandTaskHeader.click()
        }
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAi)
        const contextMaximum = sidebar.locator('[title="Maximum context window size for this model"]')
        await expect(contextMaximum).toHaveText("131.1k")

        await openApiSettings(page, sidebar)
        const renamedProfile = `${E2E_PROFILE_NAMES.mockOpenAi} Renamed`
        const renameCard = getProfileCard(sidebar, E2E_PROFILE_NAMES.mockOpenAi)
        await expandProfileCard(renameCard)
        const profileNameInput = renameCard.locator('input[aria-label="Profile name"]')
        await profileNameInput.fill(renamedProfile)
        await profileNameInput.blur()
        await waitForProfile(dlineDir, renamedProfile, () => true)
        await sidebar.getByRole("button", { name: "Done" }).click()

        await expect(modelSwitcher).toHaveText(renamedProfile)
        await expect(contextMaximum).toHaveText("131.1k")

        await modelSwitcher.click()
        await sidebar.getByRole("option").filter({ hasText: E2E_PROFILE_NAMES.mockOpenAiResponses }).click()
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAiResponses)
        await expect(contextMaximum).toHaveText("262.1k")

        await expect(input).toBeEnabled()
        await input.fill("E2E_OPENAI_RESPONSES_PROFILE_TURN")
        await input.press("Enter")
        await expect(sidebar.getByText("E2E_OPENAI_RESPONSES_PROFILE_OK", { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getRequestCount("openai-compatible-responses")).toBe(1)
        const responsesRequest = server.getMockConsumptions("openai-compatible-responses")[0]
        expect(responsesRequest).toMatchObject({
            protocol: "openai-responses",
            thinking: { mode: "effort", effort: "medium" },
        })
        expect(responsesRequest.requestBody).toMatchObject({
            model: "dline-e2e-model",
            service_tier: "flex",
            reasoning: { effort: "medium" },
        })
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    },
)

e2e(
    "Mode-specific profiles - Plan uses OpenAI Medium and Act uses Anthropic High",
    async ({ dlineDir, helper, page, server, sidebar, userDataDir, workspaceDir }) => {
        e2e.setTimeout(210_000)
        await helper.signin(sidebar)
        await openApiSettings(page, sidebar)

        const openAiCard = await openModelConfiguration(sidebar, E2E_PROFILE_NAMES.mockOpenAi)
        await setCapability(openAiCard, "Enable Thinking", true)
        await selectLabeledOption(openAiCard, sidebar, "Reasoning Effort", "Medium")
        await waitForProfile(
            dlineDir,
            E2E_PROFILE_NAMES.mockOpenAi,
            (profile) =>
                profile.provider === "openai" &&
                profile.openai?.reasoning?.enableThinking === true &&
                profile.openai.reasoning.effort === "medium",
        )

        const anthropicCard = await openProfileEditor(sidebar, E2E_PROFILE_NAMES.mockAnthropic)
        await ensureDisclosureExpanded(anthropicCard, "Capability Configuration")
        const anthropicWebToolsMode = anthropicCard.getByRole("combobox", { name: "Web Tools mode", exact: true })
        await anthropicWebToolsMode.selectOption({ label: "Off" })
        await expect(anthropicWebToolsMode).toHaveValue("2")
        await waitForProfile(
            dlineDir,
            E2E_PROFILE_NAMES.mockAnthropic,
            (profile) => profile.webToolsMode === "WEB_TOOLS_MODE_FORCE_OFF",
        )
        await selectOfficialModel(anthropicCard, sidebar, "claude-opus-4-8")
        await waitForProfile(
            dlineDir,
            E2E_PROFILE_NAMES.mockAnthropic,
            (profile) => profile.provider === "anthropic" && profile.modelId === "claude-opus-4-8",
        )
        await setCapability(anthropicCard, "Enable Thinking", true)
        await selectLabeledOption(anthropicCard, sidebar, "Adaptive Thinking", "High")
        await waitForProfile(
            dlineDir,
            E2E_PROFILE_NAMES.mockAnthropic,
            (profile) =>
                profile.modelId === "claude-opus-4-8" &&
                profile.anthropic?.reasoning?.enableThinking === true &&
                profile.anthropic.reasoning.effort === "high" &&
                !profile.anthropic.reasoning.thinkingBudget,
        )

        await sidebar.getByRole("button", { name: "Done" }).click()
        const modelSwitcher = sidebar.getByRole("button", { name: "Select model" })
        await modelSwitcher.click()
        const enableSplitModels = sidebar.getByTitle("Use different models per mode")
        if (await enableSplitModels.isVisible()) {
            await expect(enableSplitModels).toHaveAttribute("aria-checked", "false")
            await enableSplitModels.focus()
            await enableSplitModels.press("Enter")
            await expect(sidebar.getByTitle("Disable per-mode models")).toHaveAttribute("aria-checked", "true")
            await E2ETestHelper.waitForValue(async () => {
                // A start-screen toggle belongs to the opened workspace's document,
                // leaving every other workspace's default untouched.
                const settings = await readWorkspaceSettings(dlineDir, workspaceDir)
                return settings.planActSeparateModelsSetting === true ? true : undefined
            })
        }
        await sidebar.getByRole("button", { name: "Act", exact: true }).press("Enter")
        await sidebar
            .getByRole("option")
            .filter({ has: sidebar.getByText(E2E_PROFILE_NAMES.mockAnthropic, { exact: true }) })
            .press("Enter")
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockAnthropic)

        await modelSwitcher.click()
        await sidebar.getByRole("button", { name: "Plan", exact: true }).press("Enter")
        await sidebar
            .getByRole("option")
            .filter({ has: sidebar.getByText(E2E_PROFILE_NAMES.mockOpenAi, { exact: true }) })
            .press("Enter")
        await E2ETestHelper.waitForValue(async () => {
            const settings = await readWorkspaceSettings(dlineDir, workspaceDir)
            return settings.planActSeparateModelsSetting === true &&
                settings.planModeProfile === E2E_PROFILE_NAMES.mockOpenAi &&
                settings.actModeProfile === E2E_PROFILE_NAMES.mockAnthropic
                ? settings
                : undefined
        })

        const planMode = sidebar.getByRole("switch", { name: "Plan" })
        const actMode = sidebar.getByRole("switch", { name: "Act" })
        await expect(actMode).toHaveAttribute("aria-checked", "true")
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockAnthropic)
        await planMode.click()
        await expect(planMode).toHaveAttribute("aria-checked", "true")
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockOpenAi)

        server.resetOpenAiMock()
        server.enqueueResponses("openai-compatible-chat", {
            type: "tool",
            id: "call_mode_profile_plan_qna",
            name: "qna_respond",
            arguments: { response: "E2E_MODE_PROFILE_PLAN_OPENAI_OK" },
            expectedRequestIncludes: ["E2E_MODE_PROFILE_PLAN_TURN"],
        })
        server.enqueueResponses(
            "anthropic-messages",
            {
                type: "tool",
                id: "call_mode_profile_act_switch",
                name: "attempt_completion",
                arguments: { result: "E2E_MODE_PROFILE_ACT_SWITCH_OK" },
                expectedRequestIncludes: [
                    "E2E_MODE_PROFILE_PLAN_TURN",
                    "ACT MODE",
                    "[The user has switched to ACT MODE, so you may now proceed with the task.]",
                ],
                expectedRequestExcludes: ["E2E_MODE_PROFILE_ACT_TURN"],
            },
            {
                type: "tool",
                id: "call_mode_profile_act_completion",
                name: "attempt_completion",
                arguments: { result: "E2E_MODE_PROFILE_ACT_ANTHROPIC_OK" },
                expectedRequestIncludes: ["E2E_MODE_PROFILE_PLAN_TURN", "E2E_MODE_PROFILE_ACT_TURN", "ACT MODE"],
            },
        )

        const input = sidebar.getByTestId("chat-input")
        await input.fill("E2E_MODE_PROFILE_PLAN_TURN")
        await sidebar.getByTestId("send-button").click()
        await expect(sidebar.getByText("E2E_MODE_PROFILE_PLAN_OPENAI_OK", { exact: true })).toBeVisible()
        await expect(input).toBeEnabled()
        await expectComposerText(input, "")
        await expect.poll(() => server.getRequestCount("openai-compatible-chat")).toBe(1)
        const planRequest = server.getMockConsumptions("openai-compatible-chat")[0]
        expect(planRequest).toMatchObject({
            protocol: "openai-chat",
            thinking: { mode: "effort", effort: "medium" },
        })
        expect(planRequest.requestBody).toMatchObject({
            model: "dline-e2e-model",
            reasoning_effort: "medium",
        })

        await actMode.evaluate((element) => (element as HTMLElement).click())
        await expect(actMode).toHaveAttribute("aria-checked", "true")
        await expect(modelSwitcher).toHaveText(E2E_PROFILE_NAMES.mockAnthropic)

        // Switching with an empty composer answers the waiting Q&A with the switch
        // notice. That request must already use the Act Profile, before a typed turn.
        await expect(sidebar.getByText("E2E_MODE_PROFILE_ACT_SWITCH_OK", { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getRequestCount("anthropic-messages")).toBe(1)
        const actRequest = server.getMockConsumptions("anthropic-messages")[0]
        expect(actRequest.contractError).toBeUndefined()
        expect(actRequest).toMatchObject({
            protocol: "anthropic-messages",
            thinking: { mode: "effort", effort: "high" },
        })
        expect(actRequest.requestBody).toMatchObject({
            model: "claude-opus-4-8",
            thinking: { type: "adaptive" },
            output_config: { effort: "high" },
        })
        expect(actRequest.requestHeaders["anthropic-beta"]).toBeUndefined()

        await expect(input).toBeEnabled()
        await input.fill("E2E_MODE_PROFILE_ACT_TURN")
        await sidebar.getByTestId("send-button").click()
        await expect(sidebar.getByText("E2E_MODE_PROFILE_ACT_ANTHROPIC_OK", { exact: false }).last()).toBeVisible()
        await expect.poll(() => server.getRequestCount("anthropic-messages")).toBe(2)
        expect(server.getMockConsumptions("anthropic-messages")[1].contractError).toBeUndefined()
        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    },
)

async function checkPricingTiers(sidebar: Frame, dlineDir: string): Promise<void> {
    const profileName = E2E_PROFILE_NAMES.mockOpenAiOfficialResponses
    const card = await openModelConfiguration(sidebar, profileName)

    // OpenAI models have no context-window tiers; context is controlled directly.
    await expect(card.getByRole("button", { name: "Add Context Tier" })).toHaveCount(0)

    // A flat declaration already prices one unbounded band. Adding a tier
    // splits it into a bounded band and an unbounded tail, retaining the rates.
    await ensureDisclosureExpanded(card, "Pricing Configuration")
    const pricingMode = card.getByRole("combobox", { name: "Pricing Mode", exact: true })
    await expect(pricingMode).toHaveText("Flat rate")
    const removePricingTier = card.getByRole("button", { name: "Remove Pricing Tier", exact: true })
    await expect(removePricingTier).toHaveCount(0)
    const initialBandCount = 1
    const priceFields = [
        { slot: "inputPrice", label: "Input Price ($/1M tokens)" },
        { slot: "outputPrice", label: "Output Price ($/1M tokens)" },
        { slot: "cacheWritePrice", label: "Cache Writes ($/1M tokens)" },
        { slot: "cacheReadPrice", label: "Cache Reads ($/1M tokens)" },
    ] as const
    const initialPrices: PriceSet = {}
    const initialValues = new Map<string, string>()
    for (const { slot, label } of priceFields) {
        const field = card.getByRole("textbox", { name: label, exact: true })
        await expect(field).toHaveCount(1)
        const value = await field.inputValue()
        initialValues.set(label, value)
        if (value !== "") initialPrices[slot] = Number(value)
    }
    expect(initialPrices.inputPrice).toBeGreaterThanOrEqual(0)
    expect(initialPrices.outputPrice).toBeGreaterThanOrEqual(0)

    const addPricingTier = card.getByRole("button", { name: "Add Pricing Tier", exact: true })
    await expect(addPricingTier).toHaveCount(0)
    await pricingMode.click()
    await sidebar.getByRole("option", { name: "By context size", exact: true }).click()
    await expect(pricingMode).toHaveText("By context size")
    await expect(addPricingTier).toBeVisible()
    await addPricingTier.click()
    await expect(removePricingTier).toHaveCount(initialBandCount + 1)
    await expect(card.getByRole("textbox", { name: "Up To Input Tokens", exact: true })).toHaveValue("128000")
    await expect(card.getByText("No upper limit", { exact: true })).toHaveCount(1)
    for (let tier = 1; tier <= initialBandCount + 1; tier++) {
        for (const { label } of priceFields) {
            await expect(card.getByRole("textbox", { name: `Tier ${tier} ${label}`, exact: true })).toHaveValue(
                initialValues.get(label)!,
            )
        }
    }

    // Edit the new tail through the UI, then compare the complete persisted
    // bands with the independently observed UI count, bounds, and rates.
    await setTextField(card, "Tier 2 Input Price ($/1M tokens)", "1.75")
    await expect
        .poll(async () => {
            const profile = (await readProfiles(dlineDir)).find((candidate) => candidate.name === profileName)
            return profile?.openai?.pricing?.strategy?.contextWindow?.bands
        })
        .toEqual([{ maxInputTokens: 128_000, prices: initialPrices }, { prices: { ...initialPrices, inputPrice: 1.75 } }])
}

/**
 * The picker displays the host's Profile candidates. Its placeholder differs per
 * provider, and the toolkit field renders its input inside a shadow root, so
 * the field is matched on the shared `role="combobox"` the picker sets.
 */
function modelPickerInput(card: Locator): Locator {
    return card.locator('vscode-text-field[role="combobox"] input')
}

/**
 * Opens the listed-model picker, switching away from a persisted custom-model
 * field when necessary. Opening only clears the query; discovery is a separate command.
 */
async function openModelPicker(card: Locator): Promise<Locator> {
    const customModelToggle = card.locator("vscode-checkbox").filter({ hasText: "Use custom model ID" })
    if ((await customModelToggle.count()) === 1) {
        const customModelEnabled = () => customModelToggle.evaluate((element) => Boolean((element as HTMLInputElement).checked))
        if (await customModelEnabled()) await customModelToggle.click()
        await expect.poll(customModelEnabled).toBe(false)
    }
    const input = modelPickerInput(card)
    await expect(input).toHaveCount(1)
    await input.click()
    return input
}

/**
 * Picks a model through the picker's own listbox.
 *
 * A row's accessible name is the model id plus an optional origin badge, and
 * ids can be prefixes of one another, so the name is anchored on both ends.
 */
async function selectOfficialModel(card: Locator, sidebar: Frame, modelId: string): Promise<void> {
    const input = await openModelPicker(card)
    await input.fill(modelId)
    await sidebar.getByRole("option", { name: modelOptionName(modelId) }).click()
    await expect(input).toHaveValue(modelId)
}

/** Matches exactly one picker row: the model id, optionally followed by a badge. */
function modelOptionName(modelId: string): RegExp {
    return new RegExp(`^${escapeRegExp(modelId)}( (New|Custom))?$`)
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
}

async function checkListedModels(sidebar: Frame, server: ClineApiServerMock): Promise<void> {
    const before = server.getModelListRequests().length
    const listedSinceStart = () => server.getModelListRequests().slice(before)

    // OpenAI official profile: one picker covers catalog and remote models while
    // the custom model ID switch stays available for ids no listing returns.
    server.setModelList("openai-official-responses", ["gpt-5.4-mini", "dline-e2e-discovered-model"])
    const openAiCard = await openModelConfiguration(sidebar, E2E_PROFILE_NAMES.mockOpenAiOfficialResponses)
    await expect(openAiCard.locator("vscode-checkbox").filter({ hasText: "Use custom model ID" })).toHaveCount(1)
    const input = await openModelPicker(openAiCard)
    await input.fill("unlisted-model")
    await expect(openAiCard.getByRole("option", { name: modelOptionName("unlisted-model") })).toBeVisible()
    await input.press("Escape")
    await input.click()
    expect(listedSinceStart().filter((request) => request.target === "openai-official-responses")).toHaveLength(0)
    await openAiCard.getByRole("button", { name: "Refresh models", exact: true }).click()
    await expect(sidebar.getByRole("option", { name: modelOptionName("gpt-5.4-mini") })).toBeVisible()
    // Models only the provider lists are badged as newly discovered.
    const discoveredOption = sidebar.getByRole("option", { name: modelOptionName("dline-e2e-discovered-model") })
    await expect(discoveredOption).toBeVisible()
    await expect(discoveredOption).toContainText("New")
    await expect.poll(() => listedSinceStart().filter((request) => request.target === "openai-official-responses").length).toBe(1)

    // Anthropic profile: same merged contract, listed with x-api-key.
    const anthropicCard = await openModelConfiguration(sidebar, E2E_PROFILE_NAMES.mockAnthropic)
    await openModelPicker(anthropicCard)
    await anthropicCard.getByRole("button", { name: "Refresh models", exact: true }).click()
    await expect(sidebar.getByRole("option", { name: modelOptionName("claude-sonnet-4-6") })).toBeVisible()
    await expect(sidebar.getByRole("option", { name: modelOptionName("dline-e2e-discovered-model") })).toBeVisible()
    await expect
        .poll(() => listedSinceStart().filter((request) => request.target === "anthropic-messages").length)
        .toBeGreaterThan(0)
    expect(listedSinceStart().find((request) => request.target === "anthropic-messages")).toMatchObject({
        path: "/mock/anthropic/v1/models",
        apiKey: "dline-e2e-api-key",
    })

    // DeepSeek profile: the vendor listing is an OpenAI-style `GET /models`.
    // Model discovery is independent of the capability disclosure.
    const deepSeekCard = await openProfileEditor(sidebar, E2E_PROFILE_NAMES.mockDeepSeek)
    await openModelPicker(deepSeekCard)
    await deepSeekCard.getByRole("button", { name: "Refresh models", exact: true }).click()
    await expect(sidebar.getByRole("option", { name: modelOptionName("deepseek-flash") })).toBeVisible()
    await expect(sidebar.getByRole("option", { name: modelOptionName("dline-e2e-discovered-model") })).toBeVisible()
    await expect.poll(() => listedSinceStart().filter((request) => request.target === "deepseek-chat").length).toBeGreaterThan(0)
}

async function checkNativeWindow(sidebar: Frame, dlineDir: string, server: ClineApiServerMock): Promise<void> {
    const profileName = E2E_PROFILE_NAMES.mockAnthropic
    const card = await openModelConfiguration(sidebar, profileName)
    const webToolsMode = card.getByRole("combobox", { name: "Web Tools mode" })
    await webToolsMode.selectOption({ label: "Off" })
    await waitForProfile(dlineDir, profileName, (profile) => profile.webToolsMode === "WEB_TOOLS_MODE_FORCE_OFF")
    await expect(card.locator("vscode-checkbox").filter({ hasText: "Enable Long Context" })).toHaveCount(0)
    await expect(card.getByRole("button", { name: "Add Context Tier" })).toHaveCount(0)
    const contextWindow = card.getByRole("textbox", { name: "Context Window Size" })
    await expect(contextWindow).toHaveValue("600000")
    await waitForProfile(dlineDir, profileName, (profile) => profile.anthropic?.capabilities?.contextWindow === undefined)
    await setTextField(card, "Context Window Size", "1500000")
    await waitForProfile(
        dlineDir,
        profileName,
        (profile) =>
            profile.anthropic?.capabilities?.contextWindow === 1_500_000 &&
            profile.anthropic.capabilities.contextWindowTiers === undefined,
    )

    await finishModelSettings(sidebar, server)
    const modelSwitcher = sidebar.getByRole("button", { name: "Select model" })
    if ((await modelSwitcher.innerText()).trim() !== profileName) {
        await modelSwitcher.click()
        await sidebar
            .getByRole("option")
            .filter({ has: sidebar.getByText(profileName, { exact: true }) })
            .click()
    }

    server.enqueueResponses("anthropic-messages", {
        type: "tool",
        name: "attempt_completion",
        arguments: { result: "E2E_ANTHROPIC_NATIVE_DONE" },
        expectedRequestIncludes: ["E2E_ANTHROPIC_NATIVE_TASK"],
    })

    const input = sidebar.getByTestId("chat-input")
    await input.fill("E2E_ANTHROPIC_NATIVE_TASK")
    await sidebar.getByTestId("send-button").click()
    await expect(sidebar.getByText("E2E_ANTHROPIC_NATIVE_DONE", { exact: false }).last()).toBeVisible()
    const expandTaskHeader = sidebar.getByLabel("Expand task header")
    if (await expandTaskHeader.isVisible()) await expandTaskHeader.click()
    await expect(sidebar.locator('[title="Maximum context window size for this model"]')).toHaveText("1.5m")
    await expect.poll(() => server.getRequestCount("anthropic-messages")).toBe(1)
    const requests = server.getMockConsumptions()
    expect(requests).toHaveLength(1)
    const [request] = requests
    expect(request).toMatchObject({ target: "anthropic-messages", responseType: "tool", toolName: "attempt_completion" })
    expect(request.contractError).toBeUndefined()
    expect(request.completedAtMs).toBeDefined()
    expect(request.requestBody).toMatchObject({ model: "claude-sonnet-4-6" })
    expect(request.requestHeaders["anthropic-beta"]).toBeUndefined()
}

async function finishModelSettings(sidebar: Frame, server: ClineApiServerMock): Promise<void> {
    await sidebar.getByRole("button", { name: "Done", exact: true }).click()
    await expect(sidebar.getByRole("heading", { name: "Model Configuration" })).toHaveCount(0)
    const input = sidebar.getByTestId("chat-input")
    await expect(input).toBeEnabled()
    await expectComposerText(input, "")
    expect(server.getMockConsumptions()).toHaveLength(0)
}

e2e(
    "Model configuration - discovers models, edits pricing and uses the native window",
    async ({ dlineDir, helper, page, server, sidebar, userDataDir }) => {
        e2e.setTimeout(180_000)
        await helper.signin(sidebar)
        await e2e.step("Merge catalog and newly listed official models", async () => {
            await openApiSettings(page, sidebar)
            await checkListedModels(sidebar, server)
            await finishModelSettings(sidebar, server)
        })
        await e2e.step("Persist credentials and list against the entered endpoint", async () => {
            await openApiSettings(page, sidebar)
            await checkEnteredCredentials(sidebar, dlineDir, server)
            await finishModelSettings(sidebar, server)
        })
        await e2e.step("Split and persist OpenAI usage-based pricing bands", async () => {
            await openApiSettings(page, sidebar)
            await checkPricingTiers(sidebar, dlineDir)
            await finishModelSettings(sidebar, server)
        })
        await e2e.step("Apply the Anthropic native window and preserve the API model ID", async () => {
            await openApiSettings(page, sidebar)
            await checkNativeWindow(sidebar, dlineDir, server)
        })

        await E2ETestHelper.expectNoUnexpectedDlineErrors(userDataDir)
    },
)
