import { useCallback, useState } from "react"
import { Switch } from "@/components/ui/switch"
import { useExtensionState } from "@/context/ExtensionStateContext"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import AutoCondenseSettings from "../AutoCondenseSettings"
import EnvironmentResetIntervalSetting from "../EnvironmentResetIntervalSetting"
import { ProfileField, ProfileForm } from "../profile-ui"
import Section from "../Section"
import SettingsSlider from "../SettingsSlider"
import { updateSetting } from "../utils/settingsHandlers"

/** Reminder cadence the Focus Chain slider showed before it moved here. */
const DEFAULT_REMINDER_INTERVAL = 6
const MAX_REMINDER_INTERVAL = 10
const MIN_REMINDER_INTERVAL = 1

interface ContextToggleProps {
    id: string
    label: string
    description: string
    checked: boolean
    saveError: string
    onChange: (checked: boolean) => Promise<unknown>
}

/**
 * A toggle whose control stays on the value the host actually stored.
 *
 * A raw Switch writes optimistically, so a rejected RPC leaves the UI claiming
 * a state the runtime never adopted. Keeping the switch bound to the persisted
 * value and reporting the failure keeps the panel honest.
 */
const ContextToggle = ({ id, label, description, checked, saveError, onChange }: ContextToggleProps) => {
    const [status, setStatus] = useState<"idle" | "saving" | "failed">("idle")

    const change = async (next: boolean) => {
        setStatus("saving")
        try {
            await onChange(next)
            setStatus("idle")
        } catch {
            setStatus("failed")
        }
    }

    return (
        <ProfileField
            aria-busy={status === "saving"}
            description={description}
            error={status === "failed" ? saveError : undefined}
            htmlFor={id}
            label={label}>
            <Switch
                checked={checked}
                disabled={status === "saving"}
                id={id}
                onCheckedChange={(next) => void change(next)}
                size="lg"
            />
        </ProfileField>
    )
}

interface ContextManagerSettingsSectionProps {
    renderSectionHeader: (tabId: string) => JSX.Element | null
}

/**
 * Everything that decides what the model keeps in view.
 *
 * These controls used to sit among the general Feature toggles, where the
 * settings that share one context budget (compression, auto-compression, the
 * focus chain that keeps the current plan in view, and how often the whole
 * environment block is rebuilt) were spread across three different groups.
 */
const ContextManagerSettingsSection = ({ renderSectionHeader }: ContextManagerSettingsSectionProps) => {
    const { t } = useUiTranslation()
    const { useAutoCondense, focusChainSettings } = useExtensionState()

    const handleFocusChainIntervalChange = useCallback(
        (value: number) => {
            updateSetting("focusChainSettings", { ...focusChainSettings, remindClineInterval: value })
        },
        [focusChainSettings],
    )

    const focusChainEnabled = focusChainSettings?.enabled === true

    return (
        <div>
            {renderSectionHeader("context-manager")}
            <Section>
                <ProfileForm>
                    <div className="space-y-2">
                        <ContextToggle
                            checked={useAutoCondense === true}
                            description={t("settings.ui.context.compactHelp")}
                            id="auto-compact"
                            label={t("settings.ui.context.compact")}
                            onChange={(next) => updateSetting("useAutoCondense", next)}
                            saveError={t("settings.ui.context.saveError")}
                        />
                        {useAutoCondense && <AutoCondenseSettings />}
                    </div>

                    <div className="space-y-2">
                        <ContextToggle
                            checked={focusChainEnabled}
                            description={t("settings.ui.context.focusHelp")}
                            id="focus-chain"
                            label={t("settings.ui.context.focus")}
                            onChange={(next) => updateSetting("focusChainSettings", { ...focusChainSettings, enabled: next })}
                            saveError={t("settings.ui.context.saveError")}
                        />
                        {focusChainEnabled && (
                            <SettingsSlider
                                label={t("settings.ui.context.reminder")}
                                max={MAX_REMINDER_INTERVAL}
                                min={MIN_REMINDER_INTERVAL}
                                onChange={handleFocusChainIntervalChange}
                                step={1}
                                value={focusChainSettings?.remindClineInterval || DEFAULT_REMINDER_INTERVAL}
                                valueWidth="w-6"
                            />
                        )}
                    </div>

                    <EnvironmentResetIntervalSetting />
                </ProfileForm>
            </Section>
        </div>
    )
}

export default ContextManagerSettingsSection
