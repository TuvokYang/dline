import { AvailableModelsResponse, ModelInfo } from "@shared/proto/dline/models"
import { ApiFormat } from "@shared/proto/dline/models/metadata"
import { ApiProfile, ApiProfilesResponse, ImageGenerationProfilesResponse } from "@shared/proto/dline/profile"
import { getProviderCatalog } from "@shared/providers/model-infos"
import { OPENCODE_GO_CATALOG, resolvePrimaryCatalogKey } from "@shared/providers/provider-catalog-key"
import { PROVIDER_OPTIONS } from "@shared/providers/providers"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { expect, spyOn, userEvent, waitFor, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { FileServiceClient, ModelsServiceClient } from "@/services/grpc-client"
import { ProfileForm, ProfileSection } from "../profile-ui"
import SettingsView from "../SettingsView"
import ApiProfileEditor from "./ProviderProfileEditor"

const remoteId = "remote-only-test"
const flash = ModelInfo.create({
    id: "deepseek-v4.1-flash",
    apiFormats: [ApiFormat.OPENAI_RESPONSES, ApiFormat.OPENAI_CHAT],
    capabilities: {
        contextWindow: 1_000_000,
        maxTokens: 384_000,
        supportsImages: true,
        inputMediaTypes: ["image/jpeg", "image/png", "image/gif", "image/webp"],
        supportsReasoning: true,
        supportsTools: true,
        supportsPromptCache: true,
        thinking: { mode: "effort", supported: true, effortLevels: ["low", "high", "max"] },
    },
})

const groups = PROVIDER_OPTIONS.map(({ value }) => {
    const provider = resolvePrimaryCatalogKey(value)
    const catalog = getProviderCatalog(provider)?.catalog
    const models = Object.values(catalog?.models ?? {})
    const preferred = models.find((model) => model.capabilities?.thinking?.supported)
    return { provider, models, defaultModelId: preferred?.id ?? catalog?.defaultModelId ?? models[0]?.id }
})

function profileFor(provider: string, override: boolean) {
    if (provider === "openai" && override) {
        return ApiProfile.create({
            provider,
            id: "local-openai",
            enabled: true,
            modelId: remoteId,
            baseUrl: "https://local-mock.invalid/v1",
            openai: { apiFormat: ApiFormat.OPENAI_RESPONSES },
        })
    }
    const group = groups.find((entry) => entry.provider === resolvePrimaryCatalogKey(provider))
    return ApiProfile.create({
        provider,
        id: `local-${provider}`,
        name: provider,
        enabled: true,
        modelId: provider === "opencode" ? flash.id : group?.defaultModelId,
        opencode:
            provider === "opencode"
                ? {
                      mode: 2,
                      apiFormat: ApiFormat.OPENAI_RESPONSES,
                      reasoning: { enableThinking: true, effort: "max" },
                      capabilities: override ? { contextWindow: 600_000 } : undefined,
                  }
                : undefined,
        deepseek:
            provider === "deepseek"
                ? { apiFormat: ApiFormat.OPENAI_RESPONSES, reasoning: { enableThinking: true, effort: "max" } }
                : undefined,
    })
}

function Layouts({ initial, override }: { initial: string; override: boolean }) {
    const [profile, setProfile] = useState(() => profileFor(initial, override))
    const [revision, setRevision] = useState(0)
    return (
        <UiLanguageProvider language="zh-CN">
            <div className="mx-auto h-screen w-full max-w-3xl overflow-auto p-3">
                <ProfileForm>
                    <select
                        aria-label="Provider"
                        className="min-w-0 bg-menu p-1 text-foreground"
                        onChange={(event) => setProfile(profileFor(event.currentTarget.value, override))}
                        value={profile.provider}>
                        {PROVIDER_OPTIONS.map(({ value, label }) => (
                            <option key={value} value={value}>
                                {label}
                            </option>
                        ))}
                    </select>
                    {initial === "openai" && profile.provider === "openai" && (
                        <button
                            data-testid="reload-profile"
                            onClick={() => {
                                setProfile(ApiProfile.fromJSON(ApiProfile.toJSON(profile)))
                                setRevision((value) => value + 1)
                            }}
                            type="button">
                            从内存重新载入 Profile
                        </button>
                    )}
                    <ProfileSection data-provider={profile.provider}>
                        <ApiProfileEditor
                            key={`${profile.provider}:${revision}`}
                            onUpdateProfile={(patch) => setProfile((current) => ({ ...current, ...patch }))}
                            profile={profile}
                        />
                    </ProfileSection>
                </ProfileForm>
            </div>
        </UiLanguageProvider>
    )
}

let version = 8000
function mockCatalog(idOnly: boolean) {
    version++
    const catalog = spyOn(ModelsServiceClient, "getAvailableModels").mockImplementation(async ({ profileId }) => {
        const name = profileId.slice("local-".length)
        const provider = name === "opencode" ? OPENCODE_GO_CATALOG : resolvePrimaryCatalogKey(name)
        const group = groups.find((entry) => entry.provider === provider)
        const models =
            name === "opencode" ? [idOnly ? { id: flash.id } : flash] : name === "openai" ? [{ id: remoteId }] : group?.models
        return AvailableModelsResponse.create({
            status: { profileId, listedIds: name === "openai" ? [remoteId] : [] },
            providers: [{ ...group, provider, models }],
        })
    })
    const probe = spyOn(ModelsServiceClient, "refreshProviderModels").mockResolvedValue({ values: [] })
    return () => {
        catalog.mockRestore()
        probe.mockRestore()
    }
}

const meta = {
    title: "Settings/Providers/Layouts",
    component: Layouts,
    parameters: { layout: "fullscreen" },
    decorators: [(Story) => createStorybookDecorator({ providersVersion: version }, "p-0")(Story)],
} satisfies Meta<typeof Layouts>
export default meta
type Story = StoryObj<typeof meta>

export const AllProviders: Story = { args: { initial: "deepseek", override: false }, beforeEach: () => mockCatalog(false) }
export const GoWithLimit: Story = { args: { initial: "opencode", override: true }, beforeEach: () => mockCatalog(false) }
export const GoIdOnly: Story = { args: { initial: "opencode", override: true }, beforeEach: () => mockCatalog(true) }
export const CustomUri: Story = { args: { initial: "openai", override: true }, beforeEach: () => mockCatalog(false) }

function SettingsSession() {
    const [open, setOpen] = useState(true)
    return open ? (
        <SettingsView onDone={() => setOpen(false)} targetSection="api-config" />
    ) : (
        <button onClick={() => setOpen(true)} type="button">
            Reopen settings
        </button>
    )
}

export const ProfileReopen: Story = {
    args: { initial: "openai", override: true },
    beforeEach: () => {
        const restore = mockCatalog(false)
        const profiles = spyOn(FileServiceClient, "getApiProfiles").mockResolvedValue(
            ApiProfilesResponse.create({ profiles: [profileFor("openai", true)] }),
        )
        const images = spyOn(FileServiceClient, "getImageGenerationProfiles").mockResolvedValue(
            ImageGenerationProfilesResponse.create({}),
        )
        const save = spyOn(FileServiceClient, "updateApiProfiles").mockResolvedValue({})
        return () => {
            save.mockRestore()
            images.mockRestore()
            profiles.mockRestore()
            restore()
        }
    },
    render: () => (
        <UiLanguageProvider language="en">
            <SettingsSession />
        </UiLanguageProvider>
    ),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const expand = async () => {
            const card = within(await canvas.findByTestId("api-profile-card"))
            await userEvent.click(card.getByRole("button", { name: /expand/i, expanded: false }))
        }
        const list = ModelsServiceClient.refreshProviderModels
        await expand()
        await waitFor(() => expect(ModelsServiceClient.getAvailableModels).toHaveBeenCalledWith({ profileId: "local-openai" }))
        await expect(list).not.toHaveBeenCalled()
        await userEvent.click(canvas.getByRole("button", { name: "Done" }))
        await userEvent.click(await canvas.findByRole("button", { name: "Reopen settings" }))
        await expect(await canvas.findByRole("button", { name: /expand/i, expanded: false })).toBeVisible()
        await expect(list).not.toHaveBeenCalled()
        await expand()
        await expect(list).not.toHaveBeenCalled()
    },
}
