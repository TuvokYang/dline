import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import { SpeechInputSettings, type SpeechInputSettingsProps, type SpeechProfileOption } from "./SpeechInputSettings"

const PROFILES: SpeechProfileOption[] = [
    { profileId: "deepseek-main", name: "DeepSeek", provider: "deepseek" },
    { profileId: "deepseek-backup", name: "DeepSeek Backup", provider: "deepseek" },
]

function SettingsFrame(props: SpeechInputSettingsProps) {
    return (
        <div className="w-[420px] rounded-md border border-editor-widget-border/50 bg-(--vscode-sideBar-background) p-3">
            <div className="mb-1 text-xs font-medium uppercase tracking-wider text-foreground/80">Agent</div>
            <SpeechInputSettings {...props} />
        </div>
    )
}

function InteractiveSettings() {
    const [enabled, setEnabled] = useState(true)
    const [profileId, setProfileId] = useState<string | undefined>(undefined)
    return (
        <SettingsFrame
            enabled={enabled}
            onEnabledChange={setEnabled}
            onProfileChange={setProfileId}
            profileId={profileId}
            profiles={PROFILES}
        />
    )
}

const meta: Meta<typeof SettingsFrame> = {
    title: "Settings/SpeechInputSettings",
    component: SettingsFrame,
    decorators: [createStorybookDecorator({}, "p-4")],
}
export default meta
type Story = StoryObj<typeof SettingsFrame>

export const Default: Story = {
    args: { enabled: true, onEnabledChange: () => {}, onProfileChange: () => {}, profiles: PROFILES },
}
export const Disabled: Story = {
    args: { enabled: false, onEnabledChange: () => {}, onProfileChange: () => {}, profiles: PROFILES },
}
export const NoProfiles: Story = {
    args: {
        enabled: true,
        onEnabledChange: () => {},
        onOpenApiConfiguration: () => {},
        onProfileChange: () => {},
        profiles: [],
    },
}
export const Interactive: Story = { render: () => <InteractiveSettings /> }
