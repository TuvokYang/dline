import { askSageDefaultURL } from "@shared/api"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiKeyField } from "../common/ApiKeyField"
import { DebouncedTextField } from "../common/DebouncedTextField"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModelOptions } from "./useProviderModelOptions"

interface AskSageProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    capabilitySection?: ReactNode
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

export const AskSageProvider = ({ showModelOptions, isPopup, profile, onUpdate, capabilitySection }: AskSageProviderProps) => {
    const { t } = useUiTranslation()
    const baseUrl = profile.baseUrl || askSageDefaultURL
    const { models: availableModels, defaultModelId, options, modelRefresh } = useProviderModelOptions(profile)
    const modelInfo = resolveProfileModelInfo(profile, { models: availableModels, defaultModelId })
    const modelId = modelInfo.id

    return (
        <ProviderForm>
            <ApiKeyField initialValue={profile.apiKey} onChange={(value) => onUpdate({ apiKey: value })} providerName="AskSage" />
            <DebouncedTextField
                initialValue={baseUrl}
                onChange={(value) => onUpdate({ baseUrl: value })}
                placeholder={t("settings.ui.asksage.enterUrl")}
                style={{ width: "100%" }}
                type="text">
                <span style={{ fontWeight: 500 }}>AskSage API URL</span>
            </DebouncedTextField>
            {showModelOptions && (
                <>
                    <ModelSelector
                        models={options}
                        onChange={(event) => {
                            const id = (event.target as HTMLSelectElement).value
                            onUpdate({ modelId: id, modelInfo: availableModels[id] })
                        }}
                        refresh={modelRefresh}
                        selectedModelId={modelId}
                    />
                    {capabilitySection}
                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}
