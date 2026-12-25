import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { type ReactNode, useCallback, useMemo, useState } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiKeyField } from "../common/ApiKeyField"
import { BaseUrlField } from "../common/BaseUrlField"
import { ProfileSection } from "../profile-ui"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { XaiModelSettings } from "./XaiModelSettings"

interface XaiProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    imageControls?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/**
 * xAI (Grok) API-key provider configuration component.
 * Shares model selection, protocol, thinking and capability controls with
 * {@link XaiGrokProvider} via {@link XaiModelSettings}.
 */
export const XaiProvider = ({ showModelOptions, isPopup, imageControls, profile, onUpdate }: XaiProviderProps) => {
    const { t } = useUiTranslation()
    const propConfig = useMemo(() => profile.xai ?? BaseProviderConfig.create(), [profile.xai])
    const { config: pc, latest, publish } = usePendingProviderConfig(profile.id, propConfig)
    const updateProfile = useCallback(
        (updates: Partial<ApiProfile>) => {
            if (updates.xai) publish(updates.xai)
            onUpdate(updates)
        },
        [onUpdate, publish],
    )
    const configToUpdate = useCallback(() => latest(), [latest])
    const [customUrlToggle, setCustomUrlToggle] = useState<{ profileId: string; enabled: boolean }>()
    const customUrlEnabled = customUrlToggle?.profileId === profile.id ? customUrlToggle.enabled : !!profile.baseUrl

    return (
        <ProviderForm>
            <ProfileSection>
                <BaseUrlField
                    enabled={customUrlEnabled}
                    initialValue={profile.baseUrl}
                    onChange={(value) => updateProfile({ baseUrl: value || undefined })}
                    onEnabledChange={(enabled) => setCustomUrlToggle({ profileId: profile.id, enabled })}
                    placeholder={t("settings.ui.defaultValue", { value: "https://api.x.ai/v1" })}
                />

                <ApiKeyField
                    initialValue={profile.apiKey}
                    onChange={(value) => updateProfile({ apiKey: value })}
                    providerName="xAI"
                    signupUrl="https://console.x.ai/team/default/api-keys"
                />
            </ProfileSection>

            {showModelOptions && (
                <XaiModelSettings
                    config={pc}
                    configKey="xai"
                    configToUpdate={configToUpdate}
                    imageControls={imageControls}
                    isPopup={isPopup}
                    listingEnabled={showModelOptions}
                    onUpdate={updateProfile}
                    profile={profile}
                    providerId="xai"
                    showPricing
                />
            )}
        </ProviderForm>
    )
}
