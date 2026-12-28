import { AvailableModelsResponse } from "@shared/proto/dline/models"
import { ApiProfile } from "@shared/proto/dline/profile"
import { PROVIDER_OPTIONS } from "@shared/providers/providers"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { expect, spyOn, userEvent, within } from "storybook/test"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { UiLanguageProvider } from "@/i18n/UiLanguageProvider"
import { ModelsServiceClient } from "@/services/grpc-client"
import { createEmptyApiProfile } from "./ProviderProfile"
import ProviderProfileList from "./ProviderProfileList"
import { reorderProfilesById } from "./useApiProfiles"

const providers = ["openai", "deepseek", "anthropic", "gemini", "xai", "openrouter", "groq", "mistral"]

function makeProfile(provider: string, index: number): ApiProfile {
    return ApiProfile.create({
        id: `profile-${index}`,
        name: `${provider}:model-${index}`,
        provider,
        modelId: `model-${index}`,
        enabled: true,
        usedFor: index % 2 === 0 ? ["act", "plan", "subagents"] : ["act"],
    })
}

function ProfileListFixture({ count, initialEditMode = false }: { count: number; initialEditMode?: boolean }) {
    const [profiles, setProfiles] = useState(() => providers.slice(0, count).map(makeProfile))
    const [expandedId, setExpandedId] = useState<string | null>(null)
    const [editMode, setEditMode] = useState(initialEditMode)
    return (
        <UiLanguageProvider language="zh-CN">
            <div className="h-[420px] w-full overflow-auto border border-editor-widget-border/40">
                <div className="flex flex-col gap-3 py-2 pl-[16px] pr-[12px]">
                    <ProviderProfileList
                        currentMode="act"
                        editMode={editMode}
                        expandedId={expandedId}
                        imageGenerationEnabled={false}
                        imageProfiles={[]}
                        onAddProfile={() => {
                            const profile = createEmptyApiProfile()
                            profile.name = "New Model"
                            setProfiles((current) => [...current, profile])
                            setExpandedId(profile.id)
                            return profile.id
                        }}
                        onDeleteProfile={(id) => {
                            setProfiles((current) => current.filter((profile) => profile.id !== id))
                            setExpandedId((current) => (current === id ? null : current))
                        }}
                        onReorderProfiles={(activeId, overId) => {
                            setProfiles((current) => reorderProfilesById(current, activeId, overId))
                        }}
                        onSetProfileUse={(id, use, checked) => {
                            setProfiles((current) =>
                                current.map((profile) =>
                                    profile.id === id
                                        ? {
                                              ...profile,
                                              usedFor: checked
                                                  ? [...profile.usedFor, use]
                                                  : profile.usedFor.filter((item) => item !== use),
                                          }
                                        : profile,
                                ),
                            )
                        }}
                        onToggleEditMode={() => setEditMode((value) => !value)}
                        onToggleExpand={(id) => setExpandedId((current) => (current === id ? null : id))}
                        onUpdateProfile={(id, updates) => {
                            setProfiles((current) =>
                                current.map((profile) => (profile.id === id ? { ...profile, ...updates } : profile)),
                            )
                        }}
                        profiles={profiles}
                        providerOptions={PROVIDER_OPTIONS}
                    />
                </div>
            </div>
        </UiLanguageProvider>
    )
}

function mockCatalog() {
    const catalog = spyOn(ModelsServiceClient, "getAvailableModels").mockImplementation(async ({ profileId }) => {
        const index = Number(profileId.slice("profile-".length))
        return AvailableModelsResponse.create({
            status: { profileId },
            providers: [{ provider: providers[index], models: [{ id: `model-${index}` }] }],
        })
    })
    const refresh = spyOn(ModelsServiceClient, "refreshModelCatalog").mockResolvedValue({})
    const probe = spyOn(ModelsServiceClient, "refreshProviderModels").mockResolvedValue({ values: [] })
    return () => {
        probe.mockRestore()
        refresh.mockRestore()
        catalog.mockRestore()
    }
}

const meta = {
    title: "Settings/Providers/ProfileList",
    component: ProfileListFixture,
    parameters: { layout: "fullscreen" },
    decorators: [(Story) => createStorybookDecorator({ providersVersion: 1 }, "p-3")(Story)],
} satisfies Meta<typeof ProfileListFixture>
export default meta
type Story = StoryObj<typeof meta>

export const ManyProfiles: Story = {
    args: { count: 8 },
    beforeEach: () => mockCatalog(),
}

export const EditMode: Story = {
    args: { count: 8, initialEditMode: true },
    beforeEach: () => mockCatalog(),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        const checkboxes = await canvas.findAllByRole("checkbox", { name: /选择/ })
        await userEvent.click(checkboxes[0])
        await userEvent.click(checkboxes[1])
        await expect(canvas.getByRole("button", { name: /删除所选/ })).toHaveTextContent("删除所选（2）")
    },
}

export const AddFocus: Story = {
    args: { count: 3 },
    beforeEach: () => mockCatalog(),
    play: async ({ canvasElement }) => {
        const canvas = within(canvasElement)
        await userEvent.click(canvas.getByRole("button", { name: "添加配置" }))
        const input = await canvas.findByRole("textbox", { name: "配置名称" })
        await expect(input).toHaveValue("New Model")
        await expect(input).toHaveFocus()
    },
}
