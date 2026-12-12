import { ApiProfile } from "@shared/proto/dline/profile"
import { AzureOpenAiProviderConfig } from "@shared/proto/dline/provider/azure_openai"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { AzureOpenAIProvider } from "./AzureOpenAIProvider"

const newProfile = ApiProfile.create({
    id: "azure-story",
    name: "Azure OpenAI",
    provider: "azure-openai",
    baseUrl: "https://example-resource.openai.azure.com",
    modelId: "my-development-deployment",
})

function AzureFixture({ initial }: { initial: ApiProfile }) {
    const [profile, setProfile] = useState(initial)
    return (
        <div className="w-full max-w-[420px] rounded-xs border border-editor-widget-border p-3">
            <AzureOpenAIProvider onUpdate={(patch) => setProfile((current) => ({ ...current, ...patch }))} profile={profile} />
        </div>
    )
}

const meta = {
    title: "Settings/Providers/AzureOpenAIProvider",
    component: AzureFixture,
    decorators: [createStorybookDecorator({}, "p-6")],
    parameters: { layout: "fullscreen" },
} satisfies Meta<typeof AzureFixture>

export default meta

type Story = StoryObj<typeof meta>

export const ResourceKey: Story = { args: { initial: newProfile } }

export const MigratedEntraId: Story = {
    args: {
        initial: {
            ...newProfile,
            azureOpenai: AzureOpenAiProviderConfig.create({
                useEntraId: true,
                legacyApiVersion: "2025-04-01-preview",
            }),
        },
    },
}
