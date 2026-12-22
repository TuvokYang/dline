import { CLINE_PROVIDER_APP_URL, CLINE_PROVIDER_DEFAULT_API_BASE_URL } from "@shared/providers/cline-runtime"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import ClineModelPicker from "../ClineModelPicker"
import { ApiKeyField } from "../common/ApiKeyField"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"

/**
 * Props for the ClineProvider component
 */
interface ClineProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

/**
 * The Cline provider configuration component.
 * Delegates model selection to ClineModelPicker.
 */
export const ClineProvider = ({ showModelOptions, isPopup, profile, onUpdate, capabilitySection }: ClineProviderProps) => {
    const { t } = useUiTranslation()
    return (
        <ProviderForm>
            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(apiKey) => onUpdate({ apiKey })}
                providerName="Cline Provider"
                signupUrl={CLINE_PROVIDER_APP_URL}
            />
            <DebouncedTextField
                initialValue={profile.baseUrl ?? ""}
                onChange={(baseUrl) => onUpdate({ baseUrl })}
                placeholder={CLINE_PROVIDER_DEFAULT_API_BASE_URL}
                style={{ width: "100%" }}>
                {t("settings.ui.cline.baseUrl")}
            </DebouncedTextField>

            {showModelOptions && (
                <>
                    <ClineModelPicker isPopup={isPopup} onUpdate={onUpdate} profile={profile} showProviderRouting={true} />
                    {capabilitySection}
                </>
            )}
        </ProviderForm>
    )
}
