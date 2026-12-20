import { DEFAULT_AUTO_APPROVAL_SETTINGS } from "@shared/AutoApprovalSettings"
import type { UiLanguage } from "@shared/UiLanguage"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { useState } from "react"
import { userEvent, within } from "storybook/test"
import { ExtensionStateContext, useExtensionState } from "@/context/ExtensionStateContext"
import { UiLanguageBridge } from "@/i18n/UiLanguageBridge"
import AutoApproveBar from "./AutoApproveBar"
import type { AutoApprovalSettingsUpdate } from "./AutoApproveSettingsAPI"

function ApprovalPreview({ width, language }: { width: number; language: UiLanguage }) {
    const base = useExtensionState()
    const [settings, setSettings] = useState(() => ({
        ...DEFAULT_AUTO_APPROVAL_SETTINGS,
        actions: {
            ...DEFAULT_AUTO_APPROVAL_SETTINGS.actions,
            editFiles: true,
            executeSafeCommands: true,
            useBrowser: true,
            useWeb: true,
            useMcp: true,
            generateImages: true,
            focusChain: true,
        },
        enableNotifications: true,
    }))

    async function saveSettings(patch: AutoApprovalSettingsUpdate) {
        setSettings((current) => ({
            ...current,
            version: patch.version,
            actions: { ...current.actions, ...patch.actions },
            enableNotifications: patch.enableNotifications ?? current.enableNotifications,
        }))
    }

    return (
        <ExtensionStateContext.Provider
            value={{ ...base, autoApprovalSettings: settings, yoloModeToggled: false, uiLanguage: language }}>
            <UiLanguageBridge updateDocumentLanguage={false}>
                <div
                    className="flex h-[min(630px,85vh)] max-w-full flex-col justify-end bg-(--vscode-sideBar-background)"
                    style={{ width }}>
                    <AutoApproveBar saveSettings={saveSettings} />
                </div>
            </UiLanguageBridge>
        </ExtensionStateContext.Provider>
    )
}

const meta = {
    title: "Chat/Filesystem Approval",
    component: ApprovalPreview,
    parameters: { options: { showPanel: false } },
    args: { width: 960, language: "zh-CN" },
} satisfies Meta<typeof ApprovalPreview>

export default meta
type Story = StoryObj<typeof meta>

export const Interactive: Story = {
    play: async ({ canvasElement }) => {
        await userEvent.click(within(canvasElement).getByRole("button", { expanded: false }))
    },
}

export const NarrowEnglish: Story = {
    args: { width: 360, language: "en" },
    play: Interactive.play,
}
