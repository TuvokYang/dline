// Mode import removed — no longer needed in profile-driven architecture
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiKeyField } from "../common/ApiKeyField"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"

interface DifyProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    capabilitySection?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

/** Dify provider �?all data from ApiProfile. baseUrl used for Dify instance URL. */
export const DifyProvider = ({
    showModelOptions,
    isPopup: _isPopup,
    capabilitySection,
    profile,
    onUpdate,
}: DifyProviderProps) => {
    const { t } = useUiTranslation()
    return (
        <ProviderForm>
            <DebouncedTextField
                initialValue={profile.baseUrl || ""}
                onChange={(value) => onUpdate({ baseUrl: value })}
                placeholder={t("settings.ui.enterBaseUrl")}
                style={{ width: "100%" }}
                type="text">
                <span style={{ fontWeight: 500 }}>{t("settings.ui.baseUrl")}</span>
            </DebouncedTextField>
            <ApiKeyField initialValue={profile.apiKey} onChange={(value) => onUpdate({ apiKey: value })} providerName="Dify" />
            <p className="text-xs text-description">{t("settings.ui.dify.help")}</p>
            <p className="text-xs text-description">
                <strong>{t("settings.ui.note")}</strong> {t("settings.ui.dify.modelHelp")}
            </p>
            {showModelOptions && capabilitySection}
        </ProviderForm>
    )
}
