import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { type ReactNode, useCallback, useMemo, useState } from "react"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { usePendingProviderConfig } from "./usePendingProviderConfig"
import { XaiGrokOAuthControl } from "./XaiGrokOAuthControl"
import { XaiModelSettings } from "./XaiModelSettings"

interface XaiGrokProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    imageControls?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/**
 * Grok Subscription (`xai-grok`) provider configuration component.
 *
 * Mirrors {@link OpenAiCodexProvider}: OAuth account + subscription quota card
 * at the top, followed by the shared {@link XaiModelSettings} panel without
 * pay-as-you-go token USD pricing fields.
 */
export const XaiGrokProvider = ({ showModelOptions, isPopup, imageControls, profile, onUpdate }: XaiGrokProviderProps) => {
    const propConfig = useMemo(() => profile.xaiGrok ?? BaseProviderConfig.create(), [profile.xaiGrok])
    const { config: pc, latest, publish } = usePendingProviderConfig(profile.id, propConfig)
    const updateProfile = useCallback(
        (updates: Partial<ApiProfile>) => {
            if (updates.xaiGrok) publish(updates.xaiGrok)
            onUpdate(updates)
        },
        [onUpdate, publish],
    )
    const configToUpdate = useCallback(() => latest(), [latest])
    const [authenticatedProfile, setAuthenticatedProfile] = useState<string>()
    const authenticated = authenticatedProfile === profile.id
    const onAuthenticatedChange = useCallback(
        (ready: boolean) => setAuthenticatedProfile(ready ? profile.id : undefined),
        [profile.id],
    )

    return (
        <ProviderForm>
            <XaiGrokOAuthControl onAuthenticatedChange={onAuthenticatedChange} profileId={profile.id} />

            {showModelOptions && (
                <XaiModelSettings
                    config={pc}
                    configKey="xaiGrok"
                    configToUpdate={configToUpdate}
                    imageControls={imageControls}
                    isPopup={isPopup}
                    listingEnabled={authenticated && showModelOptions}
                    onUpdate={updateProfile}
                    profile={profile}
                    providerId="xai-grok"
                    showPricing={false}
                />
            )}
        </ProviderForm>
    )
}
