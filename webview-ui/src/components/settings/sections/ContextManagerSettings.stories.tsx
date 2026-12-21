import { DEFAULT_FOCUS_CHAIN_SETTINGS } from "@shared/FocusChainSettings"
import type { Meta, StoryObj } from "@storybook/react-vite"
import { createStorybookDecorator } from "@/config/StorybookDecorator"
import ContextManagerSettingsSection from "./ContextManagerSettingsSection"

const meta = {
    title: "Views/Settings/Context manager",
    component: ContextManagerSettingsSection,
    args: { renderSectionHeader: () => null },
    decorators: [createStorybookDecorator({ focusChainSettings: DEFAULT_FOCUS_CHAIN_SETTINGS, useAutoCondense: false })],
} satisfies Meta<typeof ContextManagerSettingsSection>

export default meta
export const Intervals: StoryObj<typeof meta> = {}
