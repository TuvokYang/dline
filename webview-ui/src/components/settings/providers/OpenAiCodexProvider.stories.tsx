import { OpenAiCodexAuthStatus, OpenAiCodexAuthStatusResponse } from "@shared/proto/dline/account"
import { AvailableModelsResponse, ProviderModelGroup } from "@shared/proto/dline/models"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { ApiProfile } from "@shared/proto/dline/profile"
import { AccountUsage } from "@shared/proto/dline/state"
import { accountUsageToProto } from "@shared/proto-conversions/account-usage-conversion"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { expect, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { AccountServiceClient, ModelsServiceClient } from "@/services/grpc-client"
import { OpenAiCodexProvider } from "./OpenAiCodexProvider"
import { codexUsageFixture } from "./usageStoryFixtures"

const modelId = "gpt-6.3-astra"
const codexProfile = ApiProfile.create({
    id: "storybook-codex-astra",
    name: "ChatGPT Subscription",
    provider: "openai-codex",
    modelId,
    openaiCodex: { reasoning: { effort: "persistent" } },
})
const accountModels = ProviderModelGroup.create({
    provider: "openai-codex",
    models: [
        {
            id: modelId,
            name: "GPT-6.3 Astra",
            apiFormats: [ApiFormat.OPENAI_RESPONSES],
            capabilities: {
                supportsReasoning: true,
                thinking: {
                    supported: true,
                    mode: "effort",
                    effortLevels: ["low", "medium", "high", "xhigh", "max"],
                    canDisable: false,
                    defaultEffort: "high",
                    persistentSupported: true,
                    persistentBudgetSeconds: 86_400,
                },
            },
        },
    ],
})
const usage = { ...codexUsageFixture, profileId: codexProfile.id, resetCreditsAvailableCount: 0, resetCredits: [] }
let catalogVersion = 30_000

function CodexFixture() {
    const [profile, setProfile] = useState(codexProfile)
    return (
        <UiLanguageProvider language="zh-CN">
            <div className="w-full max-w-[420px] rounded-xs border border-editor-widget-border p-3">
                <OpenAiCodexProvider
                    onUpdate={(updates) => setProfile((current) => ({ ...current, ...updates }))}
                    profile={profile}
                    showModelOptions
                />
            </div>
        </UiLanguageProvider>
    )
}

const meta = {
    title: "Settings/Providers/OpenAiCodexProvider",
    component: CodexFixture,
    parameters: { layout: "fullscreen" },
    decorators: [(Story) => createStorybookDecorator({ providersVersion: catalogVersion, accountUsage: usage }, "p-6")(Story)],
    beforeEach: () => {
        catalogVersion += 1
        const getCatalog = ModelsServiceClient.getAvailableModels
        const listModels = ModelsServiceClient.refreshProviderModels
        const getAuth = AccountServiceClient.getOpenAiCodexAuthStatus
        const getUsage = AccountServiceClient.getProviderUsage
        const subscribe = AccountServiceClient.subscribeToProviderUsage
        const accountRequest = AccountServiceClient.makeUnaryRequest
        // Astra is declared by the mock account, not the general provider catalog.
        ModelsServiceClient.getAvailableModels = async ({ profileId }) =>
            AvailableModelsResponse.create({ providers: [accountModels], status: { profileId, hasSnapshot: true } })
        ModelsServiceClient.refreshProviderModels = async () => ({ values: [] })
        AccountServiceClient.getOpenAiCodexAuthStatus = async ({ profileId }) =>
            OpenAiCodexAuthStatusResponse.create({
                profileId,
                status: OpenAiCodexAuthStatus.OPEN_AI_CODEX_AUTH_STATUS_AUTHENTICATED,
                account: { accountId: "storybook", displayName: "Storybook Demo", accountType: "plus" },
            })
        AccountServiceClient.getProviderUsage = async () => AccountUsage.create(accountUsageToProto(usage))
        AccountServiceClient.subscribeToProviderUsage = (_, callbacks) => {
            callbacks.onResponse(AccountUsage.create(accountUsageToProto(usage)))
            return () => undefined
        }
        AccountServiceClient.makeUnaryRequest = async () => {
            throw new Error("Account actions are disabled in this offline Storybook fixture.")
        }
        return () => {
            ModelsServiceClient.getAvailableModels = getCatalog
            ModelsServiceClient.refreshProviderModels = listModels
            AccountServiceClient.getOpenAiCodexAuthStatus = getAuth
            AccountServiceClient.getProviderUsage = getUsage
            AccountServiceClient.subscribeToProviderUsage = subscribe
            AccountServiceClient.makeUnaryRequest = accountRequest
        }
    },
} satisfies Meta<typeof CodexFixture>

export default meta

export const PersistentAstra: StoryObj<typeof meta> = {
    play: async ({ canvasElement }) => {
        const mode = await within(canvasElement).findByRole("combobox", { name: "思考模式" })
        await expect(mode).toHaveTextContent("持久推理")
    },
}
