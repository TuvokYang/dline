// Mode import removed — no longer needed in profile-driven architecture
import { resolveProfileModelInfo } from "@shared/providers/profile-model-info"
import { ApiKeyField } from "../common/ApiKeyField"
import { ModelInfoView } from "../common/ModelInfoView"
import { ModelSelector } from "../common/ModelSelector"
import { ProviderForm } from "../profile-ui/ProviderForm"
import type { ApiProfile } from "./ProviderProfile"
import { useProviderModels } from "./useProviderModels"

interface HuggingFaceProviderProps {
    showModelOptions: boolean
    isPopup?: boolean
    profile: ApiProfile
    onUpdate: (updates: Partial<ApiProfile>) => void
}

export const HuggingFaceProvider = ({ showModelOptions, isPopup, profile, onUpdate }: HuggingFaceProviderProps) => {
    const { models, defaultModelId, catalogRefresh } = useProviderModels("huggingface", {
        openKey: showModelOptions ? profile.id : undefined,
    })
    const modelInfo = resolveProfileModelInfo(profile, { models, defaultModelId })
    const modelId = modelInfo.id
    return (
        <ProviderForm>
            <ApiKeyField
                initialValue={profile.apiKey}
                onChange={(v) => onUpdate({ apiKey: v })}
                providerName="Hugging Face"
                signupUrl="https://huggingface.co/settings/tokens"
            />
            {showModelOptions && (
                <>
                    <ModelSelector
                        models={models}
                        onChange={(e) =>
                            onUpdate({
                                modelId: (e.target as HTMLSelectElement).value,
                                modelInfo: models[(e.target as HTMLSelectElement).value],
                            })
                        }
                        refresh={catalogRefresh}
                        selectedModelId={modelId}
                    />
                    <ModelInfoView isPopup={isPopup} modelInfo={modelInfo} selectedModelId={modelId} />
                </>
            )}
        </ProviderForm>
    )
}
