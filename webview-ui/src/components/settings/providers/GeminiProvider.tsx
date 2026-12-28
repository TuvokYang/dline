import { BaseProviderConfig } from "@shared/proto/dline/provider/common"
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import type { ReactNode } from "react"
import { useUiTranslation } from "@/i18n/UiLanguageProvider"
import { ApiKeyField } from "../common/ApiKeyField"
import { BaseUrlField } from "../common/BaseUrlField"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import ThinkingControl from "../ThinkingControl"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

/**
 * Props for the GeminiProvider component
 */
interface GeminiProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
    capabilitySection?: ReactNode
}

/**
 * The Gemini provider configuration component.
 * All data sourced from ApiProfile.
 */
export const GeminiProvider = ({ showModelOptions, isPopup, profile, onUpdate, capabilitySection }: GeminiProviderProps) => {
    const { t } = useUiTranslation()
    const { models: geminiModels, defaultModelId: geminiDefaultModelId, options, catalogRefresh } = useProviderModels(profile)
    const pc = profile.gemini ?? BaseProviderConfig.create()
    const modelInfo = resolveProfileModelInfo(profile, { models: geminiModels, defaultModelId: geminiDefaultModelId })
    const modelId = modelInfo.id
    const thinking = modelInfo.capabilities?.thinking
    const thinkingSupported = thinking?.supported === true && modelInfo.capabilities?.supportsReasoning !== false
    const effortSupported = thinkingSupported && thinking?.mode === "effort"
    const budgetSupported = thinkingSupported && thinking?.mode === "budget"

    return (
        <ProviderForm>
            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(value) => onUpdate({ apiKey: value })}
                providerName="Gemini"
                signupUrl="https://aistudio.google.com/apikey"
            />

            <BaseUrlField
                initialValue={profile.baseUrl}
                onChange={(value) => onUpdate({ baseUrl: value || undefined })}
                placeholder={t("settings.ui.defaultValue", { value: "https://generativelanguage.googleapis.com" })}
            />

            {showModelOptions && (
                <>
                    <ModelSelector
                        models={options}
                        onChange={(e) =>
                            onUpdate({
                                modelId: (e.target as HTMLSelectElement).value,
                                modelInfo: geminiModels[(e.target as HTMLSelectElement).value],
                            })
                        }
                        refresh={catalogRefresh}
                        selectedModelId={modelId}
                    />

                    {(effortSupported || budgetSupported) && (
                        <ThinkingControl
                            defaultEffort={thinking?.defaultEffort}
                            defaultEnabled={thinking?.defaultEnabled}
                            disableSupported={thinking?.canDisable !== false}
                            effortOptions={thinking?.effortLevels ?? []}
                            maxBudget={thinking?.maxBudget}
                            minBudget={thinking?.minBudget}
                            mode={effortSupported ? "effort-only" : "budget-only"}
                            onReasoningConfigUpdate={(reasoning) => onUpdate({ gemini: { ...pc, reasoning } })}
                            reasoningConfig={pc.reasoning}
                            showModeSelector={false}
                        />
                    )}

                    {capabilitySection}

                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}
